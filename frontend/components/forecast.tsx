"use client";
import Link from "next/link";
import { memo, useCallback, type FocusEvent, useEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api, APIError } from "../lib/api";
import { chartTickLabel, type ChartRange } from "../lib/chart-range";
import { instrumentColor, instrumentSlot } from "../lib/colors";
import {
  cycleDurationMax, cycleInWindow, cycleKindLabels, cycleLastMonth, cycleMax, cycleMonthLabel, cycleMonthNames, cycleNames, cycleRegimes, cycleSpans, cyclesPatch, defaultCycles, defaultRates, draftFromCycle,
  draftsFromOverrides, forecastChartData, forecastModelLabels, forecastModels, formatForecastUnits, horizonEnd, horizonMax, horizonMin, monteCarloPatch, newCycleDraft, parseCycleDrafts, parseCyclePercent, parseHorizon, parseMcDrafts, parseRate, parseSaving, project,
  sameOverrides, scenarioLabels, scenarios, settingsBody, settingsCycles, settingsHorizon, sameCycles, settingsModel, settingsMonteCarlo, showCyclePercent, sortCycles, visibleProjection,
  type Cycle, type CycleDraft, type CycleKind, type CycleRegime, type CycleSpan, type ForecastBasis, type ForecastModel, type ForecastSettings, type McOverrideDraft, type Projection, type Scenario,
} from "../lib/forecast";
import { mcParams, type McParams } from "../lib/monte-carlo-input";
import { axisEuro, dateLabel } from "../lib/performance";
import { euro } from "../lib/transactions";
import { ChartShell } from "./chart-shell";
import { McParameters, McSection, useEstimates } from "./forecast-monte-carlo";
import { usePortfolioUpdates } from "./portfolio-updates";
import { PageSize } from "./table-controls";

const periodKey = "holdings:forecast-period";
/** Settings are shown with a decimal comma. */
const show = (value: string) => value.replace(".", ",");
/** `cycles` null: the untouched default schedule, which follows today's date. The first edit turns it into a list of absolute months. */
type Drafts = { scenario: Scenario; rates: Record<Scenario, string>; savings: Record<number, string>; horizon: string; model: ForecastModel; cycles: CycleDraft[] | null; mc: Record<number, McOverrideDraft> };
let draftKey = 0;
const nextKey = () => ++draftKey;
const fromSettings = (settings: ForecastSettings): Drafts => ({
  model: settingsModel(settings),
  cycles: settingsCycles(settings)?.map(cycle => draftFromCycle(cycle, nextKey())) ?? null,
  mc: draftsFromOverrides(settingsMonteCarlo(settings)),
  scenario: settings.scenario,
  rates: Object.fromEntries(scenarios.map(s => [s, show(settings.rates[s] ?? defaultRates[s])])) as Record<Scenario, string>,
  savings: Object.fromEntries(settings.savings.map(s => [s.instrumentId, show(s.amount)])),
  horizon: String(settingsHorizon(settings)),
});
const dayTime = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** `view` is the projection with hidden tickers removed: its items are the plotted series and its rows carry the visible total. */
function ForecastTooltip({ view, k, regime }: { view: Projection; k: number; regime: CycleRegime | null }) {
  const row = view.rows[k];
  if (!row) return null;
  const shown = view.items;
  return <div className="chart-tooltip forecast-tooltip" data-testid="forecast-tooltip">
    <strong>{dateLabel(row.date)}</strong>
    {regime && <p className={`forecast-regime is-${regime.kind.toLowerCase()}`} data-testid="forecast-tooltip-regime">{cycleKindLabels[regime.kind]}, month {regime.month} of {regime.of}</p>}
    {shown.map(item => <p key={item.instrumentId}><i style={{ background: instrumentColor(item.instrumentId) }} />{item.name}: {euro(row.values[item.instrumentId])}</p>)}
    <p><strong>Total: {euro(row.total)}</strong></p>
  </div>;
}

type BandProps = { x?: number; y?: number; width?: number; height?: number; fill?: string; fillOpacity?: number; clipPath?: string };
/** An event band: a faint wash plus an opaque stripe along the top edge with end caps, so the interval reads at 3:1 against the surface whatever the wash. Bear is solid, bull dashed. */
const band = (kind: CycleKind) => function CycleBand({ x = 0, y = 0, width = 0, height = 0, fill, fillOpacity, clipPath }: BandProps) {
  const color = kind === "BEAR" ? "var(--negative)" : "var(--positive)";
  return <g clipPath={clipPath}>
    <rect className="recharts-reference-area-rect" x={x} y={y} width={width} height={height} fill={fill} fillOpacity={fillOpacity} stroke="none" />
    <path className="forecast-cycle-stripe" data-kind={kind} d={`M${x} ${y + 2}H${x + width}M${x + 1} ${y}V${y + 12}M${x + width - 1} ${y}V${y + 12}`} fill="none" stroke={color} strokeWidth={4} strokeDasharray={kind === "BULL" ? "10 6" : undefined} />
  </g>;
};
const bearBand = band("BEAR"), bullBand = band("BULL");

function ForecastPlot({ view, data, domain, dragging, regimes, spans }: { view: Projection; data: ReturnType<typeof forecastChartData>; domain: ChartRange; dragging: boolean; regimes: (CycleRegime | null)[]; spans: CycleSpan[] }) {
  return <AreaChart data={data} margin={{ top: 30, right: 30, bottom: 10, left: 0 }}>
    <CartesianGrid strokeDasharray="3 3" vertical={false} />
    <XAxis minTickGap={32} tickMargin={10} tick={{ fontSize: 12 }} dataKey="date" type="number" scale="time" domain={domain} allowDataOverflow
      tickFormatter={value => chartTickLabel(value, domain)} />
    <YAxis width="auto" tickFormatter={axisEuro} />
    <Tooltip active={dragging ? false : undefined} content={({ active, payload, label }) => active && payload?.length && Number(label) >= domain[0] && Number(label) <= domain[1] ? <ForecastTooltip view={view} k={Number(payload[0].payload.k)} regime={regimes[Number(payload[0].payload.k)] ?? null} /> : null} />
    {view.items.map(item => <Area key={item.instrumentId} dataKey={`i${item.instrumentId}`} name={item.name} stackId="forecast" type="linear"
      stroke={instrumentColor(item.instrumentId)} fill={instrumentColor(item.instrumentId)} fillOpacity={0.65} isAnimationActive={false} />)}
    {spans.map(span => <ReferenceArea key={`${span.index}${span.kind}`} x1={dayTime(view.rows[span.fromK].date)} x2={dayTime(view.rows[span.toK].date)} ifOverflow="hidden" stroke="none"
      className={`forecast-cycle-area is-${span.kind.toLowerCase()}`} fill={span.kind === "BEAR" ? "var(--negative)" : "var(--positive)"} fillOpacity={0.16} shape={span.kind === "BEAR" ? bearBand : bullBand} />)}
  </AreaChart>;
}

const noTickers = <div className="chart-empty" role="status" data-testid="forecast-no-tickers">No tickers selected. Use the legend to show a ticker.</div>;

/** The legend owns nothing: `hidden` lives in Forecast and also drives the tiles and the table. */
function ForecastChart({ projection, view, start, onToggle, cycles }: { projection: Projection; view: Projection; start: string; onToggle: (id: number) => void; cycles: readonly Cycle[] | null }) {
  const data = useMemo(() => forecastChartData(projection), [projection]);
  const bounds: ChartRange = [dayTime(start), dayTime(projection.rows[projection.rows.length - 1].date)];
  const shownIds = new Set(view.items.map(item => item.instrumentId));
  const regimes = useMemo(() => cycles ? cycleRegimes(start, projection.rows.length - 1, cycles) : [], [cycles, start, projection]);
  const spans = useMemo(() => cycles ? cycleSpans(start, projection.rows.length - 1, cycles) : [], [cycles, start, projection]);
  return <div data-testid="forecast-chart"><ChartShell title="Projected portfolio value" bounds={bounds} plotLabel="Forecast chart" helpId="forecast-chart-help" defaultPeriod="max" storageKey={periodKey} footer={<>
    <p className="chart-interaction-hint">Toggle tickers to update the chart, tiles and table.</p>
    {cycles && <p className="forecast-cycle-legend chart-interaction-hint" data-testid="forecast-cycle-legend"><span className="is-bear"><i />Bear market</span> <span className="is-bull"><i />Bull market</span> Shaded periods are market events in the Advanced model.</p>}
    <div className="chart-legend" role="group" aria-label="Chart tickers">{projection.items.map(item => <button key={item.instrumentId} type="button" aria-pressed={shownIds.has(item.instrumentId)} onClick={() => onToggle(item.instrumentId)}><i style={{ background: instrumentColor(item.instrumentId) }} /><span>{item.name}</span></button>)}</div>
  </>}>
    {({ range, dragging }) => view.items.length
      ? <ResponsiveContainer width="100%" height={340}><ForecastPlot view={view} data={data} domain={range} dragging={dragging} regimes={regimes} spans={spans} /></ResponsiveContainer>
      : noTickers}
  </ChartShell></div>;
}
const MemoChart = memo(ForecastChart);

const forecastColumns = [
  { key: "price", label: "Price €" },
  { key: "units", label: "Units" },
  { key: "value", label: "Value €" },
  { key: "total", label: "Total €" },
] as const;
type ForecastColumn = typeof forecastColumns[number]["key"];

/** Which data columns are shown; each applies to every ticker at once (Total € is the one column after the groups). The last one stays on. */
function useForecastColumns() {
  const [hidden, setHidden] = useState<ForecastColumn[]>([]);
  // Memoised on the hidden list: typing in the savings inputs re-renders Forecast but must not re-render the 50-row table.
  return useMemo(() => {
    const shown = (key: ForecastColumn) => !hidden.includes(key);
    const last = forecastColumns.length - hidden.length === 1;
    const controls = <details className="table-columns" data-testid="forecast-columns"><summary>Columns</summary><div className="column-options">
      {forecastColumns.map(column => <div className="column-option" key={column.key}>
        <label><input type="checkbox" data-testid={`forecast-column-${column.key}`} checked={shown(column.key)} disabled={last && shown(column.key)}
          onChange={event => setHidden(current => event.target.checked ? current.filter(key => key !== column.key) : [...current, column.key])} />{column.label}</label>
      </div>)}
      <button type="button" data-testid="forecast-columns-reset" onClick={() => setHidden([])}>Reset columns</button>
    </div></details>;
    return { controls, groupColumns: forecastColumns.filter(column => column.key !== "total" && shown(column.key)), showTotal: shown("total") };
  }, [hidden]);
}
type ForecastColumns = ReturnType<typeof useForecastColumns>;

const Tiles = memo(function Tiles({ projection }: { projection: Projection }) {
  return <ul className="forecast-tiles" aria-label="Projection by year">{projection.tiles.map(tile => <li key={tile.year} className="tile forecast-tile" data-testid={`forecast-tile-${tile.year}`}>
    <h3>{tile.year}</h3>
    <dl>
      <div data-field="invested"><dt>Total invested</dt><dd>{euro(tile.invested)}</dd></div>
      <div data-field="volume"><dt>Total volume</dt><dd>{euro(tile.volume)}</dd></div>
      <div data-field="dividends"><dt>Total dividends</dt><dd>{euro(tile.dividends)}</dd></div>
      <div data-field="with-dividends"><dt>Total with dividends</dt><dd><strong>{euro(tile.withDividends)}</strong></dd></div>
    </dl>
  </li>)}</ul>;
});

const ForecastTable = memo(function ForecastTable({ projection, columns }: { projection: Projection; columns: ForecastColumns }) {
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(projection.rows.length / pageSize));
  const current = Math.min(page, pages);
  // A shorter forecast can drop the current page; keep the clamp, so growing again does not jump back to the old page.
  if (page !== current) setPage(current);
  const rows = projection.rows.slice((current - 1) * pageSize, current * pageSize);
  const { groupColumns, showTotal } = columns;
  const grouped = groupColumns.length > 0;
  // Each ticker's cells carry its series class: a very light tint over the cell's own base colour, so sticky cells stay opaque.
  const tint = (id: number, first = false) => `forecast-s${instrumentSlot(id)}${first ? " group-start" : ""}`;
  const cell = (column: ForecastColumn, id: number, row: Projection["rows"][number]) => column === "price" ? euro(row.prices[id]) : column === "units" ? formatForecastUnits(row.units[id]) : euro(row.values[id]);
  return <section aria-label="Monthly projection">
    <div className="table-toolbar"><PageSize value={pageSize} onChange={value => { setPageSize(value); setPage(1); }} />{columns.controls}</div>
    <div className="forecast-table-scroll" tabIndex={0} role="region" aria-label="Monthly projection table">
      <table className="forecast-table" data-testid="forecast-table">
        <colgroup><col /></colgroup>
        {grouped && projection.items.map(item => <colgroup key={item.instrumentId} span={groupColumns.length} />)}
        {showTotal && <colgroup><col /></colgroup>}
        <thead>
          <tr><th scope="col" rowSpan={grouped ? 2 : 1} className="sticky-date">Date</th>
            {grouped && projection.items.map(item => <th scope="colgroup" colSpan={groupColumns.length} key={item.instrumentId} title={item.name} className={tint(item.instrumentId, true)}>{item.ticker}</th>)}
            {showTotal && <th scope="col" rowSpan={grouped ? 2 : 1} className="group-start">Total €</th>}</tr>
          {grouped && <tr>{projection.items.flatMap(item => groupColumns.map((column, index) => <th scope="col" key={`${item.instrumentId}${column.key}`} className={tint(item.instrumentId, index === 0)}>{column.label}</th>))}</tr>}
        </thead>
        <tbody>{rows.map(row => <tr key={row.k} data-testid="forecast-row">
          <th scope="row" className="sticky-date">{dateLabel(row.date)}</th>
          {projection.items.flatMap(item => groupColumns.map((column, index) => <td key={`${item.instrumentId}${column.key}`} className={tint(item.instrumentId, index === 0)}>{cell(column.key, item.instrumentId, row)}</td>))}
          {showTotal && <td className="group-start"><strong>{euro(row.total)}</strong></td>}
        </tr>)}</tbody>
      </table>
    </div>
    <div className="pagination">
      <button disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</button>
      <span>Page {current} of {pages}</span>
      <button disabled={current >= pages} onClick={() => setPage(current + 1)}>Next</button>
    </div>
  </section>;
});

/** An edit that leaves exactly the default schedule, while the server holds none, is untouched again: the defaults keep following the date. */
function revertsToDefaults(drafts: readonly CycleDraft[], start: string): boolean {
  const result = parseCycleDrafts(drafts);
  return result.valid && sameCycles(result.cycles as Cycle[], defaultCycles(start));
}

const countLabel = (count: number, kind: CycleKind) => `${count} ${kind === "BEAR" ? "bear" : "bull"} market${count === 1 ? "" : "s"}`;

/** The event list of the Advanced model. `drafts` null is the untouched default schedule; any edit turns it into an explicit list. */
function CycleEditor({ shown, edited, canRevert, result, start, windowMonths, onChange }: {
  shown: CycleDraft[]; edited: boolean; canRevert: boolean; result: ReturnType<typeof parseCycleDrafts>; start: string; windowMonths: number | null; onChange: (next: CycleDraft[] | null) => void;
}) {
  const names = cycleNames(shown.map(draft => draft.kind));
  const bears = shown.filter(draft => draft.kind === "BEAR").length;
  const change = (key: number, patch: Partial<CycleDraft>) => onChange(shown.map(draft => draft.key === key ? { ...draft, ...patch } : draft));
  const add = (kind: CycleKind) => onChange([...shown, newCycleDraft(kind, nextKey(), result.cycles, start)]);
  // One blur handler for the row (blur bubbles), one onChange: a valid percent is rewritten as shown (−31,50), and once focus leaves the row the rows settle into date order.
  // Rows keep their place while a field is being edited.
  const blur = (event: FocusEvent<HTMLLIElement>, key: number) => {
    let next = shown;
    if ((event.target as HTMLElement).dataset.field === "percent") {
      next = next.map(draft => {
        const parsed = draft.key === key ? parseCyclePercent(draft.kind, draft.percent) : null;
        const text = parsed?.value ? showCyclePercent(draft.kind, parsed.value) : draft.percent;
        return text === draft.percent ? draft : { ...draft, percent: text };
      });
    }
    if (!event.currentTarget.contains(event.relatedTarget as Node | null) && !result.errors.some(error => error.start)) {
      const order = next.map((draft, i) => ({ draft, at: monthKey(result.cycles[i], draft) })).sort((a, b) => a.at - b.at).map(item => item.draft);
      next = order;
    }
    // Only once focus has left the row (never mid-typing, where 30 on the way to 30,5 would match): an edit that ends on exactly the default schedule is untouched again.
    const left = !event.currentTarget.contains(event.relatedTarget as Node | null);
    if (left && edited && canRevert && revertsToDefaults(next, start)) onChange(null);
    else if (next.some((draft, i) => draft !== shown[i])) onChange(next);
  };
  const full = shown.length >= cycleMax;
  return <fieldset className="forecast-cycles" data-testid="forecast-cycles">
    <legend>Bear and bull markets</legend>
    <p className="muted forecast-cycle-count" data-testid="forecast-cycle-count" role="status">{countLabel(bears, "BEAR")} · {countLabel(shown.length - bears, "BULL")}</p>
    <p className="muted forecast-cycle-help">Outside these events the selected scenario's growth applies. A bear market is the total decline over its months, a bull market the growth p.a.{edited ? "" : " This default schedule starts today and moves with the date until you change it."}</p>
    {result.countError && <small className="field-error" role="alert">{result.countError}</small>}
    <ul className="forecast-cycle-list" data-testid="forecast-cycle-list" aria-label="Market events">
      {shown.map((draft, i) => {
        const cycle = result.cycles[i], errors = result.errors[i], name = names[i], kind = draft.kind.toLowerCase();
        const outside = !!cycle && windowMonths !== null && !cycleInWindow(start, windowMonths, cycle);
        const id = `forecast-cycle-${draft.key}`;
        const fieldError = (field: "start" | "duration" | "percent") => errors[field] && <small className="field-error" id={`${id}-${field}-error`} role="alert" data-testid={`forecast-cycle-${i}-${field}-error`}>{errors[field]}</small>;
        return <li key={draft.key} className={`forecast-cycle is-${kind}`} data-testid={`forecast-cycle-${i}`} data-kind={draft.kind} onBlur={event => blur(event, draft.key)}>
          <div className="forecast-cycle-head">
            <strong data-testid={`forecast-cycle-${i}-name`}>{name}</strong>
            <span className="muted" data-testid={`forecast-cycle-${i}-end`}>{cycle ? `ends ${cycleMonthLabel(cycleLastMonth(cycle))}` : ""}</span>
            {outside && <span className="forecast-cycle-outside" data-testid={`forecast-cycle-${i}-outside`}>outside the forecast</span>}
            <button type="button" className="forecast-cycle-remove" data-testid={`forecast-cycle-${i}-remove`} aria-label={`Remove ${name}`} onClick={() => onChange(shown.filter(item => item.key !== draft.key))}>Remove</button>
          </div>
          <div className="forecast-cycle-fields">
            <div className="forecast-cycle-field forecast-cycle-start"><span aria-hidden="true">Start</span>
              <div>
                <select data-testid={`forecast-cycle-${i}-month`} aria-label={`${name} start month`} aria-invalid={!!errors.start} aria-describedby={errors.start ? `${id}-start-error` : undefined} value={draft.month} onChange={event => change(draft.key, { month: event.target.value })}>
                  {cycleMonthNames.map((month, index) => <option key={month} value={String(index + 1)}>{month}</option>)}
                </select>
                <input inputMode="numeric" autoComplete="off" maxLength={4} data-testid={`forecast-cycle-${i}-year`} aria-label={`${name} start year`} aria-invalid={!!errors.start} aria-describedby={errors.start ? `${id}-start-error` : undefined} value={draft.year} onChange={event => change(draft.key, { year: event.target.value })} />
              </div>
            </div>
            <label className="forecast-cycle-field"><span aria-hidden="true">Months</span>
              <input inputMode="numeric" autoComplete="off" data-testid={`forecast-cycle-${i}-duration`} aria-label={`${name} duration in months, 1 to ${cycleDurationMax}`} aria-invalid={!!errors.duration} aria-describedby={errors.duration ? `${id}-duration-error` : undefined} value={draft.duration} onChange={event => change(draft.key, { duration: event.target.value })} />
            </label>
            <label className="forecast-cycle-field"><span aria-hidden="true">{draft.kind === "BEAR" ? "Total decline %" : "Growth p.a. %"}</span>
              <input inputMode="decimal" autoComplete="off" data-testid={`forecast-cycle-${i}-percent`} aria-label={`${name} ${draft.kind === "BEAR" ? "total decline in percent" : "growth in percent per year"}`} aria-invalid={!!errors.percent} aria-describedby={errors.percent ? `${id}-percent-error` : undefined} value={draft.percent} data-field="percent" onChange={event => change(draft.key, { percent: event.target.value })} />
            </label>
          </div>
          {fieldError("start")}{fieldError("duration")}{fieldError("percent")}
          {errors.overlap && <small className="field-error" role="alert" data-testid={`forecast-cycle-${i}-overlap`}>{errors.overlap}</small>}
        </li>;
      })}
    </ul>
    <div className="forecast-cycle-actions">
      <button type="button" data-testid="forecast-cycle-add-BEAR" disabled={full} onClick={() => add("BEAR")}>Add bear market</button>
      <button type="button" data-testid="forecast-cycle-add-BULL" disabled={full} onClick={() => add("BULL")}>Add bull market</button>
      <button type="button" data-testid="forecast-cycles-reset" disabled={!edited} onClick={() => onChange(null)}>Reset to default schedule</button>
    </div>
    {full && <small className="muted" role="status">The list is full ({cycleMax} events).</small>}
  </fieldset>;
}
/** Sort key of a row: its parsed start month, or (while unparsable) its place is kept by the caller not settling. */
const monthKey = (cycle: Cycle | null, draft: CycleDraft) => cycle ? Number(cycle.start.slice(0, 4)) * 12 + Number(cycle.start.slice(5, 7)) : Number(draft.year) * 12 + Number(draft.month);

export function Forecast({ id }: { id: string }) {
  const { revision, activeTab, dividendSyncs } = usePortfolioUpdates();
  const [basis, setBasis] = useState<ForecastBasis | null>(null);
  const [saved, setSaved] = useState<ForecastSettings | null>(null);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  // Each request owns its error, so one succeeding never hides the other's failure.
  const [settingsError, setSettingsError] = useState("");
  const [basisError, setBasisError] = useState("");
  const error = settingsError || basisError;
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const [saveState, setSaveState] = useState<{ status: "idle" | "saving" | "saved" | "error"; message: string }>({ status: "idle", message: "" });
  // Bumped to reload the basis (tab activation, Retry) and the settings (Retry only), never the drafts.
  const [basisRefresh, setBasisRefresh] = useState(0);
  const [settingsRetry, setSettingsRetry] = useState(0);
  const basisVersion = useRef(0);
  const settingsVersion = useRef(0);

  // The settings load once per portfolio, so edits survive tab switches and basis refreshes.
  useEffect(() => {
    const version = ++settingsVersion.current;
    setSaved(null); setDrafts(null);
    api<ForecastSettings>(`/api/portfolios/${id}/forecast-settings`).then(next => {
      if (version !== settingsVersion.current) return;
      setSaved(next); setDrafts(fromSettings(next)); setSettingsError("");
    }).catch((e: Error) => { if (version === settingsVersion.current) setSettingsError(e.message); });
    return () => { settingsVersion.current++; };
  }, [id, settingsRetry]);
  // A dividend sync finishes on the Dividends tab; coming back to Forecast refreshes the basis (drafts stay).
  const lastTab = useRef(activeTab);
  useEffect(() => {
    if (activeTab === "forecast" && lastTab.current !== "forecast") setBasisRefresh(value => value + 1);
    lastTab.current = activeTab;
  }, [activeTab]);
  useEffect(() => {
    const version = ++basisVersion.current;
    api<ForecastBasis>(`/api/portfolios/${id}/forecast`).then(next => {
      if (version !== basisVersion.current) return;
      setBasis(next); setBasisError("");
      // A removed item's saving must not come back if the same instrument id is added again.
      const present = new Set(next.items.map(item => item.instrumentId));
      setDrafts(current => current && { ...current, savings: Object.fromEntries(Object.entries(current.savings).filter(([key]) => present.has(Number(key)))), mc: Object.fromEntries(Object.entries(current.mc).filter(([key]) => present.has(Number(key)))) });
      setSaved(current => current && { ...current, savings: current.savings.filter(item => present.has(item.instrumentId)), monteCarlo: settingsMonteCarlo(current).filter(item => present.has(item.instrumentId)) });
    }).catch((e: Error) => { if (version === basisVersion.current) setBasisError(e.message); });
    return () => { basisVersion.current++; };
  }, [id, revision, basisRefresh, dividendSyncs]);

  const instrumentIds = useMemo(() => basis?.items.map(item => item.instrumentId) ?? [], [basis]);
  const priced = useMemo(() => new Set(basis?.items.filter(item => item.priceEur !== null).map(item => item.instrumentId)), [basis]);
  // Inputs of unpriced items are disabled: they are not validated, and their last saved amount is kept in the PUT until a quote returns.
  const effectiveSavings = useMemo(() => {
    const kept = Object.fromEntries((saved?.savings ?? []).map(item => [item.instrumentId, item.amount]));
    return Object.fromEntries(instrumentIds.map(itemId => [itemId, priced.has(itemId) ? drafts?.savings[itemId] ?? "" : kept[itemId] ?? ""]));
  }, [instrumentIds, priced, drafts, saved]);
  const savingErrors = useMemo(() => Object.fromEntries(instrumentIds.map(itemId => [itemId, priced.has(itemId) ? parseSaving(drafts?.savings[itemId] ?? "").error : null])), [instrumentIds, priced, drafts]);
  const rateErrors = useMemo(() => Object.fromEntries(scenarios.map(s => [s, drafts ? parseRate(drafts.rates[s]).error : null])) as Record<Scenario, string | null>, [drafts]);
  const horizonParsed = useMemo(() => drafts ? parseHorizon(drafts.horizon) : null, [drafts]);
  const horizonError = horizonParsed?.error ?? null;
  const horizonYears = horizonParsed?.value ?? null;
  // Market events: the untouched default schedule (drafts.cycles null) follows the forecast's start date.
  const asOf = basis?.asOf ?? null;
  const model = drafts?.model ?? "SIMPLE";
  const cycleDrafts = drafts?.cycles ?? null;
  const shownCycles = useMemo(() => cycleDrafts ?? (asOf ? defaultCycles(asOf).map((cycle, i) => draftFromCycle(cycle, -(i + 1))) : []), [cycleDrafts, asOf]);
  const cycleResult = useMemo(() => parseCycleDrafts(shownCycles), [shownCycles]);
  // Errors only block saving in the Advanced model; in Simple the editor is hidden and the stored events are left alone.
  const cyclesInvalid = model === "ADVANCED" && !cycleResult.valid;
  const savedCycles = useMemo(() => saved ? settingsCycles(saved) : null, [saved]);
  const cyclesField = useMemo(() => {
    if (!asOf) return undefined;
    if (cycleDrafts === null) return cyclesPatch(null, savedCycles, asOf);
    return cycleResult.valid ? cyclesPatch(cycleResult.cycles as Cycle[], savedCycles, asOf) : undefined;
  }, [asOf, cycleDrafts, cycleResult, savedCycles]);
  // The events the chart and the projection use: valid ones that overlap nothing, so a half-typed field never blanks the forecast.
  const activeCycles = useMemo(() => sortCycles(cycleResult.cycles.filter((cycle, i): cycle is Cycle => cycle !== null && !cycleResult.errors[i].overlap)), [cycleResult]);
  const cyclesKey = useMemo(() => JSON.stringify(model === "ADVANCED" ? activeCycles : []), [model, activeCycles]);
  // Monte Carlo overrides: like the events, errors only block saving while that model is selected; otherwise the stored overrides are left alone.
  const mcResult = useMemo(() => parseMcDrafts(drafts?.mc ?? {}, instrumentIds), [drafts?.mc, instrumentIds]);
  const mcInvalid = model === "MONTE_CARLO" && !mcResult.valid;
  const savedMc = useMemo(() => saved ? settingsMonteCarlo(saved) : [], [saved]);
  const mcField = useMemo(() => mcResult.valid ? monteCarloPatch(mcResult.overrides, savedMc) : undefined, [mcResult, savedMc]);
  // Monte Carlo ignores the scenario rates and disables their fields: an invalid rate draft is kept for Simple and Advanced, but while Monte Carlo is selected it neither blocks Save nor is sent (the saved rate goes instead).
  const ratesActive = model !== "MONTE_CARLO";
  const sentRates = useMemo(() => drafts ? Object.fromEntries(scenarios.map(s => [s, ratesActive || !rateErrors[s] ? drafts.rates[s] : show(saved?.rates[s] ?? defaultRates[s])])) as Record<Scenario, string> : null, [drafts, ratesActive, rateErrors, saved]);
  const invalid = Object.values(savingErrors).some(Boolean) || (ratesActive && Object.values(rateErrors).some(Boolean)) || !!horizonError || cyclesInvalid || mcInvalid;
  // No body for an invalid length or event list: nothing is built or sent until the fields are valid.
  const body = useMemo(() => drafts && horizonYears !== null && !cyclesInvalid ? settingsBody(drafts.scenario, sentRates ?? drafts.rates, effectiveSavings, instrumentIds, horizonYears, drafts.model, cyclesField, mcField) : null, [drafts, sentRates, effectiveSavings, instrumentIds, horizonYears, cyclesInvalid, cyclesField, mcField]);
  const savedBody = useMemo(() => saved ? settingsBody(saved.scenario, saved.rates, Object.fromEntries(saved.savings.map(s => [s.instrumentId, s.amount])), instrumentIds, settingsHorizon(saved), settingsModel(saved)) : null, [saved, instrumentIds]);
  // An invalid length is never sent, so it counts as a change by itself (the saved value is always valid).
  const dirty = !!drafts && !!savedBody && (!body || JSON.stringify(body) !== JSON.stringify(savedBody));

  const rate = drafts ? parseRate(drafts.rates[drafts.scenario]).value : null;
  // The live savings do not depend on whether the length or the event list is valid: an invalid event must never drop another ticker's saving from the chart.
  const savingsKey = useMemo(() => JSON.stringify(drafts ? settingsBody(drafts.scenario, drafts.rates, effectiveSavings, instrumentIds).savings : []), [drafts?.scenario, drafts?.rates, effectiveSavings, instrumentIds]);
  const liveProjection = useMemo(() => {
    // The Monte Carlo model has its own simulation: the scenario's rate does not apply, so nothing is projected here.
    if (!basis || rate === null || horizonYears === null || model === "MONTE_CARLO") return null;
    const savings = Object.fromEntries((JSON.parse(savingsKey) as { instrumentId: number; amount: string }[]).map(s => [s.instrumentId, s.amount]));
    return project({ start: basis.asOf, items: basis.items, rate, savings, invested: basis.invested, dividendsReceived: basis.dividendsReceived, horizonYears, cycles: JSON.parse(cyclesKey) as Cycle[] });
  }, [basis, rate, savingsKey, horizonYears, cyclesKey, model === "MONTE_CARLO"]);
  const projection = liveProjection;
  // Monte Carlo: the estimates (loaded once the model is selected), the tickers in the projection and the parameters in force for each.
  const estimates = useEstimates(id, model === "MONTE_CARLO" && !!basis, instrumentIds.join(","), basis?.asOf ?? "");
  const liveSavings = useMemo(() => Object.fromEntries((JSON.parse(savingsKey) as { instrumentId: number; amount: string }[]).map(s => [s.instrumentId, s.amount])) as Record<number, string>, [savingsKey]);
  // Every item of the basis has a parameter row and is validated, whether or not it is simulated right now (an unheld ticker without a saving is not).
  const mcParamsById = useMemo(() => Object.fromEntries((basis?.items ?? []).map(item => [item.instrumentId, mcParams(estimates.byId[item.instrumentId], drafts?.mc[item.instrumentId])])) as Record<number, McParams>, [basis, estimates.byId, drafts?.mc]);
  const changeMc = (itemId: number, patch: Partial<McOverrideDraft>) => edit(d => ({ ...d, mc: { ...d.mc, [itemId]: { ...(d.mc[itemId] ?? { expectedReturn: null, volatility: null }), ...patch } } }));
  const resetMc = (itemId: number) => edit(d => ({ ...d, mc: Object.fromEntries(Object.entries(d.mc).filter(([key]) => Number(key) !== itemId)) }));
  // One owner for the legend toggles: the chart, the tiles and the table all read them. Ids of items that left the projection are ignored by visibleProjection.
  const [hiddenTickers, setHiddenTickers] = useState<number[]>([]);
  useEffect(() => { setHiddenTickers(current => current.length ? [] : current); }, [id]);
  const toggleTicker = useCallback((itemId: number) => setHiddenTickers(current => current.includes(itemId) ? current.filter(value => value !== itemId) : [...current, itemId]), []);
  const view = useMemo(() => projection && visibleProjection(projection, hiddenTickers), [projection, hiddenTickers]);
  const columns = useForecastColumns();

  const edit = (change: (current: Drafts) => Drafts) => { setDrafts(current => current && change(current)); if (saveState.status !== "idle") setSaveState({ status: "idle", message: "" }); };
  const save = async () => {
    // One PUT at a time: an older response must never overwrite newer settings, and edits stay possible meanwhile.
    if (!body || invalid || saveInFlight.current) return;
    saveInFlight.current = true;
    const sentCycles = cycleDrafts;
    const sentMc = drafts?.mc ?? {};
    setSaving(true);
    setSaveState({ status: "saving", message: "" });
    try {
      const next = await api<ForecastSettings>(`/api/portfolios/${id}/forecast-settings`, { method: "PUT", body: JSON.stringify(body) });
      // Drafts stay as typed: edits made while the request was in flight must survive. Dirtiness compares normalised values.
      setSaved(next);
      // The PUT left the stored events alone, so a returned list that differs from what the drafts show was saved elsewhere (another tab). Take it over, unless the events were edited meanwhile.
      if (body.cycles === undefined && (sentCycles === null || cycleResult.valid)) {
        const returned = settingsCycles(next);
        const stale = sentCycles === null ? returned !== null : returned === null || !sameCycles(cycleResult.cycles as Cycle[], returned);
        if (stale) setDrafts(current => current && current.cycles === sentCycles ? { ...current, cycles: returned?.map(cycle => draftFromCycle(cycle, nextKey())) ?? null } : current);
      }
      // Likewise for the Monte Carlo overrides: a PUT without them leaves the stored list alone, so a returned list that differs from what the drafts show was saved elsewhere.
      // Take it over unless the overrides were edited meanwhile.
      if (body.monteCarlo === undefined && mcResult.valid) {
        const returned = settingsMonteCarlo(next);
        if (!sameOverrides(returned, mcResult.overrides)) setDrafts(current => current && JSON.stringify(current.mc) === JSON.stringify(sentMc) ? { ...current, mc: draftsFromOverrides(returned) } : current);
      }
      setSaveState({ status: "saved", message: "Saved." });
    } catch (e) {
      const fields = e instanceof APIError ? Object.values(e.details?.fields ?? {}) : [];
      setSaveState({ status: "error", message: [(e as Error).message, ...fields].join(" ") });
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  const incompleteDividends = !!basis && (basis.dividendsIncomplete || basis.items.some(item => item.annualDividendPerUnitEur === null));
  return <section className="forecast" aria-busy={(!basis || !drafts) && !error} data-testid="forecast">
    {error && <p className="error" role="alert">{error}</p>}
    {!basis || !drafts ? (error
      ? <p><button type="button" data-testid="forecast-retry" onClick={() => { setSettingsError(""); setBasisError(""); if (!drafts) setSettingsRetry(value => value + 1); if (!basis) setBasisRefresh(value => value + 1); }}>Retry</button></p>
      : <p>Loading forecast…</p>)
      : !basis.items.length ? <p>No items yet. <Link href={`/portfolios/${id}/items`}>Manage items</Link></p>
      : <>
        <h2>Projection</h2>
        {incompleteDividends && <p className="hint forecast-notice" role="status" data-testid="forecast-dividend-notice">Dividend figures may be incomplete. <Link href={`/portfolios/${id}/dividends`}>Sync dividends</Link></p>}
        <div className="forecast-settings">
          <div className="forecast-settings-side">
          <fieldset className="forecast-model" data-testid="forecast-model">
            <legend>Model</legend>
            <div className="forecast-model-options" role="radiogroup" aria-label="Forecast model">
              {forecastModels.map(value => <label key={value} className="forecast-radio"><input type="radio" name={`forecast-model-${id}`} value={value} data-testid={`forecast-model-${value}`} checked={drafts.model === value} onChange={() => edit(d => ({ ...d, model: value }))} />{forecastModelLabels[value]}</label>)}
            </div>
            <small className="muted" data-testid="forecast-model-note">{drafts.model === "SIMPLE" ? "The scenario's growth applies every month." : drafts.model === "ADVANCED" ? "Adds bear and bull markets on top of the scenario." : "Simulates thousands of random paths per ticker and shows the spread of outcomes instead of one line."}</small>
          </fieldset>
          <fieldset className="forecast-scenarios" data-testid="forecast-scenarios" disabled={model === "MONTE_CARLO"}>
            <legend>Scenario · growth p.a.</legend>
            {model === "MONTE_CARLO" && <p className="muted forecast-scenarios-note" data-testid="forecast-scenarios-note">Not used by Monte Carlo: each ticker has its own return and volatility below.</p>}
            {scenarios.map(s => <div key={s} className="forecast-scenario">
              <label className="forecast-radio"><input type="radio" name={`forecast-scenario-${id}`} value={s} data-testid={`forecast-scenario-${s}`} checked={drafts.scenario === s} onChange={() => edit(d => ({ ...d, scenario: s }))} />{scenarioLabels[s]}</label>
              <label className="forecast-rate"><span className="sr-only">{scenarioLabels[s]} growth rate in percent per year</span>
                <input inputMode="decimal" autoComplete="off" data-testid={`forecast-rate-${s}`} value={drafts.rates[s]} aria-invalid={ratesActive && !!rateErrors[s]} aria-describedby={ratesActive && rateErrors[s] ? `forecast-rate-error-${s}` : undefined} onChange={event => edit(d => ({ ...d, rates: { ...d.rates, [s]: event.target.value } }))} /> %</label>
              {ratesActive && rateErrors[s] && <small className="field-error" id={`forecast-rate-error-${s}`} role="alert">{rateErrors[s]}</small>}
            </div>)}
          </fieldset>
          <fieldset className="forecast-horizon" data-testid="forecast-horizon-group">
            <legend>Forecast length</legend>
            <div className="forecast-horizon-row">
              <label htmlFor="forecast-horizon-input" className="sr-only">Forecast length in years, from {horizonMin} to {horizonMax}</label>
              <input id="forecast-horizon-input" inputMode="numeric" autoComplete="off" data-testid="forecast-horizon" value={drafts.horizon} aria-invalid={!!horizonError}
                aria-describedby={horizonYears === null ? "forecast-horizon-error" : "forecast-horizon-note"} onChange={event => edit(d => ({ ...d, horizon: event.target.value }))} /> <span aria-hidden="true">years</span>
            </div>
            {horizonYears === null ? <small className="field-error" id="forecast-horizon-error" role="alert">{horizonError}</small>
              : <small className="muted" id="forecast-horizon-note">Until {dateLabel(horizonEnd(basis.asOf, horizonYears))}</small>}
          </fieldset>
          </div>
          <fieldset className="forecast-savings" data-testid="forecast-savings">
            <legend>Monthly saving per ticker (€)</legend>
            {basis.items.map(item => {
              const noPrice = item.priceEur === null;
              return <div key={item.instrumentId} className={`forecast-saving${noPrice ? " is-disabled" : ""}`} data-testid={`forecast-saving-row-${item.instrumentId}`}>
                <label htmlFor={`forecast-saving-${item.instrumentId}`}><i style={{ background: instrumentColor(item.instrumentId) }} /><strong>{item.ticker}</strong> <span className="muted">{item.name}</span></label>
                <input id={`forecast-saving-${item.instrumentId}`} inputMode="decimal" autoComplete="off" placeholder="0,00" disabled={noPrice} data-testid={`forecast-saving-${item.instrumentId}`}
                  value={noPrice ? "" : drafts.savings[item.instrumentId] ?? ""} aria-invalid={!!savingErrors[item.instrumentId]} aria-describedby={`forecast-saving-note-${item.instrumentId}`}
                  onChange={event => edit(d => ({ ...d, savings: { ...d.savings, [item.instrumentId]: event.target.value } }))} />
                <small id={`forecast-saving-note-${item.instrumentId}`} className={savingErrors[item.instrumentId] ? "field-error" : "muted"} role={savingErrors[item.instrumentId] ? "alert" : undefined}>
                  {noPrice ? "No price" : savingErrors[item.instrumentId] ?? `${euro(item.priceEur!)} per unit`}</small>
              </div>;
            })}
          </fieldset>
        </div>
        {model === "ADVANCED" && <CycleEditor shown={shownCycles} edited={cycleDrafts !== null} result={cycleResult} start={basis.asOf} windowMonths={horizonYears === null ? null : 12 * horizonYears}
          onChange={next => edit(d => ({ ...d, cycles: next }))} canRevert={savedCycles === null} />}
        {model === "MONTE_CARLO" && <McParameters items={basis.items} drafts={drafts.mc} result={mcResult} estimates={estimates} onChange={changeMc} onReset={resetMc} />}
        <div className="forecast-save">
          <button type="button" className="primary" data-testid="forecast-save" disabled={!dirty || invalid || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
          <span className="forecast-save-state" role="status" data-testid="forecast-save-state" data-state={saveState.status === "idle" && dirty ? "unsaved" : saveState.status}>
            {saveState.status === "error" ? <span className="field-error">{saveState.message}</span> : saveState.status === "saved" && !dirty ? "Saved." : dirty ? (invalid ? "Fix the highlighted fields to save." : "Unsaved changes") : ""}
          </span>
        </div>
        {(model === "MONTE_CARLO" ? basis.items.filter(item => Number(item.units) > 0 && !(Number(item.priceEur) > 0)) : projection?.excluded ?? []).map(item => <p key={item.instrumentId} className="hint forecast-notice" role="status" data-testid="forecast-excluded">No price for {item.ticker}: excluded</p>)}
        {model === "MONTE_CARLO" ? (horizonYears === null
          ? <p className="field-error" role="alert" data-testid="forecast-horizon-message">Enter a valid forecast length ({horizonMin} to {horizonMax} years) to see the projection.</p>
          : <McSection basis={basis} savings={liveSavings} horizonYears={horizonYears} params={mcParamsById} hidden={hiddenTickers} onToggle={toggleTicker} />)
        : !projection ? <>
          {rate === null && <p className="field-error" role="alert">Enter a valid rate for {scenarioLabels[drafts.scenario]} to see the projection.</p>}
          {horizonYears === null && <p className="field-error" role="alert" data-testid="forecast-horizon-message">Enter a valid forecast length ({horizonMin} to {horizonMax} years) to see the projection.</p>}
        </>
          : !projection.items.length ? <p role="status" data-testid="forecast-empty">Nothing to project yet. Enter a monthly saving for a ticker above.</p>
          : <>
            <MemoChart projection={projection} view={view ?? projection} start={basis.asOf} onToggle={toggleTicker} cycles={model === "ADVANCED" ? activeCycles : null} />
            {view && view.items.length ? <>
              <Tiles projection={view} />
              <ForecastTable projection={view} columns={columns} />
            </> : <p className="hint" data-testid="forecast-no-tickers-table">No tickers selected. Use the legend to show a ticker.</p>}
          </>}
      </>}
  </section>;
}
