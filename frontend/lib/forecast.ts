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
export type ForecastSettings = { scenario: Scenario; rates: Record<Scenario, string>; savings: { instrumentId: number; amount: string }[]; horizonYears: number };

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
      const nextPrices = prices.map(price => price.mul(growth));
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

/** Builds the PUT body: empty and zero savings are omitted, savings of unknown instruments are dropped. */
export function settingsBody(scenario: Scenario, rates: Record<Scenario, string>, savings: Record<number, string>, instrumentIds: number[], horizonYears: number = defaultHorizonYears): ForecastSettings {
  const out: ForecastSettings["savings"] = [];
  for (const id of instrumentIds) {
    const parsed = parseSaving(savings[id] ?? "");
    if (parsed.value) out.push({ instrumentId: id, amount: parsed.value });
  }
  const normalized = { ...rates };
  for (const s of scenarios) normalized[s] = parseRate(rates[s]).value ?? rates[s];
  return { scenario, rates: normalized, savings: out, horizonYears };
}

/** Display only: units below 1000 show exactly 1 decimal (`2,0`), from 1000 on none (`1.000`), de-DE grouping. Rounds half-up from the exact value; the projection itself is never rounded. */
export function formatForecastUnits(value: string): string {
  const exact = new Decimal(value);
  const oneDecimal = exact.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const fixed = oneDecimal.lt(1000) ? oneDecimal.toFixed(1) : exact.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  const [whole, fraction] = fixed.split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + (fraction ? `,${fraction}` : "");
}
