import Decimal from "decimal.js";
Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type PlanItem = { instrumentId: number; isin?: string; yahooSymbol?: string; type?: "STOCK" | "ETF"; ticker: string; name: string; defaultAmount: string; defaultPrice: string; priceSource: string; avSymbol?: string; avCurrency?: string; avRegion?: string; avLinkedByYou?: boolean; avLinkedAt?: string; avSearchTerm?: string; quoteId?: number };
export type Line = { instrumentId: number; amount: string; price: string; quantity: string; quoteId?: number };
export type PlanRow = PlanItem & Line & { errors: Partial<Record<"amount" | "price" | "quantity", string>> };
export type Valuation = { value: string; performance: string; performancePct: string | null };
export type CurrentItem = { instrumentId: number; units: string; priceEur: string; value: string; source: "QUOTE" | "PURCHASE"; reason?: "NO_SYMBOL" | "NO_QUOTE" | "PURCHASE_NEWER"; quoteDate?: string; fxRate: string | null; fxRateDate: string | null };
export type CurrentValuation = Valuation & { asOfFrom: string; asOfTo: string; lastFetchedAt: string; partial: boolean; chartPoint: boolean; items: CurrentItem[] };
export type PerformanceSeries = { instrumentId: number; ticker: string; name: string; values: string[] };
export type Performance = { atPurchase: Valuation; current: CurrentValuation | null; dates: string[]; series: PerformanceSeries[]; totals: string[]; invested: string; investedTotals: string[] };
/** One close of a held position: units held now × that day's close in EUR (`GET /api/portfolios/{id}/daily-values`). */
export type DailyPoint = { day: string; value: string };
export type DailyItem = { instrumentId: number; /** The position's own last purchase date. */ from: string; points: DailyPoint[] };
export type DailyValues = { items: DailyItem[]; /** Set when Yahoo or FX data was incomplete (e.g. YAHOO_UNAVAILABLE). */ warning?: string };
export type TransactionChange = { change: string; changePct: string | null };
export type TransactionLinePerformance = TransactionChange & { currentPrice: string; quoteDate: string; priceChange: string; priceChangePct: string | null };
export type TransactionGroupPerformance = Partial<TransactionChange> & { pricedLines: number; totalLines: number; allLines: number };
export type TransactionRow = Line & { id: number; transactionId: number; date: string; ticker: string; name: string; source: string; performance: TransactionLinePerformance | null };
export type TransactionPage = { lines: TransactionRow[]; total: number; page: number; groups: Record<string, TransactionGroupPerformance> };
export const today = () => new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
export function decimal(raw: string, places: number, zero = false): Decimal {
  const normalized = raw.replace(",", ".");
  if (!new RegExp(`^\\d+(?:\\.\\d{1,${places}})?$`).test(normalized)) throw new Error(`Enter a decimal with up to ${places} places.`);
  const d = new Decimal(normalized);
  if (d.lt(zero ? 0 : "0.0000000001") || d.gt("1000000")) throw new Error("Must be greater than 0 and at most 1,000,000.");
  return d;
}
export const euro = (value: string) => `${new Decimal(value).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g,"_").replace(".",",").replaceAll("_",".")} €`;
export const units = (value: string) => { const [whole, fraction] = new Decimal(value).toFixed().split("."); return whole.replace(/\B(?=(\d{3})+(?!\d))/g,".") + (fraction ? `,${fraction}` : ""); };
export function planRow(item: PlanItem): PlanRow {
 return { ...item, amount: item.defaultAmount, price: item.defaultPrice, quantity: item.defaultPrice ? new Decimal(item.defaultAmount).div(item.defaultPrice).toFixed(6) : "", errors: {} };
}
export function editRow(row: PlanRow, field: "amount" | "price" | "quantity", raw: string): PlanRow {
 const next = { ...row, [field]: raw, errors: { ...row.errors } }; delete next.errors[field];
 if (!raw) return next;
 let value: Decimal;
 try { value = decimal(raw, field === "amount" ? 2 : field === "price" ? 4 : 6, field !== "quantity"); }
 catch (e) { next.errors[field] = (e as Error).message; return next; }
 // An absent or invalid dependent field leaves the other fields untouched.
 if (field === "amount" || field === "quantity") { try { decimal(row.price,4,true); } catch { return next; } }
 if (field === "price") { try { decimal(row.amount,2,true); } catch { return next; } }
 try {
  if (field === "quantity") {
   const amount = value.mul(decimal(row.price,4)).toDecimalPlaces(2);
   if (amount.gt("1000000") || amount.eq(0)) throw new Error("Derived amount must be greater than 0 and at most 1,000,000.");
   next.amount = amount.toFixed(2); delete next.errors.amount;
  } else {
   const price = field === "price" ? value : decimal(row.price,4,true);
   const amount = field === "amount" ? value : decimal(row.amount,2,true);
   if (price.eq(0)) return next;
   const quantity = amount.div(price).toDecimalPlaces(6);
   if (quantity.gt("1000000") || (amount.gt(0) && quantity.eq(0))) throw new Error("Derived quantity must be greater than 0 and at most 1,000,000.");
   next.quantity = quantity.toFixed(6); delete next.errors.quantity;
  }
 } catch (e) { next.errors[field] = (e as Error).message; }
 return next;
}
export function rowProblem(row: PlanRow): string {
 try {const a = decimal(row.amount,2,true);if(a.eq(0))return "";decimal(row.price,4);decimal(row.quantity,6);if(Object.keys(row.errors).length)return "Correct the invalid fields.";return "";}catch(e){return (e as Error).message;}
}
export function total(rows: PlanRow[]) { return rows.reduce((sum,row) => {try{return sum.add(decimal(row.amount,2,true));}catch{return sum;}},new Decimal(0)).toFixed(2); }
export function hasPrice(raw: string) { try { return decimal(raw,4,true).gt(0); } catch { return false; } }
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day (YYYY-MM-DD): "2026-11-31" is rejected, not rolled over to December 1. */
const isDay = (value: string) => {
 if (!DAY.test(value)) return false;
 const time = Date.parse(`${value}T00:00:00Z`);
 // Month 13 or day 32 parse to NaN, which toISOString would throw on.
 return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const MONEY = /^-?\d+(?:\.\d+)?$/;
/** The daily-values response, or null when it is missing or malformed (the chart then draws as without it). */
export function parseDailyValues(raw: unknown): DailyValues | null {
 if (typeof raw !== "object" || raw === null) return null;
 // The chart re-parses on every render (pan, zoom): parse each response object once.
 if (parsedCache.has(raw)) return parsedCache.get(raw) ?? null;
 const parsed = parseDaily(raw);
 parsedCache.set(raw, parsed);
 if (parsed) parsedCache.set(parsed, parsed);
 return parsed;
}
const parsedCache = new WeakMap<object, DailyValues | null>();
function parseDaily(raw: object): DailyValues | null {
 const { items, warning } = raw as { items?: unknown; warning?: unknown };
 if (!Array.isArray(items) || (warning !== undefined && typeof warning !== "string")) return null;
 const parsed: DailyItem[] = [];
 for (const item of items as Record<string, unknown>[]) {
  if (typeof item !== "object" || item === null || !Number.isInteger(item.instrumentId) || typeof item.from !== "string" || !isDay(item.from) || !Array.isArray(item.points)) return null;
  const points: DailyPoint[] = [];
  for (const point of item.points as Record<string, unknown>[]) {
   if (typeof point !== "object" || point === null || typeof point.day !== "string" || !isDay(point.day) || typeof point.value !== "string" || !MONEY.test(point.value)) return null;
   points.push({ day: point.day, value: point.value });
  }
  parsed.push({ instrumentId: item.instrumentId as number, from: item.from, points: points.sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0) });
 }
 return warning ? { items: parsed, warning } : { items: parsed };
}

export type DailyDay = { day: string; /** EUR with 2 decimals per instrument id. */ values: Record<number, string>; /** EUR with 2 decimals. */ total: string };
const CENTS = /^-?\d+\.\d\d$/;
const toCents = (value: string) => CENTS.test(value) ? value : new Decimal(value).toFixed(2);
const ZERO = BigInt(0), HUNDRED = BigInt(100);
const formatCents = (cents: bigint) => { const abs = cents < ZERO ? -cents : cents; return `${cents < ZERO ? "-" : ""}${abs / HUNDRED}.${String(abs % HUNDRED).padStart(2, "0")}`; };
const segmentCache = new WeakMap<Performance, WeakMap<object, DailyDay[]>>();
/**
 * The per-day points between the last purchase and the current-value date, or [] when there are none.
 * Only the positions in `performance.series` count, from `performance.dates.at(-1)` on, so a filtered
 * selection needs no new request. A position without a close on a drawn day carries its last close after
 * its last purchase, or, before its first close, its purchase-price value on the last purchase date.
 * The result is cached per performance and response object: panning and zooming only redraw it.
 */
export function dailySegment(performance: Performance, rawDaily: DailyValues | null | undefined): DailyDay[] {
 if (typeof rawDaily !== "object" || rawDaily === null) return [];
 let byDaily = segmentCache.get(performance);
 if (!byDaily) segmentCache.set(performance, byDaily = new WeakMap());
 let segment = byDaily.get(rawDaily);
 if (!segment) byDaily.set(rawDaily, segment = buildSegment(performance, rawDaily));
 return segment;
}
function buildSegment(performance: Performance, rawDaily: DailyValues): DailyDay[] {
 const current = performance.current;
 const last = performance.dates.at(-1);
 // Anything malformed counts as no daily data, so the chart is exactly the quote-only one.
 const daily = parseDailyValues(rawDaily);
 if (!daily || !current?.chartPoint || !last || performance.series.length === 0) return [];
 const end = current.asOfTo;
 const byId = new Map(daily.items.map(item => [item.instrumentId, item.points]));
 const lines = performance.series.map(s => ({ id: s.instrumentId, points: byId.get(s.instrumentId) ?? [], purchase: toCents(s.values.at(-1) ?? "0"), at: -1, value: "" }));
 const days = [...new Set(lines.flatMap(line => line.points.map(point => point.day)).filter(day => day > last && day < end))].sort();
 return days.map(day => {
  const values: Record<number, string> = {};
  let total = ZERO;
  for (const line of lines) {
   // Points are ascending, so the pointer only moves forward.
   const before = line.at;
   while (line.at + 1 < line.points.length && line.points[line.at + 1].day <= day) line.at++;
   if (line.at !== before || !line.value) line.value = line.at >= 0 ? toCents(line.points[line.at].value) : line.purchase;
   values[line.id] = line.value;
   total += BigInt(line.value.replace(".", ""));
  }
  return { day, values, total: formatCents(total) };
 });
}
export type ChartDataOptions = {
 /** "All" mode only: also plot the portfolio total (`totalValue`, `currentTotal`) and the cumulative invested line (`invested`). Split mode never reads `investedTotals`. */
 all?: boolean;
 /** Daily market values: adds one point per trading day between the last purchase and the current-value point. */
 daily?: DailyValues | null;
};
export function chartData(performance: Performance, { all = false, daily = null }: ChartDataOptions = {}) {
 // Recharts needs numeric SVG coordinates; all arithmetic and displayed values retain decimal strings.
 const current = performance.current;
 const extra = !!current?.chartPoint;
 const points: Record<string, string | number | boolean | null>[] = performance.dates.map((date,i) => Object.fromEntries([
  ["date",Date.parse(`${date}T00:00:00Z`)], ["isCurrent", false],
  ...performance.series.flatMap(s => [[`i${s.instrumentId}`,new Decimal(s.values[i] ?? "0").toNumber()], [`c${s.instrumentId}`,extra && i === performance.dates.length-1 ? new Decimal(s.values[i] ?? "0").toNumber() : null]]),
  ["total",performance.totals[i]],
  ...(all ? [["totalValue", new Decimal(performance.totals[i] ?? "0").toNumber()], ["currentTotal", extra && i === performance.dates.length-1 ? new Decimal(performance.totals[i] ?? "0").toNumber() : null], ["invested", new Decimal(performance.investedTotals[i] ?? "0").toNumber()]] : [])
 ]));
 const investedNumber = new Decimal(performance.invested).toNumber();
 for (const day of dailySegment(performance, daily)) points.push(Object.fromEntries([
  ["date", Date.parse(`${day.day}T00:00:00Z`)], ["isCurrent", false], ["isDaily", true], ["total", day.total],
  // The values are already EUR strings with 2 decimals: Number() is only for the SVG coordinate.
  ...performance.series.flatMap(s => [[`i${s.instrumentId}`, null], [`c${s.instrumentId}`, Number(day.values[s.instrumentId])], [`v${s.instrumentId}`, day.values[s.instrumentId]]]),
  // Nothing was invested after the last purchase, so the invested line stays flat.
  ...(all ? [["totalValue", null], ["currentTotal", Number(day.total)], ["invested", investedNumber]] : [])
 ]));
 if (extra && current) points.push(Object.fromEntries([
  ["date", Date.parse(`${current.asOfTo}T00:00:00Z`)], ["isCurrent", true], ["total", current.value],
  ...performance.series.flatMap(s => [[`i${s.instrumentId}`, null], [`c${s.instrumentId}`, new Decimal(current.items.find(item => item.instrumentId === s.instrumentId)?.value ?? "0").toNumber()]]),
  // The last cumulative amount carries on to the current-value date: nothing was invested after it.
  ...(all ? [["totalValue", null], ["currentTotal", new Decimal(current.value).toNumber()], ["invested", new Decimal(performance.invested).toNumber()]] : [])
 ]));
 return points;
}
export function fetchDateAllowed(date:string,now=new Date()) {
 const berlin=new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
 const previous=new Date(`${berlin}T12:00:00Z`);previous.setUTCDate(previous.getUTCDate()-1);while([0,6].includes(previous.getUTCDay()))previous.setUTCDate(previous.getUTCDate()-1);
 return date===berlin||date===previous.toISOString().slice(0,10);
}
// Rows that Yahoo (by symbol, or by ISIN it resolves), Eulerpool (by ISIN) or Alpha Vantage (by symbol) can price.
export const fetchable = (r: { isin?: string; yahooSymbol?: string; avSymbol?: string }) => !!(r.isin || r.yahooSymbol || r.avSymbol);
// Every provider prices past dates from daily history: any day from 1990 up to today (Berlin).
export const fetchDateInRange = (date: string, now = new Date()) => date >= "1990-01-01" && date <= new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
/** Market time of a real-time quote as HH:MM in Berlin. */
export const berlinTime = (iso: string) => new Date(iso).toLocaleTimeString("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" });
// Mirrors the backend's priceSource label (database.applyQuoteDefaults).
export function fetchedSource(q:{quoteDate?:string;quoteTime?:string;currency?:string;fxRate?:string;fxRateDate?:string;fxSource?:string;provider?:string}) {
 const date=(d?:string)=>d?.split("-").reverse().join(".")??"";
 const time=q.quoteTime?` ${berlinTime(q.quoteTime)}`:"";
 const provider=q.provider==="EULERPOOL"?" · Eulerpool":q.provider==="YAHOO"?` · Yahoo Finance${q.quoteTime?" real-time":""}`:"";
 const fx=q.fxSource==="YAHOO"?"Yahoo live":`ECB ${date(q.fxRateDate)}`;
 return `Fetched ${date(q.quoteDate)}${time}${provider}${q.fxRate?` · 1 ${q.currency==="GBX"||q.currency==="GBp"?"GBP":q.currency} = ${new Decimal(q.fxRate).toFixed(4).replace(".",",")} € (${fx})`:""}`;
}
