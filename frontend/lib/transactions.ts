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
export type DailyItem = { instrumentId: number; /** The position's first purchase date. */ from: string; /** Units held on that day (after its purchases) × that day's close, for each close day and purchase day up to yesterday, ascending; constant between two points. */ points: DailyPoint[]; /** Per purchase day: units held after it × that day's volume-weighted purchase price. */ purchases: DailyPoint[] };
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
/** The daily values are EUR strings with exactly 2 decimals (the API contract); anything else is malformed. */
const MONEY = /^-?\d+\.\d{2}$/;
const byDay = (a: DailyPoint, b: DailyPoint) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0;
function parseDailyPoints(raw: unknown): DailyPoint[] | null {
 if (!Array.isArray(raw)) return null;
 const points: DailyPoint[] = [];
 for (const point of raw as Record<string, unknown>[]) {
  if (typeof point !== "object" || point === null || typeof point.day !== "string" || !isDay(point.day) || typeof point.value !== "string" || !MONEY.test(point.value)) return null;
  points.push({ day: point.day, value: point.value });
 }
 return points.sort(byDay);
}
/** The daily-values response, or null when it is missing or malformed (the chart then stays at purchase prices). */
export function parseDailyValues(raw: unknown): DailyValues | null {
 if (typeof raw !== "object" || raw === null) return null;
 const { items, warning } = raw as { items?: unknown; warning?: unknown };
 if (!Array.isArray(items) || (warning !== undefined && typeof warning !== "string")) return null;
 const parsed: DailyItem[] = [];
 for (const item of items as Record<string, unknown>[]) {
  if (typeof item !== "object" || item === null || !Number.isInteger(item.instrumentId) || typeof item.from !== "string" || !isDay(item.from)) return null;
  const points = parseDailyPoints(item.points);
  const purchases = parseDailyPoints(item.purchases);
  if (!points || !purchases) return null;
  parsed.push({ instrumentId: item.instrumentId as number, from: item.from, points, purchases });
 }
 return warning ? { items: parsed, warning } : { items: parsed };
}

export type ChartDataOptions = {
 /** "All" mode only: also plot the portfolio total (`totalValue`, `currentTotal`) and the cumulative invested line (`invested`). Split mode never reads `investedTotals`. */
 all?: boolean;
 /** Daily prices: builds the whole chart from the daily closes (see `dailyChartData`). Null or unusable data gives the purchase-price chart. */
 daily?: DailyValues | null;
};
type ChartPoint = Record<string, string | number | boolean | null>;

const ZERO = BigInt(0), HUNDRED = BigInt(100);
const cents = (money: string) => BigInt(new Decimal(money).toFixed(2).replace(".", ""));
const formatCents = (value: bigint) => { const abs = value < ZERO ? -value : value; return `${value < ZERO ? "-" : ""}${abs / HUNDRED}.${String(abs % HUNDRED).padStart(2, "0")}`; };
/** Money strings below are EUR with 2 decimals and exact (integer cents); Number() is only for the SVG coordinate. */
const coordinate = (value: bigint) => Number(value) / 100;

/**
 * The whole chart from daily closes, for the positions in `performance.series` (a legend filter needs no new
 * request): one point per day from the first visible purchase up to, not including, the current-value date,
 * each position at units held × that day's close, on the days the API has points for. A position carries its last daily value forward and, where
 * it has none yet, the purchase-price value of the performance series. On a purchase day the solid line stays at
 * the close and a mark carries the purchase-price value: Split `m{id}` = the position's band top with its own value
 * at the purchase price and the bands below it at their close; All `mTotal` = the total with the positions bought
 * that day at their purchase price and the others at their close. Returns null when there is nothing to draw.
 */
function dailyChartData(performance: Performance, daily: DailyValues, all: boolean): ChartPoint[] | null {
 const first = performance.dates[0];
 if (!first || performance.series.length === 0) return null;
 const current = performance.current;
 const extra = !!current?.chartPoint;
 const end = extra && current ? current.asOfTo : "￿";
 const items = new Map(daily.items.map(item => [item.instrumentId, item]));
 const lines = performance.series.map(s => {
  const item = items.get(s.instrumentId);
  return {
   s, points: item?.points ?? [], at: -1,
   purchases: new Map((item?.purchases ?? []).map(purchase => [purchase.day, purchase.value])),
   fallback: s.values.map(value => cents(value)),
  };
 });
 // The solid line has a row only where the API has a point (a close day or a purchase day up to yesterday). A purchase
 // dated after the last point (today) has no close yet: it shows through the current value, never as a daily close.
 // Purchase dates of a position the response lacks are kept up to that last point, valued from the performance series.
 const pointDays = lines.flatMap(line => line.points.map(point => point.day));
 const latest = pointDays.reduce((a, b) => (a > b ? a : b), "");
 const days = [...new Set([...pointDays, ...performance.dates.filter(day => day <= latest)])].filter(day => day >= first && day < end).sort();
 if (days.length === 0) return null;
 const points: ChartPoint[] = [];
 let dateIndex = -1;
 days.forEach((day, n) => {
  while (dateIndex + 1 < performance.dates.length && performance.dates[dateIndex + 1] <= day) dateIndex++;
  const closes = lines.map(line => {
   // Points are ascending, so the pointer only moves forward.
   while (line.at + 1 < line.points.length && line.points[line.at + 1].day <= day) line.at++;
   return line.at >= 0 ? cents(line.points[line.at].value) : line.fallback[dateIndex] ?? ZERO;
  });
  const total = closes.reduce((sum, value) => sum + value, ZERO);
  const last = n === days.length - 1 && extra;
  const bought = lines.map(line => line.purchases.get(day));
  const point: ChartPoint = { date: Date.parse(`${day}T00:00:00Z`), isCurrent: false, isDaily: true, isPurchase: bought.some(value => value !== undefined), total: formatCents(total) };
  let below = ZERO;
  lines.forEach((line, k) => {
   const id = line.s.instrumentId;
   point[`i${id}`] = coordinate(closes[k]);
   // The dashed continuation to the current value starts at the last daily point.
   point[`c${id}`] = last ? coordinate(closes[k]) : null;
   point[`v${id}`] = formatCents(closes[k]);
   if (!all) {
    const purchase = bought[k];
    point[`m${id}`] = purchase === undefined ? null : coordinate(below + cents(purchase));
    if (purchase !== undefined) point[`p${id}`] = formatCents(cents(purchase));
    below += closes[k];
   }
  });
  if (all) {
   const invested = performance.investedTotals[dateIndex] ?? "0";
   point.totalValue = coordinate(total);
   point.currentTotal = last ? coordinate(total) : null;
   point.invested = new Decimal(invested).toNumber();
   point.investedText = invested;
   if (point.isPurchase) {
    const marked = closes.reduce((sum, value, k) => sum + (bought[k] === undefined ? value : cents(bought[k] as string)), ZERO);
    point.mTotal = coordinate(marked);
    point.pTotal = formatCents(marked);
   } else point.mTotal = null;
  }
  points.push(point);
 });
 if (extra && current) points.push(currentPoint(performance, all));
 return points;
}

/** The quote-based current-value point at `current.asOfTo` (dot, tooltip and dashed end of the line). */
function currentPoint(performance: Performance, all: boolean): ChartPoint {
 const current = performance.current as CurrentValuation;
 return Object.fromEntries([
  ["date", Date.parse(`${current.asOfTo}T00:00:00Z`)], ["isCurrent", true], ["total", current.value],
  ...performance.series.flatMap(s => [[`i${s.instrumentId}`, null], [`c${s.instrumentId}`, new Decimal(current.items.find(item => item.instrumentId === s.instrumentId)?.value ?? "0").toNumber()]]),
  // The last cumulative amount carries on to the current-value date: nothing was invested after it.
  ...(all ? [["totalValue", null], ["currentTotal", new Decimal(current.value).toNumber()], ["invested", new Decimal(performance.invested).toNumber()]] : [])
 ]);
}

export function chartData(performance: Performance, { all = false, daily = null }: ChartDataOptions = {}): ChartPoint[] {
 // Recharts needs numeric SVG coordinates; all arithmetic and displayed values retain decimal strings.
 const built = daily ? dailyChartData(performance, daily, all) : null;
 if (built) return built;
 const current = performance.current;
 const extra = !!current?.chartPoint;
 const points: ChartPoint[] = performance.dates.map((date,i) => Object.fromEntries([
  ["date",Date.parse(`${date}T00:00:00Z`)], ["isCurrent", false],
  ...performance.series.flatMap(s => [[`i${s.instrumentId}`,new Decimal(s.values[i] ?? "0").toNumber()], [`c${s.instrumentId}`,extra && i === performance.dates.length-1 ? new Decimal(s.values[i] ?? "0").toNumber() : null]]),
  ["total",performance.totals[i]],
  ...(all ? [["totalValue", new Decimal(performance.totals[i] ?? "0").toNumber()], ["currentTotal", extra && i === performance.dates.length-1 ? new Decimal(performance.totals[i] ?? "0").toNumber() : null], ["invested", new Decimal(performance.investedTotals[i] ?? "0").toNumber()]] : [])
 ]));
 if (extra && current) points.push(currentPoint(performance, all));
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
