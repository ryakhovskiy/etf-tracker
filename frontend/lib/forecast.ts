// Pure forecast model: types, input parsing and the month-by-month projection.
// Money is decimal.js only. No TS-only runtime syntax (no enums/namespaces) so Node's strip-types can run it.
import Decimal from "decimal.js";

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export const scenarios = ["OPTIMISTIC", "REALISTIC", "NORMAL", "PESSIMISTIC"] as const;
export type Scenario = typeof scenarios[number];
export const scenarioLabels: Record<Scenario, string> = { OPTIMISTIC: "Optimistic", REALISTIC: "Realistic", NORMAL: "Normal", PESSIMISTIC: "Pessimistic" };
export const defaultRates: Record<Scenario, string> = { OPTIMISTIC: "7.00", REALISTIC: "5.00", NORMAL: "2.00", PESSIMISTIC: "-3.00" };
export const defaultScenario: Scenario = "REALISTIC";
/** Year tiles at these absolute years; beyond 2070 every 5th year follows, and the end year always gets one. */
export const tileYears = [2031, 2041, 2046, 2051, 2056, 2061, 2065, 2070];
export const tileYearStep = 5;
/** The forecast length in whole years. The default 44 from a December start ends in December 2070, the former fixed end. */
export const defaultHorizonYears = 44;
export const horizonMin = 5;
export const horizonMax = 60;
export const savingMin = 1;
export const savingMax = 5000;
export const rateMin = -50;
export const rateMax = 50;

export type ForecastItem = {
  instrumentId: number; ticker: string; name: string; units: string;
  priceEur: string | null; priceSource: "QUOTE" | "PURCHASE" | "DEFAULT" | null; quoteDate: string | null;
  annualDividendPerUnitEur: string | null;
  /** This item's share of the basis `invested` and `dividendsReceived` (EUR, 2 decimals). Treated as "0.00" when absent. */
  invested: string; dividendsReceived: string;
};
export type ForecastBasis = { asOf: string; invested: string; dividendsReceived: string; dividendsIncomplete: boolean; items: ForecastItem[] };
export const forecastModels = ["SIMPLE", "ADVANCED", "MONTE_CARLO"] as const;
export type ForecastModel = typeof forecastModels[number];
export const forecastModelLabels: Record<ForecastModel, string> = { SIMPLE: "Simple", ADVANCED: "Advanced", MONTE_CARLO: "Monte Carlo" };
export const defaultForecastModel: ForecastModel = "SIMPLE";
export type CycleKind = "BEAR" | "BULL";
export const cycleKindLabels: Record<CycleKind, string> = { BEAR: "Bear market", BULL: "Bull market" };
/** A market event in absolute calendar months. `start` is `YYYY-MM`; `percent` is a 2-decimal string: the total decline of a bear market, the growth p.a. of a bull market. */
export type Cycle = { kind: CycleKind; start: string; durationMonths: number; percent: string };
export const cycleDurationMin = 1;
export const cycleDurationMax = 240;
export const cycleYearMin = 2000;
export const cycleYearMax = 2200;
export const cycleMax = 40;
export const bearPercentMax = 99.99;
export const bullPercentMax = 100;

/** The settings as the server returns them. `cycles` is null while the user never saved a list (the defaults then follow today's date). */
export type ForecastSettings = { scenario: Scenario; rates: Record<Scenario, string>; savings: { instrumentId: number; amount: string }[]; horizonYears: number; model: ForecastModel; cycles: Cycle[] | null; monteCarlo?: McOverride[] };
/** The PUT body. `cycles`: absent keeps the stored list, null resets to the defaults, an array replaces it. `monteCarlo`: absent keeps the stored overrides, an array replaces them. */
export type ForecastSettingsBody = Omit<ForecastSettings, "cycles" | "monteCarlo"> & { cycles?: Cycle[] | null; monteCarlo?: McOverride[] };

/** A per-ticker override of the Monte Carlo estimate, percent p.a. as 2-decimal strings; null follows the estimate. */
export type McOverride = { instrumentId: number; expectedReturn: string | null; volatility: string | null };
export const mcReturnMinPercent = -20;
export const mcReturnMaxPercent = 30;
export const mcVolatilityMinPercent = 1;
export const mcVolatilityMaxPercent = 100;
export const mcOverrideMax = 100;
/** Estimates the backend could not make fall back to these (percent p.a.), the same numbers as its estimator. */
export const mcFallbackReturn = "7.00";
export const mcFallbackVolatility = "18.00";
export type McWarning = "TOO_LITTLE_HISTORY" | "NO_HISTORY" | "FX_UNAVAILABLE" | "YAHOO_FAILED";
export type McEstimate = {
  instrumentId: number; expectedReturn: string; volatility: string; rawReturn: string | null;
  months: number; from: string | null; to: string | null; source: "HISTORY" | "FALLBACK"; warning: McWarning | null;
};
export type McEstimates = { asOf: string; items: McEstimate[] };

export type Parsed = { value: string | null; error: string | null };

const normalize = (raw: string) => raw.trim().replace(",", ".");

/** A monthly saving: empty or zero means none (value null); otherwise 1.00 to 5000.00 with up to 2 decimals. */
export function parseSaving(raw: string): Parsed {
  const text = normalize(raw);
  if (text === "") return { value: null, error: null };
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return { value: null, error: "Enter an amount with up to 2 decimals." };
  const d = new Decimal(text);
  if (d.isZero()) return { value: null, error: null };
  if (d.lt(savingMin) || d.gt(savingMax)) return { value: null, error: "Enter 0 or an amount from 1,00 to 5.000,00." };
  return { value: d.toFixed(2), error: null };
}

/** A growth rate in percent p.a.: -50 to 50 with up to 2 decimals. */
export function parseRate(raw: string): Parsed {
  const text = normalize(raw);
  if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(text)) return { value: null, error: "Enter a rate with up to 2 decimals." };
  const d = new Decimal(text);
  if (d.lt(rateMin) || d.gt(rateMax)) return { value: null, error: "Enter a rate from -50 to 50." };
  return { value: d.toFixed(2), error: null };
}

/** An expected return in percent p.a.: -20 to 30 with up to 2 decimals. Empty is an error (use Reset to follow the estimate). */
export function parseMcReturn(raw: string): Parsed {
  const text = normalize(raw).replace(/^[−–]/, "-");
  const error = "Enter a return from -20 to 30 (up to 2 decimals).";
  if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(text)) return { value: null, error };
  const d = new Decimal(text);
  if (d.lt(mcReturnMinPercent) || d.gt(mcReturnMaxPercent)) return { value: null, error };
  return { value: d.toFixed(2), error: null };
}

/** A volatility in percent p.a.: 1 to 100 with up to 2 decimals. */
export function parseMcVolatility(raw: string): Parsed {
  const text = normalize(raw);
  const error = "Enter a volatility from 1 to 100 (up to 2 decimals).";
  if (!/^\+?\d+(?:\.\d{1,2})?$/.test(text)) return { value: null, error };
  const d = new Decimal(text);
  if (d.lt(mcVolatilityMinPercent) || d.gt(mcVolatilityMaxPercent)) return { value: null, error };
  return { value: d.toFixed(2), error: null };
}

/** The text of an override as the user edits it: a number with decimal comma, or null while it follows the estimate. */
export type McOverrideDraft = { expectedReturn: string | null; volatility: string | null };
export type McDraftErrors = { expectedReturn: string | null; volatility: string | null };
export type McDraftsResult = {
  /** Valid overrides for every instrument with at least one value, ascending by id. An invalid field counts as following the estimate here; `valid` says whether to save. */
  overrides: McOverride[];
  errors: Record<number, McDraftErrors>;
  /** A list-level problem (too many overrides; only reachable when the portfolio item limit is raised above the server's 100). */
  countError: string | null;
  valid: boolean;
};
export function parseMcDrafts(drafts: Record<number, McOverrideDraft>, instrumentIds: readonly number[]): McDraftsResult {
  const overrides: McOverride[] = [], errors: Record<number, McDraftErrors> = {};
  let valid = true;
  for (const id of [...instrumentIds].sort((a, b) => a - b)) {
    const draft = drafts[id];
    if (!draft) continue;
    const ret = draft.expectedReturn === null ? null : parseMcReturn(draft.expectedReturn);
    const vol = draft.volatility === null ? null : parseMcVolatility(draft.volatility);
    errors[id] = { expectedReturn: ret?.error ?? null, volatility: vol?.error ?? null };
    if (errors[id].expectedReturn || errors[id].volatility) valid = false;
    if (ret?.value || vol?.value) overrides.push({ instrumentId: id, expectedReturn: ret?.value ?? null, volatility: vol?.value ?? null });
  }
  const countError = overrides.length > mcOverrideMax ? `At most ${mcOverrideMax} tickers can have edited values.` : null;
  return { overrides, errors, countError, valid: valid && !countError };
}

export const sameOverrides = (a: readonly McOverride[], b: readonly McOverride[]) => JSON.stringify(normalizeOverrides(a)) === JSON.stringify(normalizeOverrides(b));
const normalizeOverrides = (list: readonly McOverride[]) => list.filter(item => item.expectedReturn !== null || item.volatility !== null).map(({ instrumentId, expectedReturn, volatility }) => ({ instrumentId, expectedReturn, volatility })).sort((a, b) => a.instrumentId - b.instrumentId);
/** What to put in the PUT body for the overrides: undefined (leave the key out) while they equal the server's, otherwise the whole list. */
export const monteCarloPatch = (draft: readonly McOverride[], saved: readonly McOverride[]): McOverride[] | undefined => sameOverrides(draft, saved) ? undefined : normalizeOverrides(draft);
/** The saved overrides of a settings response, or [] (none, or an older server). Malformed entries are skipped. */
export function settingsMonteCarlo(settings: { monteCarlo?: unknown }): McOverride[] {
  if (!Array.isArray(settings.monteCarlo)) return [];
  const out: McOverride[] = [];
  for (const item of settings.monteCarlo as Partial<McOverride>[]) {
    if (typeof item?.instrumentId !== "number") continue;
    const expectedReturn = typeof item.expectedReturn === "string" ? item.expectedReturn : null, volatility = typeof item.volatility === "string" ? item.volatility : null;
    if (expectedReturn !== null || volatility !== null) out.push({ instrumentId: item.instrumentId, expectedReturn, volatility });
  }
  return normalizeOverrides(out);
}
/** The drafts (text) of saved overrides. */
export const draftsFromOverrides = (overrides: readonly McOverride[]): Record<number, McOverrideDraft> =>
  Object.fromEntries(overrides.map(item => [item.instrumentId, { expectedReturn: item.expectedReturn === null ? null : item.expectedReturn.replace(".", ","), volatility: item.volatility === null ? null : item.volatility.replace(".", ",") }]));

/** The forecast length in years: trimmed digits only (1 or 2 of them, so `05` reads as 5), then 5 to 60. No sign, decimals, exponent or separators. */
export function parseHorizon(raw: string): { value: number | null; error: string | null } {
  const text = raw.trim();
  const error = `Enter a whole number of years from ${horizonMin} to ${horizonMax}.`;
  if (!/^\d{1,2}$/.test(text)) return { value: null, error };
  const years = Number(text);
  return years < horizonMin || years > horizonMax ? { value: null, error } : { value: years, error: null };
}

/** The saved length of a settings response; an absent or out-of-range field (older server, old fixtures) counts as the default. */
export function settingsHorizon(settings: { horizonYears?: unknown }): number {
  const years = settings.horizonYears;
  return typeof years === "number" && Number.isInteger(years) && years >= horizonMin && years <= horizonMax ? years : defaultHorizonYears;
}

/** The last day of the projection: today plus whole years, with addMonths' day clamping. */
export const horizonEnd = (start: string, years: number) => addMonths(start, 12 * years);

const pad = (n: number) => String(n).padStart(2, "0");

/** start + k calendar months, same day of month clamped to the month's end, always computed from start. */
export function addMonths(start: string, k: number): string {
  const [y, m, d] = start.split("-").map(Number);
  const total = (m - 1) + k;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return `${year}-${pad(month + 1)}-${pad(Math.min(d, last))}`;
}

/** The largest k with addMonths(start, k) <= end. */
export function monthCount(start: string, end: string): number {
  if (start > end) return 0;
  const [sy, sm] = start.split("-").map(Number), [ey, em] = end.split("-").map(Number);
  let k = (ey - sy) * 12 + (em - sm);
  while (k > 0 && addMonths(start, k) > end) k--;
  return k;
}

export type ProjectionItem = { instrumentId: number; ticker: string; name: string };
export type ProjectionRow = {
  k: number; date: string;
  prices: Record<number, string>; units: Record<number, string>; values: Record<number, string>;
  total: string; invested: string; dividends: string;
};
/** What one projected item contributes to the portfolio-wide invested and dividends figures, so hiding it can take that part out again. */
export type ProjectionBase = {
  invested: string; dividendsReceived: string; saving: string;
  /** Dividends this item adds in month k, exactly as the projection loop computed them (index 0 is today: "0"). */
  monthlyDividends: string[];
};
export type Tile = { year: number; date: string; invested: string; volume: string; dividends: string; withDividends: string };
export type Projection = {
  rows: ProjectionRow[];
  /** Items that get a chart series and table columns, in basis order. */
  items: ProjectionItem[];
  /** Held items without a price, left out of the projection. */
  excluded: ProjectionItem[];
  tiles: Tile[];
  /** Per projected item, keyed by instrument id. */
  bases: Record<number, ProjectionBase>;
  /** First calendar date of the projection (the basis date); tiles are built from it. */
  start: string;
};

export type ProjectionInput = {
  start: string;
  items: ForecastItem[];
  /** Scenario growth in percent p.a. */
  rate: string;
  /** Monthly saving per instrument id as a decimal string; missing or empty means none. */
  savings: Record<number, string | null | undefined>;
  invested: string;
  dividendsReceived: string;
  /** Forecast length in years (default 44): the rows run k = 0..12 × years. */
  horizonYears?: number;
  /** An explicit last day instead of the horizon (tests); the horizon is ignored when it is given. */
  end?: string;
  /** Market events (Advanced model). Absent or empty, or none inside the forecast window: exactly the scenario rate every month. */
  cycles?: readonly Cycle[];
};

const amount = (raw: string | null | undefined) => {
  if (raw == null || raw === "") return new Decimal(0);
  try { const d = new Decimal(raw); return d.isFinite() ? d : new Decimal(0); } catch { return new Decimal(0); }
};

const positive = (raw: string | null | undefined) => {
  if (raw == null || raw === "") return null;
  try { const d = new Decimal(raw); return d.gt(0) ? d : null; } catch { return null; }
};

export function project(input: ProjectionInput): Projection {
  const r = new Decimal(input.rate).div(1200);
  const growth = r.add(1);
  const K = input.end ? monthCount(input.start, input.end) : 12 * (input.horizonYears ?? defaultHorizonYears);
  const factors = stepFactors(input.start, K, growth, input.cycles);
  const included: (ProjectionItem & { price0: Decimal; units0: Decimal; saving: Decimal; yieldYear: Decimal; base: ProjectionBase })[] = [];
  const excluded: ProjectionItem[] = [];
  for (const item of input.items) {
    const meta = { instrumentId: item.instrumentId, ticker: item.ticker, name: item.name };
    const units0 = positive(item.units) ?? new Decimal(0);
    const price0 = positive(item.priceEur);
    if (!price0) { if (units0.gt(0)) excluded.push(meta); continue; }
    const saving = positive(input.savings[item.instrumentId]) ?? new Decimal(0);
    if (units0.isZero() && saving.isZero()) continue;
    let dividend = new Decimal(0);
    try { if (item.annualDividendPerUnitEur) dividend = new Decimal(item.annualDividendPerUnitEur); } catch { /* null counts as 0 */ }
    const base = { invested: amount(item.invested).toFixed(), dividendsReceived: amount(item.dividendsReceived).toFixed(), saving: saving.toFixed(), monthlyDividends: [] as string[] };
    included.push({ ...meta, price0, units0, saving, yieldYear: dividend.div(price0), base });
  }
  const monthlySaving = included.reduce((sum, item) => sum.add(item.saving), new Decimal(0));
  let prices = included.map(item => item.price0);
  let held = included.map(item => item.units0);
  let dividends = new Decimal(input.dividendsReceived);
  const invested0 = new Decimal(input.invested);
  const rows: ProjectionRow[] = [];
  for (let k = 0; k <= K; k++) {
    if (k === 0) included.forEach(item => item.base.monthlyDividends.push("0"));
    else {
      const factor = factors[k];
      const nextPrices = prices.map(price => price.mul(factor));
      included.forEach((item, i) => {
        const part = held[i].mul(nextPrices[i]).mul(item.yieldYear).div(12);
        dividends = dividends.add(part);
        item.base.monthlyDividends.push(part.toFixed());
      });
      prices = nextPrices;
      held = held.map((units, i) => units.add(included[i].saving.div(prices[i])));
    }
    const row: ProjectionRow = { k, date: addMonths(input.start, k), prices: {}, units: {}, values: {}, total: "0", invested: "0", dividends: "0" };
    let total = new Decimal(0);
    included.forEach((item, i) => {
      const value = held[i].mul(prices[i]);
      total = total.add(value);
      row.prices[item.instrumentId] = prices[i].toFixed();
      row.units[item.instrumentId] = held[i].toFixed();
      row.values[item.instrumentId] = value.toFixed();
    });
    row.total = total.toFixed();
    row.invested = invested0.add(monthlySaving.mul(k)).toFixed();
    row.dividends = dividends.toFixed();
    rows.push(row);
  }
  return {
    rows, items: included.map(({ instrumentId, ticker, name }) => ({ instrumentId, ticker, name })), excluded, tiles: yearTiles(rows, input.start),
    bases: Object.fromEntries(included.map(item => [item.instrumentId, item.base])), start: input.start,
  };
}

/** The price factor of each growth step k = 1..K (index 0 unused). Step k belongs to the calendar month of row k-1: no event, the scenario's factor; in a bear market (decline d% over n months) (1 - d/100)^(1/n); in a bull market (g% p.a., effective) (1 + g/100)^(1/12). */
function stepFactors(start: string, K: number, growth: Decimal, cycles: readonly Cycle[] | undefined): Decimal[] {
  const factors: Decimal[] = new Array(K + 1).fill(growth);
  if (!cycles?.length) return factors;
  const regimes = cycleRegimes(start, K, cycles);
  const cache = new Map<number, Decimal>();
  for (let k = 1; k <= K; k++) {
    const regime = regimes[k];
    if (!regime) continue;
    let factor = cache.get(regime.index);
    if (!factor) {
      const cycle = cycles[regime.index];
      const percent = new Decimal(cycle.percent).div(100);
      factor = cycle.kind === "BEAR" ? new Decimal(1).sub(percent).pow(new Decimal(1).div(cycle.durationMonths)) : percent.add(1).pow(new Decimal(1).div(12));
      cache.set(regime.index, factor);
    }
    factors[k] = factor;
  }
  return factors;
}

/** The years that get a tile: the fixed list, then every 5th year after its last, within (startYear, endYear], and always endYear. */
export function tileYearsFor(startYear: number, endYear: number): number[] {
  const years = [...tileYears];
  for (let year = tileYears[tileYears.length - 1] + tileYearStep; year <= endYear; year += tileYearStep) years.push(year);
  years.push(endYear);
  return [...new Set(years)].filter(year => year > startYear && year <= endYear).sort((a, b) => a - b);
}

/** One tile per tile year: the figures of that year's last row (the end year's tile is the last row). */
function yearTiles(rows: ProjectionRow[], start: string): Tile[] {
  const startYear = Number(start.slice(0, 4)), endYear = Number(rows[rows.length - 1].date.slice(0, 4));
  const tiles: Tile[] = [];
  for (const year of tileYearsFor(startYear, endYear)) {
    const row = rows.filter(candidate => candidate.date.startsWith(`${year}-`)).at(-1);
    if (!row) continue;
    tiles.push({ year, date: row.date, invested: row.invested, volume: row.total, dividends: row.dividends, withDividends: new Decimal(row.total).add(row.dividends).toFixed() });
  }
  return tiles;
}

/**
 * The projection as seen with some items hidden: only the visible items, and every total recomputed from them.
 * Per row, volume (`total`) is the sum of the visible values. Invested and dividends start from the basis figures (today's, at k = 0)
 * minus each hidden item's own part of them, then add what the visible items add: their monthly savings times k, and their monthly
 * dividends, accumulated month by month in item order, i.e. the same operations in the same order as a projection of the visible items alone.
 * Nothing hidden returns the projection itself, so every number stays exactly what `project` computed. Exact decimals, no rounding.
 */
export function visibleProjection(projection: Projection, hidden: readonly number[]): Projection {
  const gone = new Set(hidden.filter(id => projection.items.some(item => item.instrumentId === id)));
  if (!gone.size) return projection;
  const items = projection.items.filter(item => !gone.has(item.instrumentId));
  // Row 0 is today: its invested and dividends are exactly the basis figures.
  let invested0 = new Decimal(projection.rows[0].invested), dividends0 = new Decimal(projection.rows[0].dividends);
  for (const id of gone) {
    invested0 = invested0.sub(projection.bases[id].invested);
    dividends0 = dividends0.sub(projection.bases[id].dividendsReceived);
  }
  let dividends = dividends0;
  const rows = projection.rows.map(row => {
    let total = new Decimal(0), invested = invested0;
    for (const item of items) {
      const id = item.instrumentId, base = projection.bases[id];
      total = total.add(row.values[id]);
      invested = invested.add(new Decimal(base.saving).mul(row.k));
      if (row.k > 0) dividends = dividends.add(base.monthlyDividends[row.k]);
    }
    return { ...row, total: total.toFixed(), invested: invested.toFixed(), dividends: dividends.toFixed() };
  });
  return { ...projection, items, rows, tiles: yearTiles(rows, projection.start) };
}

/** Chart points: numeric (UTC ms) for plotting only, like the dashboard's chartData. Tooltips read the exact decimal strings from the projection rows via `k`. */
export function forecastChartData(projection: Projection) {
  return projection.rows.map(row => {
    const point: Record<string, number> = { k: row.k, date: Date.parse(`${row.date}T00:00:00Z`) };
    for (const item of projection.items) point[`i${item.instrumentId}`] = new Decimal(row.values[item.instrumentId]).toNumber();
    return point;
  });
}

/** Builds the PUT body: empty and zero savings are omitted, savings of unknown instruments are dropped. `cycles` undefined leaves the key out (keep the stored list), null resets to the defaults, an array replaces the list (sorted by start). */
export function settingsBody(scenario: Scenario, rates: Record<Scenario, string>, savings: Record<number, string>, instrumentIds: number[], horizonYears: number = defaultHorizonYears, model: ForecastModel = defaultForecastModel, cycles?: readonly Cycle[] | null, monteCarlo?: readonly McOverride[]): ForecastSettingsBody {
  const out: ForecastSettings["savings"] = [];
  for (const id of instrumentIds) {
    const parsed = parseSaving(savings[id] ?? "");
    if (parsed.value) out.push({ instrumentId: id, amount: parsed.value });
  }
  const normalized = { ...rates };
  for (const s of scenarios) normalized[s] = parseRate(rates[s]).value ?? rates[s];
  const body: ForecastSettingsBody = { scenario, rates: normalized, savings: out, horizonYears, model };
  if (cycles !== undefined) body.cycles = cycles === null ? null : sortCycles(cycles);
  if (monteCarlo !== undefined) body.monteCarlo = normalizeOverrides(monteCarlo);
  return body;
}

/** Display only: units below 1000 show exactly 1 decimal (`2,0`), from 1000 on none (`1.000`), de-DE grouping. Rounds half-up from the exact value; the projection itself is never rounded. */
export function formatForecastUnits(value: string): string {
  const exact = new Decimal(value);
  const oneDecimal = exact.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const fixed = oneDecimal.lt(1000) ? oneDecimal.toFixed(1) : exact.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  const [whole, fraction] = fixed.split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + (fraction ? `,${fraction}` : "");
}

// ---- Market cycles (Advanced model) ----

const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const cycleMonthNames: readonly string[] = monthNames;

/** Months since year 0 of a `YYYY-MM` (or `YYYY-MM-DD`) string: the integer a calendar month is compared by. */
export const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const monthString = (index: number) => `${Math.floor(index / 12)}-${pad((index % 12) + 1)}`;
/** `Dec 2026` for a `YYYY-MM` string. */
export const cycleMonthLabel = (month: string) => `${monthNames[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
/** The last month an event covers (the start month for a duration of 1). */
export const cycleLastMonth = (cycle: Pick<Cycle, "start" | "durationMonths">) => monthString(monthIndex(cycle.start) + cycle.durationMonths - 1);
/** The month after the event ends, i.e. where a following event may start. */
export const cycleNextMonth = (cycle: Pick<Cycle, "start" | "durationMonths">) => monthString(monthIndex(cycle.start) + cycle.durationMonths);
export const cycleSpanLabel = (cycle: Pick<Cycle, "start" | "durationMonths">) => `${cycleMonthLabel(cycle.start)} – ${cycleMonthLabel(cycleLastMonth(cycle))}`;

export const sortCycles = (cycles: readonly Cycle[]): Cycle[] => cycles.map(cycle => ({ ...cycle })).sort((a, b) => monthIndex(a.start) - monthIndex(b.start));
export const sameCycles = (a: readonly Cycle[], b: readonly Cycle[]) => JSON.stringify(sortCycles(a)) === JSON.stringify(sortCycles(b));

/** The default schedule, following `start` (the forecast's first day): bear market in forecast years 1, 6, 11, 18, 22, 27, 32 and 37, each followed at once by its bull market. */
const defaultSchedule = [
  [1, 12, "30.00", 36, "21.72"], [6, 6, "22.00", 24, "21.78"], [11, 18, "45.00", 48, "25.81"], [18, 9, "25.00", 30, "21.02"],
  [22, 12, "35.00", 36, "24.77"], [27, 9, "27.00", 30, "22.34"], [32, 6, "22.00", 24, "21.78"], [37, 12, "32.00", 36, "22.91"],
] as const;
export function defaultCycles(start: string): Cycle[] {
  const base = monthIndex(start);
  const out: Cycle[] = [];
  for (const [year, bearMonths, decline, bullMonths, growth] of defaultSchedule) {
    const bearStart = base + 12 * (year - 1);
    out.push({ kind: "BEAR", start: monthString(bearStart), durationMonths: bearMonths, percent: decline });
    out.push({ kind: "BULL", start: monthString(bearStart + bearMonths), durationMonths: bullMonths, percent: growth });
  }
  return out;
}

/** The event a growth step falls in. Step k (row k-1 to row k) belongs to the calendar month of row k-1, so step 1 is the start month. */
export type CycleRegime = { index: number; kind: CycleKind; month: number; of: number };
/** Per row k = 0..K: the event the step into that row falls in, or null (row 0 never has one). `index` points into `cycles`; on overlap the first event wins. */
export function cycleRegimes(start: string, K: number, cycles: readonly Cycle[]): (CycleRegime | null)[] {
  const out: (CycleRegime | null)[] = new Array(K + 1).fill(null);
  const base = monthIndex(start);
  cycles.forEach((cycle, index) => {
    const offset = monthIndex(cycle.start) - base;
    for (let k = Math.max(1, offset + 1); k <= Math.min(K, offset + cycle.durationMonths); k++) {
      if (!out[k]) out[k] = { index, kind: cycle.kind, month: k - offset, of: cycle.durationMonths };
    }
  });
  return out;
}

/** The part of an event inside the forecast as a row range, for the chart shading. */
export type CycleSpan = { index: number; kind: CycleKind; fromK: number; toK: number };
export function cycleSpans(start: string, K: number, cycles: readonly Cycle[]): CycleSpan[] {
  const base = monthIndex(start);
  const spans: CycleSpan[] = [];
  cycles.forEach((cycle, index) => {
    const offset = monthIndex(cycle.start) - base;
    const first = Math.max(1, offset + 1), last = Math.min(K, offset + cycle.durationMonths);
    if (first <= last) spans.push({ index, kind: cycle.kind, fromK: first - 1, toK: last });
  });
  return spans;
}
/** Whether an event changes any growth step of a forecast of K months. */
export const cycleInWindow = (start: string, K: number, cycle: Cycle) => cycleSpans(start, K, [cycle]).length > 0;

// Parsing. Percent for a bear market is the total decline (`30`, `-30` and `−30` all mean a 30% decline); for a bull market, growth p.a.
export function parseCyclePercent(kind: CycleKind, raw: string): Parsed {
  const text = normalize(raw).replace(/^[−–]/, "-");
  const bear = kind === "BEAR";
  const error = bear ? "Enter the total decline, 0,01 to 99,99 (up to 2 decimals)." : "Enter the growth p.a., 0,01 to 100 (up to 2 decimals).";
  if (!(bear ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/).test(text)) return { value: null, error };
  const d = new Decimal(text).abs();
  if (d.lt("0.01") || d.gt(bear ? bearPercentMax : bullPercentMax)) return { value: null, error };
  return { value: d.toFixed(2), error: null };
}

export function parseCycleDuration(raw: string): { value: number | null; error: string | null } {
  const text = raw.trim();
  const error = `Enter whole months from ${cycleDurationMin} to ${cycleDurationMax}.`;
  if (!/^\d{1,3}$/.test(text)) return { value: null, error };
  const months = Number(text);
  return months < cycleDurationMin || months > cycleDurationMax ? { value: null, error } : { value: months, error: null };
}

export function parseCycleStart(yearRaw: string, monthRaw: string): Parsed {
  const year = yearRaw.trim(), month = monthRaw.trim();
  if (!/^\d{4}$/.test(year) || Number(year) < cycleYearMin || Number(year) > cycleYearMax) return { value: null, error: `Enter a year from ${cycleYearMin} to ${cycleYearMax}.` };
  if (!/^(?:0?[1-9]|1[0-2])$/.test(month)) return { value: null, error: "Choose a month." };
  return { value: `${year}-${pad(Number(month))}`, error: null };
}

/** The form state of one event: every field is the text the user sees, so half-typed values survive. `key` is a stable React key. */
export type CycleDraft = { key: number; kind: CycleKind; month: string; year: string; duration: string; percent: string };
/** The text of a valid percent as shown in the field: a bear market with a minus sign, decimal comma, two decimals. */
export const showCyclePercent = (kind: CycleKind, percent: string) => `${kind === "BEAR" ? "−" : ""}${percent.replace(".", ",")}`;
export const draftFromCycle = (cycle: Cycle, key: number): CycleDraft => ({
  key, kind: cycle.kind, month: String(Number(cycle.start.slice(5, 7))), year: cycle.start.slice(0, 4), duration: String(cycle.durationMonths), percent: showCyclePercent(cycle.kind, cycle.percent),
});

/** A new event: the month after the last event ends (or `start`'s month with none); a bear market is 12 months 30%, a bull market 36 months 20%. */
export function newCycleDraft(kind: CycleKind, key: number, existing: readonly (Cycle | null)[], start: string): CycleDraft {
  const ends = existing.filter((cycle): cycle is Cycle => cycle !== null).map(cycle => monthIndex(cycleNextMonth(cycle)));
  const from = ends.length ? monthString(Math.max(...ends)) : start.slice(0, 7);
  return draftFromCycle(kind === "BEAR" ? { kind, start: from, durationMonths: 12, percent: "30.00" } : { kind, start: from, durationMonths: 36, percent: "20.00" }, key);
}

export type CycleDraftErrors = { start: string | null; duration: string | null; percent: string | null; overlap: string | null };
export type CycleDraftsResult = {
  /** Per draft, the event when all of its fields are valid. */
  cycles: (Cycle | null)[];
  errors: CycleDraftErrors[];
  /** A list-level problem (too many events). */
  countError: string | null;
  valid: boolean;
};
/** `Bear market 2`: the event's number among events of its kind, in list order. */
export function cycleNames(kinds: readonly CycleKind[]): string[] {
  const seen: Record<CycleKind, number> = { BEAR: 0, BULL: 0 };
  return kinds.map(kind => `${cycleKindLabels[kind]} ${++seen[kind]}`);
}
export function parseCycleDrafts(drafts: readonly CycleDraft[]): CycleDraftsResult {
  const names = cycleNames(drafts.map(draft => draft.kind));
  const parsed = drafts.map(draft => ({ start: parseCycleStart(draft.year, draft.month), duration: parseCycleDuration(draft.duration), percent: parseCyclePercent(draft.kind, draft.percent) }));
  const cycles = drafts.map((draft, i): Cycle | null => {
    const { start, duration, percent } = parsed[i];
    return start.value && duration.value !== null && percent.value ? { kind: draft.kind, start: start.value, durationMonths: duration.value, percent: percent.value } : null;
  });
  const errors: CycleDraftErrors[] = drafts.map((_, i) => ({ start: parsed[i].start.error, duration: parsed[i].duration.error, percent: parsed[i].percent.error, overlap: null }));
  // Overlap needs only a valid start and duration; touching events ([start, start + duration) intervals) are fine.
  const spans = drafts.map((_, i) => parsed[i].start.value && parsed[i].duration.value !== null ? { from: monthIndex(parsed[i].start.value!), to: monthIndex(parsed[i].start.value!) + parsed[i].duration.value! } : null);
  for (let i = 0; i < drafts.length; i++) {
    const clashes: string[] = [];
    for (let j = 0; j < drafts.length; j++) {
      const a = spans[i], b = spans[j];
      if (i === j || !a || !b || a.from >= b.to || b.from >= a.to) continue;
      clashes.push(`${names[j]} (${cycleSpanLabel({ start: monthString(b.from), durationMonths: b.to - b.from })})`);
    }
    if (clashes.length) errors[i].overlap = `Overlaps ${clashes.join(" and ")}.`;
  }
  const countError = drafts.length > cycleMax ? `At most ${cycleMax} events.` : null;
  const valid = !countError && errors.every(e => !e.start && !e.duration && !e.percent && !e.overlap);
  return { cycles, errors, countError, valid };
}

/**
 * What to put in the PUT body for the event list: undefined (leave the key out) while nothing differs from the server,
 * null to reset to the default schedule, otherwise the list. `draft` null means "untouched defaults". A list that equals
 * the default schedule while the server holds none is also untouched: it keeps following today's date.
 */
export function cyclesPatch(draft: readonly Cycle[] | null, saved: readonly Cycle[] | null, start: string): Cycle[] | null | undefined {
  if (draft === null) return saved === null ? undefined : null;
  if (saved === null ? sameCycles(draft, defaultCycles(start)) : sameCycles(draft, saved)) return undefined;
  return sortCycles(draft);
}

/** The saved model of a settings response; anything but ADVANCED or MONTE_CARLO (also an older server's missing field) is SIMPLE. */
export const settingsModel = (settings: { model?: unknown }): ForecastModel => settings.model === "ADVANCED" || settings.model === "MONTE_CARLO" ? settings.model : "SIMPLE";
/** The saved events of a settings response, or null (never saved, or an older server). */
export function settingsCycles(settings: { cycles?: unknown }): Cycle[] | null {
  const raw = settings.cycles;
  if (!Array.isArray(raw)) return null;
  const out: Cycle[] = [];
  for (const item of raw as Partial<Cycle>[]) {
    if ((item?.kind !== "BEAR" && item?.kind !== "BULL") || typeof item.start !== "string" || !/^\d{4}-\d{2}$/.test(item.start) || typeof item.durationMonths !== "number" || typeof item.percent !== "string") return null;
    out.push({ kind: item.kind, start: item.start, durationMonths: item.durationMonths, percent: item.percent });
  }
  return sortCycles(out);
}
