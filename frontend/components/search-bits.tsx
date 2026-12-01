import { highlightParts } from "../lib/etf";

/** Presentational pieces shared by the Manage items picker and the header search. */
export const SearchIcon = ({ size = 18 }: { size?: number }) => <svg className="icon" viewBox="0 0 20 20" width={size} height={size} aria-hidden="true" focusable="false"><circle cx="9" cy="9" r="6" fill="none" stroke="currentColor" strokeWidth="1.8" /><path d="m14 14 4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>;
export const Spinner = () => <svg className="icon spin" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2" strokeOpacity=".3" /><path d="M17 10a7 7 0 0 0-7-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>;

export function Highlight({ text, query }: { text: string; query: string }) {
  return <>{highlightParts(text, query).map((p, i) => p.match ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>)}</>;
}

/**
 * Keep the active row visible inside the scrolling results box. The focus stays in the input
 * (aria-activedescendant), so nothing scrolls by itself. Only the box scrolls, never the page.
 */
export function scrollRowIntoView(box: HTMLElement | null, row: HTMLElement | null) {
  if (!box || !row) return;
  const b = box.getBoundingClientRect(), r = row.getBoundingClientRect();
  if (r.top < b.top) box.scrollTop -= b.top - r.top + 8;
  else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 8;
}

/**
 * "HMWO.L · IE00B4L5Y983 · LSE · ETF sector": the second line of a result.
 * `withExchange` (the header search) adds the stored exchange code to rows from the local database;
 * Manage items keeps its ticker · ISIN · WKN line.
 */
export const rowMeta = (i: { ticker: string; isin: string; wkn: string | null; exchCode?: string; online?: { exchangeName?: string; sector?: string } }, withExchange = false) =>
  (i.online?.exchangeName ? [i.ticker, i.isin || "no ISIN", i.online.exchangeName, i.online.sector]
    : withExchange ? [i.ticker, i.isin || "—", i.exchCode, i.wkn]
    : [i.ticker, i.isin || "—", i.wkn ?? "—"]).filter(Boolean).join(" · ");
