"use client";
import Link from "next/link";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api, APIError } from "../lib/api";
import { chartTickLabel, type ChartRange } from "../lib/chart-range";
import { instrumentColor, instrumentSlot } from "../lib/colors";
import {
  defaultRates, forecastChartData, formatForecastUnits, horizonEnd, horizonMax, horizonMin, parseHorizon, parseRate, parseSaving, project, scenarioLabels, scenarios, settingsBody, settingsHorizon, visibleProjection,
  type ForecastBasis, type ForecastSettings, type Projection, type Scenario,
} from "../lib/forecast";
import { axisEuro, dateLabel } from "../lib/performance";
import { euro } from "../lib/transactions";
import { ChartShell } from "./chart-shell";
import { usePortfolioUpdates } from "./portfolio-updates";
import { PageSize } from "./table-controls";

const periodKey = "holdings:forecast-period";
/** Settings are shown with a decimal comma. */
const show = (value: string) => value.replace(".", ",");
type Drafts = { scenario: Scenario; rates: Record<Scenario, string>; savings: Record<number, string>; horizon: string };
const fromSettings = (settings: ForecastSettings): Drafts => ({
  scenario: settings.scenario,
  rates: Object.fromEntries(scenarios.map(s => [s, show(settings.rates[s] ?? defaultRates[s])])) as Record<Scenario, string>,
  savings: Object.fromEntries(settings.savings.map(s => [s.instrumentId, show(s.amount)])),
  horizon: String(settingsHorizon(settings)),
});
const dayTime = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** `view` is the projection with hidden tickers removed: its items are the plotted series and its rows carry the visible total. */
function ForecastTooltip({ view, k }: { view: Projection; k: number }) {
  const row = view.rows[k];
  if (!row) return null;
  const shown = view.items;
  return <div className="chart-tooltip" data-testid="forecast-tooltip">
    <strong>{dateLabel(row.date)}</strong>
    {shown.map(item => <p key={item.instrumentId}><i style={{ background: instrumentColor(item.instrumentId) }} />{item.name}: {euro(row.values[item.instrumentId])}</p>)}
    <p><strong>Total: {euro(row.total)}</strong></p>
  </div>;
}

function ForecastPlot({ view, data, domain, dragging }: { view: Projection; data: ReturnType<typeof forecastChartData>; domain: ChartRange; dragging: boolean }) {
  return <AreaChart data={data} margin={{ top: 30, right: 30, bottom: 10, left: 0 }}>
    <CartesianGrid strokeDasharray="3 3" vertical={false} />
    <XAxis minTickGap={32} tickMargin={10} tick={{ fontSize: 12 }} dataKey="date" type="number" scale="time" domain={domain} allowDataOverflow
      tickFormatter={value => chartTickLabel(value, domain)} />
    <YAxis width="auto" tickFormatter={axisEuro} />
    <Tooltip active={dragging ? false : undefined} content={({ active, payload, label }) => active && payload?.length && Number(label) >= domain[0] && Number(label) <= domain[1] ? <ForecastTooltip view={view} k={Number(payload[0].payload.k)} /> : null} />
    {view.items.map(item => <Area key={item.instrumentId} dataKey={`i${item.instrumentId}`} name={item.name} stackId="forecast" type="linear"
      stroke={instrumentColor(item.instrumentId)} fill={instrumentColor(item.instrumentId)} fillOpacity={0.65} isAnimationActive={false} />)}
  </AreaChart>;
}

const noTickers = <div className="chart-empty" role="status" data-testid="forecast-no-tickers">No tickers selected. Use the legend to show a ticker.</div>;

/** The legend owns nothing: `hidden` lives in Forecast and also drives the tiles and the table. */
function ForecastChart({ projection, view, start, onToggle }: { projection: Projection; view: Projection; start: string; onToggle: (id: number) => void }) {
  const data = useMemo(() => forecastChartData(projection), [projection]);
  const bounds: ChartRange = [dayTime(start), dayTime(projection.rows[projection.rows.length - 1].date)];
  const shownIds = new Set(view.items.map(item => item.instrumentId));
  return <div data-testid="forecast-chart"><ChartShell title="Projected portfolio value" bounds={bounds} plotLabel="Forecast chart" helpId="forecast-chart-help" defaultPeriod="max" storageKey={periodKey} footer={<>
    <p className="chart-interaction-hint">Toggle tickers to update the chart, tiles and table.</p>
    <div className="chart-legend" role="group" aria-label="Chart tickers">{projection.items.map(item => <button key={item.instrumentId} type="button" aria-pressed={shownIds.has(item.instrumentId)} onClick={() => onToggle(item.instrumentId)}><i style={{ background: instrumentColor(item.instrumentId) }} /><span>{item.name}</span></button>)}</div>
  </>}>
    {({ range, dragging }) => view.items.length
      ? <ResponsiveContainer width="100%" height={340}><ForecastPlot view={view} data={data} domain={range} dragging={dragging} /></ResponsiveContainer>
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
      setDrafts(current => current && { ...current, savings: Object.fromEntries(Object.entries(current.savings).filter(([key]) => present.has(Number(key)))) });
      setSaved(current => current && { ...current, savings: current.savings.filter(item => present.has(item.instrumentId)) });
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
  const invalid = Object.values(savingErrors).some(Boolean) || Object.values(rateErrors).some(Boolean) || !!horizonError;
  // No body for an invalid length: nothing is built or sent until the field is valid.
  const body = useMemo(() => drafts && horizonYears !== null ? settingsBody(drafts.scenario, drafts.rates, effectiveSavings, instrumentIds, horizonYears) : null, [drafts, effectiveSavings, instrumentIds, horizonYears]);
  const savedBody = useMemo(() => saved ? settingsBody(saved.scenario, saved.rates, Object.fromEntries(saved.savings.map(s => [s.instrumentId, s.amount])), instrumentIds, settingsHorizon(saved)) : null, [saved, instrumentIds]);
  // An invalid length is never sent, so it counts as a change by itself (the saved value is always valid).
  const dirty = !!drafts && !!savedBody && (!body || JSON.stringify(body) !== JSON.stringify(savedBody));

  const rate = drafts ? parseRate(drafts.rates[drafts.scenario]).value : null;
  const savingsKey = useMemo(() => JSON.stringify(body?.savings ?? []), [body]);
  const liveProjection = useMemo(() => {
    if (!basis || rate === null || horizonYears === null) return null;
    const savings = Object.fromEntries((JSON.parse(savingsKey) as { instrumentId: number; amount: string }[]).map(s => [s.instrumentId, s.amount]));
    return project({ start: basis.asOf, items: basis.items, rate, savings, invested: basis.invested, dividendsReceived: basis.dividendsReceived, horizonYears });
  }, [basis, rate, savingsKey, horizonYears]);
  const projection = liveProjection;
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
    setSaving(true);
    setSaveState({ status: "saving", message: "" });
    try {
      const next = await api<ForecastSettings>(`/api/portfolios/${id}/forecast-settings`, { method: "PUT", body: JSON.stringify(body) });
      // Drafts stay as typed: edits made while the request was in flight must survive. Dirtiness compares normalised values.
      setSaved(next);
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
          <fieldset className="forecast-scenarios" data-testid="forecast-scenarios">
            <legend>Scenario · growth p.a.</legend>
            {scenarios.map(s => <div key={s} className="forecast-scenario">
              <label className="forecast-radio"><input type="radio" name={`forecast-scenario-${id}`} value={s} data-testid={`forecast-scenario-${s}`} checked={drafts.scenario === s} onChange={() => edit(d => ({ ...d, scenario: s }))} />{scenarioLabels[s]}</label>
              <label className="forecast-rate"><span className="sr-only">{scenarioLabels[s]} growth rate in percent per year</span>
                <input inputMode="decimal" autoComplete="off" data-testid={`forecast-rate-${s}`} value={drafts.rates[s]} aria-invalid={!!rateErrors[s]} aria-describedby={rateErrors[s] ? `forecast-rate-error-${s}` : undefined} onChange={event => edit(d => ({ ...d, rates: { ...d.rates, [s]: event.target.value } }))} /> %</label>
              {rateErrors[s] && <small className="field-error" id={`forecast-rate-error-${s}`} role="alert">{rateErrors[s]}</small>}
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
        <div className="forecast-save">
          <button type="button" className="primary" data-testid="forecast-save" disabled={!dirty || invalid || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
          <span className="forecast-save-state" role="status" data-testid="forecast-save-state" data-state={saveState.status === "idle" && dirty ? "unsaved" : saveState.status}>
            {saveState.status === "error" ? <span className="field-error">{saveState.message}</span> : saveState.status === "saved" && !dirty ? "Saved." : dirty ? (invalid ? "Fix the highlighted fields to save." : "Unsaved changes") : ""}
          </span>
        </div>
        {projection?.excluded.map(item => <p key={item.instrumentId} className="hint forecast-notice" role="status" data-testid="forecast-excluded">No price for {item.ticker}: excluded</p>)}
        {!projection ? <>
          {rate === null && <p className="field-error" role="alert">Enter a valid rate for {scenarioLabels[drafts.scenario]} to see the projection.</p>}
          {horizonYears === null && <p className="field-error" role="alert" data-testid="forecast-horizon-message">Enter a valid forecast length ({horizonMin} to {horizonMax} years) to see the projection.</p>}
        </>
          : !projection.items.length ? <p role="status" data-testid="forecast-empty">Nothing to project yet. Enter a monthly saving for a ticker above.</p>
          : <>
            <MemoChart projection={projection} view={view ?? projection} start={basis.asOf} onToggle={toggleTicker} />
            {view && view.items.length ? <>
              <Tiles projection={view} />
              <ForecastTable projection={view} columns={columns} />
            </> : <p className="hint" data-testid="forecast-no-tickers-table">No tickers selected. Use the legend to show a ticker.</p>}
          </>}
      </>}
  </section>;
}
