// Turns the forecast basis, the savings, the estimates and the user's overrides into the numbers the simulation takes. Decimal strings in, floats out
// (the one place where money becomes a float, for statistics only).
import Decimal from "decimal.js";
import { mcFallbackReturn, mcFallbackVolatility, parseMcReturn, parseMcVolatility, type ForecastItem, type McEstimate, type McOverrideDraft } from "./forecast";
import { percentToFraction, type McInput, type McTicker } from "./monte-carlo";

/** Where a ticker's parameters come from: the backend's estimate from its history, the built-in fallback (no usable history or no estimate yet), or the user's edit. */
export type McSource = "ESTIMATE" | "FALLBACK" | "EDITED";
export type McParams = { returnPercent: string; volatilityPercent: string; source: McSource };

/** The items a projection includes: priced, and held or with a monthly saving (the same rule as `project`). */
export function mcIncluded(items: readonly ForecastItem[], savings: Record<number, string | null | undefined>): ForecastItem[] {
  return items.filter(item => {
    const price = Number(item.priceEur), units = Number(item.units), saving = Number(savings[item.instrumentId] ?? 0);
    return Number.isFinite(price) && price > 0 && ((Number.isFinite(units) && units > 0) || (Number.isFinite(saving) && saving > 0));
  });
}

/**
 * The parameters in force for one ticker: a valid edited value wins, else the estimate, else the fallback. An edited field that does not parse counts as not edited
 * (the form shows its error and blocks saving; the chart keeps showing the last good numbers).
 */
export function mcParams(estimate: McEstimate | undefined, draft: McOverrideDraft | undefined): McParams {
  const editedReturn = draft?.expectedReturn != null ? parseMcReturn(draft.expectedReturn).value : null;
  const editedVolatility = draft?.volatility != null ? parseMcVolatility(draft.volatility).value : null;
  const base = estimate ?? { expectedReturn: mcFallbackReturn, volatility: mcFallbackVolatility, source: "FALLBACK" as const };
  return {
    returnPercent: editedReturn ?? base.expectedReturn,
    volatilityPercent: editedVolatility ?? base.volatility,
    source: editedReturn !== null || editedVolatility !== null ? "EDITED" : base.source === "HISTORY" ? "ESTIMATE" : "FALLBACK",
  };
}

const toNumber = (value: string | null | undefined) => { const n = Number(value ?? 0); return Number.isFinite(n) ? n : 0; };

/** The simulation input for the visible tickers. `invested` is the basis figure minus the hidden tickers' own parts. */
export function mcInput(args: {
  items: readonly ForecastItem[]; hidden: readonly number[]; savings: Record<number, string | null | undefined>;
  params: Record<number, McParams>; invested: string; horizonYears: number;
}): McInput | null {
  const included = mcIncluded(args.items, args.savings);
  const visible = included.filter(item => !args.hidden.includes(item.instrumentId));
  if (!visible.length) return null;
  let invested = new Decimal(args.invested);
  for (const item of included) if (args.hidden.includes(item.instrumentId)) invested = invested.sub(item.invested ?? "0");
  const tickers: McTicker[] = visible.map(item => {
    const price = toNumber(item.priceEur), params = args.params[item.instrumentId] ?? mcParams(undefined, undefined);
    return {
      instrumentId: item.instrumentId, price, units: toNumber(item.units), saving: toNumber(args.savings[item.instrumentId]),
      dividendYield: price > 0 ? toNumber(item.annualDividendPerUnitEur) / price : 0,
      mu: percentToFraction(params.returnPercent), sigma: percentToFraction(params.volatilityPercent),
    };
  });
  return { tickers, months: 12 * args.horizonYears, invested: invested.toNumber() };
}
