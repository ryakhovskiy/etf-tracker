"use client";
import { useEffect, useRef, useState } from "react";
import { AreaChart, Area, ComposedChart, Line, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer, ReferenceLine } from "recharts";
import { chartData, euro, today, type DailyValues, type Performance } from "../lib/transactions";
import { axisEuro, dateLabel, quoteDates } from "../lib/performance";
import { chartDay, chartModeStorageKey, chartTickLabel, defaultChartMode, parseChartMode, type ChartMode, type ChartRange } from "../lib/chart-range";
import { ChartShell } from "./chart-shell";

import { instrumentColor } from "../lib/colors";
export { instrumentColor };
/** `dailyValues` (EUR per instrument id) marks a point of the daily-closes segment: market values, not purchase prices. */
export function HoldingsTooltip({ performance, date, current, total, mode = "split", dailyValues }: { performance: Performance; date: number; current: boolean; total: string; mode?: ChartMode; dailyValues?: Record<number, string> }) {
 const valuation = performance.current;
 const i = performance.dates.indexOf(new Date(date).toISOString().slice(0,10));
 return <div className="chart-tooltip">
  <strong>{current && valuation ? `Current value · quotes as of ${quoteDates(valuation.asOfFrom, valuation.asOfTo)}` : dateLabel(new Date(date).toISOString().slice(0,10))}</strong>
  {dailyValues && <p className="muted" data-testid="daily-close-label">Market value at the daily close</p>}
  {mode === "all" ? <>
   <p><i className="chart-all-swatch"/>Total: <strong>{euro(total)}</strong></p>
   {/* The current-value point is later than every purchase, so everything invested so far applies. */}
   <p><i className="chart-invested-swatch"/>Invested: <strong>{euro(current || dailyValues ? performance.invested : performance.investedTotals[i] ?? performance.invested)}</strong></p>
  </> : <>{performance.series.map(s => {
   const item = current ? valuation?.items.find(item => item.instrumentId === s.instrumentId) : null;
   return <p key={s.instrumentId}><i style={{ background: instrumentColor(s.instrumentId) }}/>{s.name}: {euro(current ? item?.value ?? "0" : dailyValues ? dailyValues[s.instrumentId] ?? "0" : s.values[i] ?? "0")}{item && ` · ${item.source === "QUOTE" ? "Quote" : "Purchase price"}`}</p>;
  })}
  <p><strong>Total: {euro(total)}</strong></p></>}
 </div>;
}
type PlotPoint = ReturnType<typeof chartData>[number];
// Keep the last known value visible through today without labelling it as a new
// purchase or quote. Tooltips on this continuation retain the actual source date.
// `base` are the points that do not depend on the visible range (`chartData`, built once per performance,
// daily response and mode by HoldingsChart); panning and zooming only move `end`, so only the boundary is appended here.
export function holdingsPlotData(performance: Performance, end: number, mode: ChartMode = "split", daily: DailyValues | null = null, base: PlotPoint[] = chartData(performance, { all: mode === "all", daily })) {
 const points = [...base];
 const last = points.at(-1);
 if (last && end > Number(last.date)) points.push({ ...last, date: end, sourceDate: last.date, isBoundary: true });
 return points;
}

const margin = { top: 30, right: 30, bottom: 10, left: 0 };
// The invested line is dashed so it stays distinct where it runs along the edge of the total area.
const investedDash = "10 5";
const tooltipFor = (performance: Performance, domain: ChartRange, dragging: boolean, mode: ChartMode) =>
 <Tooltip active={dragging ? false : undefined} content={({ active, payload, label }) => active && payload?.length && Number(label) >= domain[0] && Number(label) <= domain[1] ? <HoldingsTooltip performance={performance} date={Number(payload[0].payload.sourceDate ?? label)} current={!!payload[0].payload.isCurrent} total={String(payload[0].payload.total)} mode={mode} dailyValues={payload[0].payload.isDaily ? Object.fromEntries(performance.series.map(s => [s.instrumentId, String(payload[0].payload[`v${s.instrumentId}`] ?? "0")])) : undefined}/> : null}/>;
const currentLineFor = (performance: Performance, domain: ChartRange) => {
 const current = performance.current;
 const at = current ? Date.parse(`${current.asOfTo}T00:00:00Z`) : 0;
 return current?.chartPoint && at >= domain[0] && at <= domain[1] && <ReferenceLine x={at} stroke="var(--text-muted)" strokeDasharray="3 3" label={{ value: "Current", angle: -90, position: "insideTopRight", fill: "var(--text)" }}/>;
};

/** "All" mode: the portfolio total as one area in one colour, plus the cumulative invested amount as a line on top. */
function AllHoldingsPlot({ performance, domain, dragging, daily, getPoints }: { performance: Performance; domain: ChartRange; dragging: boolean; daily: DailyValues | null; getPoints?: () => PlotPoint[] }) {
 const current = performance.current;
 return <ComposedChart data={holdingsPlotData(performance, domain[1], "all", daily, getPoints?.())} margin={margin}>
   <CartesianGrid strokeDasharray="3 3" vertical={false}/>
   <XAxis minTickGap={32} tickMargin={10} tick={{fontSize:12}} dataKey="date" type="number" scale="time" domain={domain} allowDataOverflow tickFormatter={value => chartTickLabel(value, domain)}/>
   <YAxis width="auto" tickFormatter={axisEuro}/>
   {tooltipFor(performance, domain, dragging, "all")}
   {currentLineFor(performance, domain)}
   {current?.chartPoint && <Area dataKey="currentTotal" name="Current value (quotes)" type="linear" stroke="var(--chart-all)" strokeDasharray="6 4" fill="var(--chart-all)" fillOpacity={0.2} isAnimationActive={false} dot={props => props.payload.isCurrent && !props.payload.isBoundary ? <circle className="current-value-dot" key={props.key} cx={props.cx} cy={props.cy} r={4} stroke="var(--chart-all)" fill="var(--surface)"/> : <g key={props.key}/>}/>}
   <Area dataKey="totalValue" name="Total" type="linear" stroke="var(--chart-all)" fill="var(--chart-all)" fillOpacity={0.65} isAnimationActive={false}/>
   <Line dataKey="invested" name="Invested" type="stepAfter" stroke="var(--chart-invested)" strokeWidth={2.5} strokeDasharray={investedDash} dot={false} activeDot={{ r: 4 }} isAnimationActive={false}/>
  </ComposedChart>;
}

export function HoldingsPlot({ performance, domain, dragging = false, mode = "split", daily = null, getPoints }: { performance: Performance; domain: ChartRange; dragging?: boolean; mode?: ChartMode; daily?: DailyValues | null; /** Returns the prebuilt `chartData` for this performance, daily response and mode (asked only when the plot draws). */ getPoints?: () => PlotPoint[] }) {
 if (mode === "all") return <AllHoldingsPlot performance={performance} domain={domain} dragging={dragging} daily={daily} getPoints={getPoints}/>;
 const current = performance.current;
 return <AreaChart data={holdingsPlotData(performance, domain[1], "split", daily, getPoints?.())} margin={{ top: 30, right: 30, bottom: 10, left: 0 }}>
   <CartesianGrid strokeDasharray="3 3" vertical={false}/>
   <XAxis minTickGap={32} tickMargin={10} tick={{fontSize:12}} dataKey="date" type="number" scale="time" domain={domain} allowDataOverflow tickFormatter={value => chartTickLabel(value, domain)}/>
   {/* Recharts measures the rendered tick text and reserves its widest width. */}
   <YAxis width="auto" tickFormatter={axisEuro}/>
   {tooltipFor(performance, domain, dragging, "split")}
   {currentLineFor(performance, domain)}
   {current?.chartPoint && performance.series.map(s => <Area key={`current-${s.instrumentId}`} dataKey={`c${s.instrumentId}`} name={s.name} stackId="current" type="linear" stroke={instrumentColor(s.instrumentId)} strokeDasharray="6 4" fill={instrumentColor(s.instrumentId)} fillOpacity={0.2} isAnimationActive={false} dot={props => props.payload.isCurrent && !props.payload.isBoundary ? <circle className="current-value-dot" key={props.key} cx={props.cx} cy={props.cy} r={4} stroke={instrumentColor(s.instrumentId)} fill="var(--surface)"/> : <g key={props.key}/>}/>)}
   {performance.series.map(s => <Area key={s.instrumentId} dataKey={`i${s.instrumentId}`} name={s.name} stackId="holdings" type="linear" stroke={instrumentColor(s.instrumentId)} fill={instrumentColor(s.instrumentId)} fillOpacity={0.65} isAnimationActive={false}/>)}
  </AreaChart>;
}

const chartModes: { mode: ChartMode; label: string }[] = [{ mode: "all", label: "All" }, { mode: "split", label: "Split" }];
function ChartModeToggle({ mode, onChange }: { mode: ChartMode; onChange: (mode: ChartMode) => void }) {
 return <div className="chart-mode" role="group" aria-label="Chart mode">
  {chartModes.map(option => <button key={option.mode} type="button" data-testid={`chart-mode-${option.mode}`} aria-pressed={mode === option.mode} onClick={() => onChange(option.mode)}>{option.label}</button>)}
 </div>;
}

export function HoldingsChart({ performance, instruments = performance.series, historyStart, hiddenIds = [], onToggleInstrument, daily = null, dailyIncomplete = false }: { performance: Performance; instruments?: Performance["series"]; historyStart?: string; hiddenIds?: number[]; onToggleInstrument?: (instrumentId: number) => void; daily?: DailyValues | null; /** The daily request failed or came back with a warning. */ dailyIncomplete?: boolean }) {
 const first = Date.parse(`${historyStart ?? performance.dates[0] ?? today()}T00:00:00Z`);
 const last = Math.max(first, Date.parse(`${today()}T00:00:00Z`), performance.current?.chartPoint ? Date.parse(`${performance.current.asOfTo}T00:00:00Z`) : first);
 const bounds: ChartRange = [first, last === first ? first + chartDay - 1 : last];
 const current = performance.current;
 const [mode, setMode] = useState<ChartMode>(defaultChartMode);
 // Everything that does not depend on the visible range is built once per performance, daily response and mode, when
 // first needed (the plot, or the legend label); pan and zoom only redraw it. The legend reads the same result.
 const built = useRef<{ performance: Performance; daily: DailyValues | null; mode: ChartMode; points: PlotPoint[] } | null>(null);
 const plotPoints = () => {
  const hit = built.current;
  if (hit && hit.performance === performance && hit.daily === daily && hit.mode === mode) return hit.points;
  const points = chartData(performance, { all: mode === "all", daily });
  built.current = { performance, daily, mode, points };
  return points;
 };
 const dailyShown = !!daily && plotPoints().some(point => point.isDaily);
 // Read the stored choice after mount so server and client render the same first paint.
 useEffect(() => {
  try {
   const stored = parseChartMode(window.localStorage.getItem(chartModeStorageKey));
   if (stored !== null) setMode(stored);
  } catch { /* Use the default when browser storage is unavailable. */ }
 }, []);
 const selectMode = (next: ChartMode) => {
  setMode(next);
  try { window.localStorage.setItem(chartModeStorageKey, next); } catch { /* The chosen mode still applies without storage. */ }
 };
 return <ChartShell title="Holdings value at purchase prices (units held × purchase price)" bounds={bounds} plotLabel="Holdings chart" helpId="holdings-chart-help" summary={() => <ChartModeToggle mode={mode} onChange={selectMode}/>} footer={<>
  {onToggleInstrument && <p className="chart-interaction-hint">Toggle positions to update the chart and figures above.</p>}
  <div className="chart-legend" role="group" aria-label="Chart positions">{instruments.map(s => onToggleInstrument ? <button key={s.instrumentId} type="button" aria-pressed={!hiddenIds.includes(s.instrumentId)} onClick={() => onToggleInstrument(s.instrumentId)}><i style={{ background: instrumentColor(s.instrumentId) }}/><span>{s.name}</span></button> : <span key={s.instrumentId}><i style={{ background: instrumentColor(s.instrumentId) }}/>{s.name}</span>)}{mode === "all" && <span><i className="invested-line"/>Invested</span>}{current && <span><i className="current-line"/>{dailyShown ? "Market value (daily closes, quotes)" : "Current value (quotes)"}</span>}</div>{current && !current.chartPoint && <p className="hint">Quotes are older than your last transaction. Fetch again to update the chart.</p>}{current?.chartPoint && dailyIncomplete && <p className="hint" role="status" data-testid="daily-values-hint">Daily values could not be loaded completely. Where they are missing, the line runs straight to the current value.</p>}
 </>}>
  {({ range, dragging }) => performance.series.length ? <ResponsiveContainer width="100%" height={340}><HoldingsPlot performance={performance} domain={range} dragging={dragging} mode={mode} daily={daily} getPoints={plotPoints}/></ResponsiveContainer> : <div className="chart-empty" role="status">No positions selected. Use the legend to show a position.</div>}
 </ChartShell>;
}
