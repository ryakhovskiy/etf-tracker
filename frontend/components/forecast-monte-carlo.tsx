"use client";
// The Monte Carlo model's parts of the Forecast tab: estimates loading, the per-ticker parameter list, and the simulation result (fan chart, year tiles, percentile table).
import Decimal from "decimal.js";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "../lib/api";
import { chartTickLabel, type ChartRange } from "../lib/chart-range";
import { instrumentColor, instrumentSlot } from "../lib/colors";
import { addMonths, cycleMonthLabel, tileYearsFor, type ForecastBasis, type ForecastItem, type McDraftsResult, type McEstimate, type McEstimates, type McOverrideDraft, type McWarning } from "../lib/forecast";
import { type Bands, type BandKey, chanceAtLeast, cycleRanges, mcPaths, type McResult } from "../lib/monte-carlo";
import { runSimulation } from "../lib/monte-carlo-client";
import { mcInput, mcParams, type McParams, type McSource } from "../lib/monte-carlo-input";
import { axisEuro, dateLabel } from "../lib/performance";
import { euro } from "../lib/transactions";
import { ChartShell } from "./chart-shell";
import { PageSize } from "./table-controls";

const periodKey = "holdings:forecast-period";
const show = (value: string) => value.replace(".", ",");
const dayTime = (date: string) => Date.parse(`${date}T00:00:00Z`);
/** A simulated amount (a float) for display: rounded half-up to cents like every other figure. */
const eur = (value: number) => euro(new Decimal(value).toFixed(2));
/**
 * `12 %`, `3,4 %`, `< 0,1 %` for a small but real chance, `> 99,9 %` for a near certainty. Rounded half-up on the decimal value;
 * `100 %` only when every path qualifies, never as the rounding of 1990 out of 2000.
 */
export function formatChance(share: number): string {
  if (!(share > 0)) return "0 %";
  if (share >= 1) return "100 %";
  const percent = new Decimal(share).mul(100);
  if (percent.lt("0.1")) return "< 0,1 %";
  if (percent.gt("99.9")) return "> 99,9 %";
  const digits = percent.lt(10) || percent.gte("99.5") ? 1 : 0;
  return `${percent.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP).toFixed(digits).replace(".", ",")} %`;
}

// ---- Estimates ----

export type EstimatesState = { status: "idle" | "loading" | "ready" | "error"; byId: Record<number, McEstimate>; error: string };

/**
 * Loads the estimates once the Monte Carlo model is in use (the endpoint may fetch price history, so Simple and Advanced never call it).
 * A result belongs to one portfolio, one set of items and one calendar month (`asOf`): it is only exposed while all three match, never while a newer
 * request is pending or after it failed, so the simulation can never use another set's estimates. A request is skipped only when its own result is ready.
 */
export function useEstimates(id: string, enabled: boolean, idsKey: string, asOf: string): EstimatesState & { retry: () => void } {
  const key = `${id}|${idsKey}|${asOf.slice(0, 7)}`;
  const [state, setState] = useState<EstimatesState & { key: string }>({ status: "idle", byId: {}, error: "", key: "" });
  const [attempt, setAttempt] = useState(0);
  const version = useRef(0);
  const current = useRef(state);
  current.current = state;
  const active = enabled && !!idsKey && !!asOf;
  useEffect(() => {
    if (!active) return;
    // This key's own result is already here: nothing to fetch.
    if (current.current.key === key && current.current.status === "ready") return;
    const mine = ++version.current;
    setState({ status: "loading", byId: {}, error: "", key });
    api<McEstimates>(`/api/portfolios/${id}/forecast-estimates`).then(data => {
      if (mine !== version.current) return;
      setState({ status: "ready", byId: Object.fromEntries(data.items.map(item => [item.instrumentId, item])), error: "", key });
    }).catch((e: Error) => {
      if (mine === version.current) setState({ status: "error", byId: {}, error: e.message, key });
    });
    return () => { version.current++; };
  }, [key, active, id, attempt]);
  const retry = () => setAttempt(value => value + 1);
  if (!active) return { status: "idle", byId: {}, error: "", retry };
  // Before the effect has started the request for a new key, the state still belongs to the old one.
  if (state.key !== key) return { status: "loading", byId: {}, error: "", retry };
  return { status: state.status, byId: state.status === "ready" ? state.byId : {}, error: state.error, retry };
}

// ---- Parameters ----

/** What a warning means for the ticker. The wording follows the backend's `source`, not the user's edits: a HISTORY estimate with a warning is still used, only a FALLBACK one is replaced by the default. */
const warningText = (warning: McWarning, source: McEstimate["source"]): string => {
  const fallback = source === "FALLBACK";
  switch (warning) {
    case "TOO_LITTLE_HISTORY": return "Less than 24 months of price history, so the fallback applies.";
    case "NO_HISTORY": return "No price history, so the fallback applies.";
    case "FX_UNAVAILABLE": return fallback ? "Exchange rates are missing for the history, so the fallback applies." : "Exchange rates are missing for some months; those months are left out and the estimate uses the rest.";
    case "YAHOO_FAILED": return fallback ? "The price history could not be refreshed and too little is stored, so the fallback applies." : "The price history could not be refreshed; the stored history was used.";
  }
};
const sourceLabel: Record<McSource, string> = { ESTIMATE: "Estimate", FALLBACK: "Fallback", EDITED: "Edited" };

/** What the list says about a ticker's history: the month count and range, or why there is none. */
function historyText(estimate: McEstimate | undefined, status: EstimatesState["status"]): string {
  if (!estimate) return status === "loading" ? "Loading estimate…" : status === "error" ? "Estimate unavailable" : "No estimate yet";
  if (!estimate.months || !estimate.from || !estimate.to) return "No usable history";
  return `${estimate.months} months of history (${cycleMonthLabel(estimate.from)} – ${cycleMonthLabel(estimate.to)})`;
}

type ParametersProps = {
  items: readonly ForecastItem[];
  drafts: Record<number, McOverrideDraft>;
  result: McDraftsResult;
  estimates: EstimatesState & { retry: () => void };
  onChange: (instrumentId: number, patch: Partial<McOverrideDraft>) => void;
  onReset: (instrumentId: number) => void;
};

/** One card per ticker: the estimate and where it comes from, and two inputs for return and volatility that show the estimate until edited. */
export function McParameters({ items, drafts, result, estimates, onChange, onReset }: ParametersProps) {
  return <fieldset className="forecast-mc-params" data-testid="forecast-mc-params">
    <legend>Return and volatility per ticker</legend>
    <p className="muted forecast-mc-help">Median return and volatility p.a., estimated from each ticker's monthly price history in EUR (the return is pulled toward 7 % when the history is short). Edit a value to override it; it applies at once and is saved with Save.</p>
    <p className="muted forecast-mc-help" data-testid="forecast-mc-cycles-note">Market cycles are random and shared by all tickers in a path: a gap of {cycleRanges.gapMonths[0]}–{cycleRanges.gapMonths[1]} months, a bear market of {cycleRanges.bearMonths[0]}–{cycleRanges.bearMonths[1]} months
      falling {cycleRanges.bearDecline[0] * 100}–{cycleRanges.bearDecline[1] * 100} %, then a bull market of {cycleRanges.bullMonths[0]}–{cycleRanges.bullMonths[1]} months that brings each pair to 6 % p.a. Every path starts in a random phase. These ranges are fixed.</p>
    {result.countError && <small className="field-error" role="alert" data-testid="forecast-mc-count-error">{result.countError}</small>}
    {estimates.status === "loading" && <p className="hint" role="status" data-testid="forecast-mc-estimates-loading">Loading estimates… Until they arrive the simulation uses your edits or the fallback ({show("7.00")} % return, {show("18.00")} % volatility).</p>}
    {estimates.status === "error" && <p className="field-error" role="alert" data-testid="forecast-mc-estimates-error">Estimates could not be loaded: {estimates.error} The simulation uses your edits or the fallback. <button type="button" data-testid="forecast-mc-estimates-retry" onClick={estimates.retry}>Retry</button></p>}
    <ul className="forecast-mc-list" aria-label="Parameters per ticker">
      {items.map(item => {
        const id = item.instrumentId, estimate = estimates.byId[id], draft = drafts[id], errors = result.errors[id];
        const params = mcParams(estimate, draft);
        const base = estimate ?? { expectedReturn: "7.00", volatility: "18.00" };
        const returnError = errors?.expectedReturn ?? null, volError = errors?.volatility ?? null;
        return <li key={id} className="forecast-mc-item" data-testid={`forecast-mc-row-${id}`}>
          <div className="forecast-mc-head">
            <i style={{ background: instrumentColor(id) }} aria-hidden="true" />
            <strong>{item.ticker}</strong> <span className="muted forecast-mc-name">{item.name}</span>
            <span className={`forecast-mc-source is-${params.source.toLowerCase()}`} data-testid={`forecast-mc-source-${id}`}>{sourceLabel[params.source]}</span>
          </div>
          <p className="muted forecast-mc-meta" data-testid={`forecast-mc-history-${id}`}>{historyText(estimate, estimates.status)}</p>
          {estimate?.warning && <p className="hint forecast-mc-warning" role="status" data-testid={`forecast-mc-warning-${id}`}>{warningText(estimate.warning, estimate.source)}</p>}
          <div className="forecast-mc-fields">
            <label className="forecast-mc-field"><span>Return p.a. (%)</span>
              <input inputMode="decimal" autoComplete="off" data-testid={`forecast-mc-return-${id}`} aria-label={`${item.ticker} expected return in percent per year`} aria-invalid={!!returnError} aria-describedby={returnError ? `forecast-mc-return-error-${id}` : undefined}
                value={draft?.expectedReturn ?? show(base.expectedReturn)} onChange={event => onChange(id, { expectedReturn: event.target.value })} />
              <small className="muted" data-testid={`forecast-mc-estimate-return-${id}`}>{estimate ? `Estimate ${show(estimate.expectedReturn)}` : "Fallback 7,00"}{estimate?.rawReturn ? ` · raw ${show(estimate.rawReturn)}` : ""}</small>
              {returnError && <small className="field-error" id={`forecast-mc-return-error-${id}`} role="alert" data-testid={`forecast-mc-return-error-${id}`}>{returnError}</small>}
            </label>
            <label className="forecast-mc-field"><span>Volatility p.a. (%)</span>
              <input inputMode="decimal" autoComplete="off" data-testid={`forecast-mc-volatility-${id}`} aria-label={`${item.ticker} volatility in percent per year`} aria-invalid={!!volError} aria-describedby={volError ? `forecast-mc-volatility-error-${id}` : undefined}
                value={draft?.volatility ?? show(base.volatility)} onChange={event => onChange(id, { volatility: event.target.value })} />
              <small className="muted" data-testid={`forecast-mc-estimate-volatility-${id}`}>{estimate ? `Estimate ${show(estimate.volatility)}` : "Fallback 18,00"}</small>
              {volError && <small className="field-error" id={`forecast-mc-volatility-error-${id}`} role="alert" data-testid={`forecast-mc-volatility-error-${id}`}>{volError}</small>}
            </label>
            <button type="button" className="forecast-mc-reset" data-testid={`forecast-mc-reset-${id}`} disabled={!draft} aria-label={`Reset ${item.ticker} to the estimate`} onClick={() => onReset(id)}>Reset to estimate</button>
          </div>
        </li>;
      })}
    </ul>
  </fieldset>;
}

// ---- Simulation hook ----

/** `computing`: a job is actually running (not only waiting out the pause before it); `progress` is its fraction 0..1. */
type SimState = { status: "running" | "ready" | "error"; result: McResult | null; error: string; computing: boolean; progress: number };

/** Runs the simulation for `key`'s input after a short pause (typing in a field re-runs it), in a worker. The previous result stays until the new one arrives or the run fails. */
function useSimulation(input: ReturnType<typeof mcInput>, key: string): SimState & { retry: () => void } {
  const latest = useRef(input);
  latest.current = input;
  const [state, setState] = useState<SimState>({ status: "running", result: null, error: "", computing: false, progress: 0 });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const next = latest.current;
    if (!next) { setState({ status: "ready", result: null, error: "", computing: false, progress: 0 }); return; }
    // A new run (or a restart after a cancel) starts again from 0.
    setState(current => ({ ...current, status: "running", error: "", computing: false, progress: 0 }));
    let job: ReturnType<typeof runSimulation> | null = null;
    const timer = setTimeout(() => {
      setState(current => ({ ...current, computing: true, progress: 0 }));
      job = runSimulation(next, progress => setState(current => ({ ...current, progress })));
      job.promise.then(result => setState({ status: "ready", result, error: "", computing: false, progress: 1 }), (e: Error) => setState({ status: "error", result: null, error: e.message, computing: false, progress: 0 }));
    }, 200);
    return () => { clearTimeout(timer); job?.cancel(); };
  }, [key, attempt]);
  return { ...state, retry: () => setAttempt(value => value + 1) };
}

/** The bar appears only once a computation has taken longer than `progressDelayMs`, then stays at least `progressMinMs` (so it never flickers); a failure hides it at once. A restart keeps it up. */
export const progressDelayMs = 300;
export const progressMinMs = 400;
function useProgressVisible(computing: boolean, status: SimState["status"]): boolean {
  const [visible, setVisible] = useState(false);
  const shownAt = useRef(0);
  useEffect(() => {
    if (!computing || visible) return;
    const timer = setTimeout(() => { shownAt.current = Date.now(); setVisible(true); }, progressDelayMs);
    return () => clearTimeout(timer);
  }, [computing, visible]);
  useEffect(() => {
    if (!visible || status === "running") return;
    const wait = status === "error" ? 0 : Math.max(0, progressMinMs - (Date.now() - shownAt.current));
    const timer = setTimeout(() => setVisible(false), wait);
    return () => clearTimeout(timer);
  }, [visible, status]);
  return visible;
}

/** A determinate progress bar. The text is the visible label; the bar itself is the progressbar (its children are presentational), so only start and finish are announced, by the status line. */
function Progress({ fraction }: { fraction: number }) {
  const percent = Math.min(100, Math.max(0, Math.floor(fraction * 100)));
  return <div className="forecast-mc-progress" data-testid="forecast-mc-progress" role="progressbar" aria-label="Simulation progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
    <p className="forecast-mc-progress-label">Simulating… <span data-testid="forecast-mc-progress-value">{percent} %</span></p>
    <div className="forecast-mc-progress-track"><div className="forecast-mc-progress-fill" style={{ width: `${percent}%` }} /></div>
  </div>;
}

// ---- Fan chart ----

type Selection = "total" | number;

function bandsOf(result: McResult, selection: Selection): Bands {
  if (selection === "total") return result.total;
  return result.tickers.find(ticker => ticker.instrumentId === selection)?.bands ?? result.total;
}

type FanRow = { k: number; date: number; band1090: [number, number]; band2575: [number, number]; p50: number; paid: number };

function FanTooltip({ bands, paid, dates, k }: { bands: Bands; paid: Float64Array; dates: string[]; k: number }) {
  if (!dates[k]) return null;
  return <div className="chart-tooltip forecast-tooltip" data-testid="forecast-mc-tooltip">
    <strong>{dateLabel(dates[k])}</strong>
    <p>P90: {eur(bands.p90[k])}</p>
    <p><strong>Median: {eur(bands.p50[k])}</strong></p>
    <p>P10: {eur(bands.p10[k])}</p>
    <p>Paid in: {eur(paid[k])}</p>
  </div>;
}

type Legend = { id: number; name: string }[];
type FanProps = { result: McResult; dates: string[]; selection: Selection; paid: Float64Array; start: string; allTickers: Legend; hidden: readonly number[]; onToggle: (id: number) => void };

/** The ticker toggles: they own nothing, `hidden` lives in Forecast and drives the fan, the tiles and the table. */
function TickerLegend({ allTickers, hidden, onToggle }: { allTickers: Legend; hidden: readonly number[]; onToggle: (id: number) => void }) {
  return <div className="chart-legend" role="group" aria-label="Chart tickers">{allTickers.map(item => <button key={item.id} type="button" aria-pressed={!hidden.includes(item.id)} onClick={() => onToggle(item.id)}><i style={{ background: instrumentColor(item.id) }} /><span>{item.name}</span></button>)}</div>;
}

function FanChart({ result, dates, selection, paid, start, allTickers, hidden, onToggle }: FanProps) {
  const bands = bandsOf(result, selection);
  const data = useMemo<FanRow[]>(() => dates.map((date, k) => ({ k, date: dayTime(date), band1090: [bands.p10[k], bands.p90[k]], band2575: [bands.p25[k], bands.p75[k]], p50: bands.p50[k], paid: paid[k] })), [bands, dates, paid]);
  const bounds: ChartRange = [dayTime(start), dayTime(dates[dates.length - 1])];
  return <div data-testid="forecast-mc-chart"><ChartShell title={selection === "total" ? "Projected portfolio value: spread of outcomes" : "Projected value of one ticker: spread of outcomes"} bounds={bounds} plotLabel="Monte Carlo forecast chart" helpId="forecast-mc-chart-help" defaultPeriod="max" storageKey={periodKey} footer={<>
    <p className="chart-interaction-hint">Toggle tickers to update the chart, tiles and table (the total always adds up the shown tickers path by path).</p>
    <p className="forecast-mc-key chart-interaction-hint" data-testid="forecast-mc-key"><span className="is-median"><i />Median</span> <span className="is-band50"><i />P25–P75</span> <span className="is-band80"><i />P10–P90</span> <span className="is-paid"><i />Paid in</span></p>
    <TickerLegend allTickers={allTickers} hidden={hidden} onToggle={onToggle} />
  </>}>
    {({ range, dragging }) => <ResponsiveContainer width="100%" height={340}>
      <ComposedChart data={data} margin={{ top: 30, right: 30, bottom: 10, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis minTickGap={32} tickMargin={10} tick={{ fontSize: 12 }} dataKey="date" type="number" scale="time" domain={range} allowDataOverflow tickFormatter={value => chartTickLabel(value, range)} />
        <YAxis width="auto" tickFormatter={axisEuro} />
        <Tooltip active={dragging ? false : undefined} content={({ active, payload, label }) => active && payload?.length && Number(label) >= range[0] && Number(label) <= range[1] ? <FanTooltip bands={bands} paid={paid} dates={dates} k={Number(payload[0].payload.k)} /> : null} />
        {/* The band opacities live in forecast.css (--fan-outer, --fan-inner): scripts/check-theme-contrast.mjs reads them. */}
        <Area className="fan-band-outer" dataKey="band1090" type="linear" stroke="none" fill="var(--fan-median)" isAnimationActive={false} name="P10–P90" />
        <Area className="fan-band-inner" dataKey="band2575" type="linear" stroke="none" fill="var(--fan-median)" isAnimationActive={false} name="P25–P75" />
        {/* Each line sits on a wider --surface halo: the median is the same colour as the bands behind it, so on the bands alone it would not stand out. */}
        <Line className="fan-halo" dataKey="paid" type="linear" stroke="var(--surface)" strokeWidth={5} strokeDasharray="6 4" dot={false} isAnimationActive={false} legendType="none" tooltipType="none" />
        <Line dataKey="paid" type="linear" stroke="var(--fan-paid)" strokeWidth={2} strokeDasharray="6 4" dot={false} isAnimationActive={false} name="Paid in" />
        <Line className="fan-halo" dataKey="p50" type="linear" stroke="var(--surface)" strokeWidth={6} dot={false} isAnimationActive={false} legendType="none" tooltipType="none" />
        <Line dataKey="p50" type="linear" stroke="var(--fan-median)" strokeWidth={2.5} dot={false} isAnimationActive={false} name="Median" />
      </ComposedChart>
    </ResponsiveContainer>}
  </ChartShell></div>;
}
const MemoFan = memo(FanChart);

// ---- Tiles ----

/** The last row of a calendar year. */
function lastRowOfYear(dates: string[], year: number): number {
  for (let k = dates.length - 1; k >= 0; k--) if (dates[k].startsWith(`${year}-`)) return k;
  return -1;
}

export type Target = { text: string; value: number | null; error: string | null };
/** A target amount in EUR: empty means none; otherwise a positive number with up to 2 decimals (comma or dot). */
export function parseTarget(raw: string): Target {
  const text = raw.trim().replace(",", ".");
  if (text === "") return { text: raw, value: null, error: null };
  if (!/^\d+(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0) return { text: raw, value: null, error: "Enter an amount in euros greater than 0, with up to 2 decimals." };
  return { text: raw, value: Number(text), error: null };
}

const Tiles = memo(function Tiles({ result, dates, target }: { result: McResult; dates: string[]; target: number | null }) {
  const startYear = Number(dates[0].slice(0, 4)), endYear = Number(dates[dates.length - 1].slice(0, 4));
  const years = tileYearsFor(startYear, endYear);
  return <ul className="forecast-tiles" aria-label="Projection by year" data-testid="forecast-mc-tiles">{years.map(year => {
    const k = lastRowOfYear(dates, year);
    if (k < 0) return null;
    const last = k === dates.length - 1;
    return <li key={year} className="tile forecast-tile" data-testid={`forecast-mc-tile-${year}`}>
      <h3>{year}</h3>
      <dl>
        <div data-field="paid"><dt>Paid in</dt><dd>{eur(result.paidIn[k])}</dd></div>
        <div data-field="p90"><dt>P90 (good case)</dt><dd>{eur(result.total.p90[k])}</dd></div>
        <div data-field="p50"><dt>Median</dt><dd><strong>{eur(result.total.p50[k])}</strong></dd></div>
        <div data-field="p10"><dt>P10 (bad case)</dt><dd>{eur(result.total.p10[k])}</dd></div>
        <div data-field="below"><dt>Chance below paid in</dt><dd>{formatChance(result.belowPaid[k])}</dd></div>
        {last && target !== null && <div data-field="target"><dt>Chance to reach {eur(target)}</dt><dd><strong>{formatChance(chanceAtLeast(result.finalTotals, target))}</strong></dd></div>}
      </dl>
    </li>;
  })}</ul>;
});

// ---- Table ----

const percentileColumns = [{ key: "p10", label: "P10 €" }, { key: "p50", label: "Median €" }, { key: "p90", label: "P90 €" }] as const satisfies readonly { key: BandKey; label: string }[];
type PercentileColumn = typeof percentileColumns[number]["key"];

const McTable = memo(function McTable({ result, dates, names }: { result: McResult; dates: string[]; names: Record<number, { ticker: string; name: string }> }) {
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(1);
  const [hiddenColumns, setHiddenColumns] = useState<PercentileColumn[]>([]);
  const shown = percentileColumns.filter(column => !hiddenColumns.includes(column.key));
  const pages = Math.max(1, Math.ceil(dates.length / pageSize));
  const current = Math.min(page, pages);
  if (page !== current) setPage(current);
  const from = (current - 1) * pageSize, rows = dates.slice(from, current * pageSize);
  const groups = [...result.tickers.map(ticker => ({ id: ticker.instrumentId, label: names[ticker.instrumentId]?.ticker ?? String(ticker.instrumentId), title: names[ticker.instrumentId]?.name, bands: ticker.bands, tint: `forecast-s${instrumentSlot(ticker.instrumentId)}` })),
    { id: 0, label: "Total", title: "Total of the shown tickers", bands: result.total, tint: "" }];
  const lastOn = shown.length === 1;
  return <section aria-label="Monthly projection">
    <div className="table-toolbar"><PageSize value={pageSize} onChange={value => { setPageSize(value); setPage(1); }} />
      <details className="table-columns" data-testid="forecast-mc-columns"><summary>Columns</summary><div className="column-options">
        {percentileColumns.map(column => <div className="column-option" key={column.key}>
          <label><input type="checkbox" data-testid={`forecast-mc-column-${column.key}`} checked={!hiddenColumns.includes(column.key)} disabled={lastOn && !hiddenColumns.includes(column.key)}
            onChange={event => setHiddenColumns(currentColumns => event.target.checked ? currentColumns.filter(key => key !== column.key) : [...currentColumns, column.key])} />{column.label}</label>
        </div>)}
        <button type="button" data-testid="forecast-mc-columns-reset" onClick={() => setHiddenColumns([])}>Reset columns</button>
      </div></details></div>
    <div className="forecast-table-scroll" tabIndex={0} role="region" aria-label="Monthly projection table">
      <table className="forecast-table" data-testid="forecast-mc-table">
        <thead>
          <tr><th scope="col" rowSpan={2} className="sticky-date">Date</th>
            {groups.map(group => <th scope="colgroup" colSpan={shown.length} key={group.id} title={group.title} className={`group-start ${group.tint}`}>{group.label}</th>)}</tr>
          <tr>{groups.flatMap(group => shown.map((column, index) => <th scope="col" key={`${group.id}${column.key}`} className={`${index === 0 ? "group-start " : ""}${group.tint}`}>{column.label}</th>))}</tr>
        </thead>
        <tbody>{rows.map((date, offset) => {
          const k = from + offset;
          return <tr key={k} data-testid="forecast-mc-row">
            <th scope="row" className="sticky-date">{dateLabel(date)}</th>
            {groups.flatMap(group => shown.map((column, index) => <td key={`${group.id}${column.key}`} className={`${index === 0 ? "group-start " : ""}${group.tint}`}>{group.id === 0 && column.key === "p50" ? <strong>{eur(group.bands[column.key][k])}</strong> : eur(group.bands[column.key][k])}</td>))}
          </tr>;
        })}</tbody>
      </table>
    </div>
    <div className="pagination">
      <button disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</button>
      <span>Page {current} of {pages}</span>
      <button disabled={current >= pages} onClick={() => setPage(current + 1)}>Next</button>
    </div>
  </section>;
});

// ---- The result section ----

type SectionProps = {
  basis: ForecastBasis;
  /** The monthly savings by instrument id (decimal strings), as the live projection uses them. */
  savings: Record<number, string>;
  horizonYears: number;
  params: Record<number, McParams>;
  hidden: readonly number[];
  onToggle: (id: number) => void;
};

/** The simulated outcome: Show select, target input, fan, tiles and table. Re-simulates (in a worker) whenever its inputs change. */
export function McSection({ basis, savings, horizonYears, params, hidden, onToggle }: SectionProps) {
  const raw = mcInput({ items: basis.items, hidden, savings, params, invested: basis.invested, horizonYears });
  const key = JSON.stringify(raw);
  const input = useMemo(() => raw, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const sim = useSimulation(input, key);
  const [selection, setSelection] = useState<Selection>("total");
  const [targetText, setTargetText] = useState("");
  const target = useMemo(() => parseTarget(targetText), [targetText]);
  const names = useMemo(() => Object.fromEntries(basis.items.map(item => [item.instrumentId, { ticker: item.ticker, name: item.name }])), [basis.items]);
  const result = sim.result;
  const dates = useMemo(() => result ? Array.from({ length: result.months + 1 }, (_, k) => addMonths(basis.asOf, k)) : [], [result, basis.asOf]);
  const shownId = typeof selection === "number" && result?.tickers.some(ticker => ticker.instrumentId === selection) ? selection : "total";
  const paid = useMemo(() => {
    if (!result) return new Float64Array(0);
    if (shownId === "total") return result.paidIn;
    const item = basis.items.find(candidate => candidate.instrumentId === shownId), ticker = input?.tickers.find(candidate => candidate.instrumentId === shownId);
    const out = new Float64Array(result.months + 1);
    for (let k = 0; k <= result.months; k++) out[k] = Number(item?.invested ?? 0) + (ticker?.saving ?? 0) * k;
    return out;
  }, [result, shownId, basis.items, input]);
  // The legend lists every ticker in the projection, shown or hidden.
  const allTickers = useMemo(() => mcInput({ items: basis.items, hidden: [], savings, params, invested: basis.invested, horizonYears })?.tickers.map(ticker => ({ id: ticker.instrumentId, name: names[ticker.instrumentId]?.name ?? String(ticker.instrumentId) })) ?? [], // eslint-disable-line react-hooks/exhaustive-deps
    [basis, JSON.stringify(savings), horizonYears, names]);
  const running = sim.status === "running";
  const progressVisible = useProgressVisible(sim.computing, sim.status);
  const selectable = result?.tickers.map(ticker => ({ id: ticker.instrumentId, name: names[ticker.instrumentId]?.name ?? String(ticker.instrumentId) })) ?? [];

  if (!input) return <div className="forecast-mc" data-testid="forecast-mc">
    <p role="status" data-testid="forecast-mc-empty">{allTickers.length ? "No tickers selected. Use the legend to show a ticker." : "Nothing to project yet. Enter a monthly saving for a ticker above."}</p>
    {allTickers.length > 0 && <TickerLegend allTickers={allTickers} hidden={hidden} onToggle={onToggle} />}
  </div>;
  // aria-busy covers only the previous results being replaced (data-testid forecast-mc-results): the status line and the progress bar stay outside it, so their start announcement is not suppressed.
  return <div className="forecast-mc" data-testid="forecast-mc">
    <div className="forecast-mc-toolbar">
      <label className="forecast-mc-show"><span>Show</span>
        <select data-testid="forecast-mc-show" value={String(shownId)} onChange={event => setSelection(event.target.value === "total" ? "total" : Number(event.target.value))}>
          <option value="total">Total</option>
          {selectable.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
      <label className="forecast-mc-target"><span>Target amount (€)</span>
        <input inputMode="decimal" autoComplete="off" placeholder="e.g. 500000" data-testid="forecast-mc-target" value={targetText} aria-invalid={!!target.error} aria-describedby={target.error ? "forecast-mc-target-error" : "forecast-mc-target-result"} onChange={event => setTargetText(event.target.value)} /></label>
      <p className="muted forecast-mc-state" role="status" data-testid="forecast-mc-status" data-state={running ? "running" : sim.status}>
        {running ? "Simulating…" : sim.status === "error" ? "" : `${mcPaths.toLocaleString("de-DE")} simulated paths`}
      </p>
    </div>
    {target.error && <small className="field-error" id="forecast-mc-target-error" role="alert">{target.error}</small>}
    {sim.status === "error" && <p className="field-error" role="alert" data-testid="forecast-mc-error">The simulation failed: {sim.error} <button type="button" data-testid="forecast-mc-retry" onClick={sim.retry}>Retry</button></p>}
    {progressVisible && <Progress fraction={sim.progress} />}
    {result && <div className="forecast-mc-results" data-testid="forecast-mc-results" aria-busy={running}>
      {target.value !== null && <p id="forecast-mc-target-result" data-testid="forecast-mc-target-result">Chance to reach {eur(target.value)} by {dateLabel(dates[dates.length - 1])}: <strong>{formatChance(chanceAtLeast(result.finalTotals, target.value))}</strong></p>}
      <MemoFan result={result} dates={dates} selection={shownId} paid={paid} start={basis.asOf} allTickers={allTickers} hidden={hidden} onToggle={onToggle} />
      <Tiles result={result} dates={dates} target={target.value} />
      <McTable result={result} dates={dates} names={names} />
    </div>}
  </div>;
}
