import { useCallback, useEffect, useRef, useState } from "react";
import { api, APIError, type Instrument, type OnlineInstrument, type OnlineSearch } from "./api";

/** What GET /api/config/search returns. These values are also the fallback when it cannot be read. */
export type SearchConfig = { minQueryLength: number; onlineDelayMs: number };
export const SEARCH_DEFAULTS: SearchConfig = { minQueryLength: 3, onlineDelayMs: 1000 };
/** Pause after the last keystroke before the local database is asked. */
export const LOCAL_DEBOUNCE_MS = 300;

/** A result row. `key` is stable for the life of one result set and is what updates and the active option are matched by. */
export type SearchRow = Instrument & { key: string; online?: OnlineInstrument };
export type SearchSection = { key: "local" | "online"; title: string; rows: SearchRow[] };
export type OnlineProvider = "default" | "av";

export const onlineMessage = (code: string) => code === "FIGI_RATE_LIMITED" ? "Online search busy, try again in a minute" : "Online search unavailable";
export const providerName = (p?: string) => p === "YAHOO" ? "Yahoo Finance" : p === "EULERPOOL" ? "Eulerpool" : p === "ALPHAVANTAGE" ? "Alpha Vantage" : "OpenFIGI";
/** Warning codes come from the sources that failed; the text names the one that answered instead. */
export const warningText = (code: string, shown?: string) => {
  const failed = code.startsWith("YAHOO") ? "Yahoo Finance" : code.startsWith("EULERPOOL") ? "Eulerpool" : "";
  if (!failed) return onlineMessage(code);
  const reason = code.endsWith("LIMIT_REACHED") ? "is rate limited" : code.endsWith("AUTH_ERROR") ? "is not configured correctly" : "unavailable";
  return `${failed} ${reason}, showing ${providerName(shown)} results`;
};
export const providerTitle = (p?: string) => `Online · ${providerName(p)}`;
/** ISIN (12) or WKN (6, with a digit): the backend resolves these through OpenFIGI, so Alpha Vantage is never offered for them. */
const identifier = /^(?:[A-Z]{2}[A-Z0-9]{9}[0-9]|(?=[A-Z0-9]{6}$)(?=.*[0-9])[A-Z0-9]{6})$/;
export const isIdentifier = (query: string) => identifier.test(query.trim().toUpperCase());

const sanitize = (raw: unknown): SearchConfig => {
  const c = (raw ?? {}) as Partial<Record<keyof SearchConfig, unknown>>;
  const min = c.minQueryLength, delay = c.onlineDelayMs;
  return {
    minQueryLength: typeof min === "number" && Number.isInteger(min) && min >= 1 ? min : SEARCH_DEFAULTS.minQueryLength,
    onlineDelayMs: typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : SEARCH_DEFAULTS.onlineDelayMs,
  };
};

let configRequest: Promise<SearchConfig> | null = null;
/** Read once per page load and shared by every search box. A failure is not remembered: the next mount asks again. */
export function loadSearchConfig(): Promise<SearchConfig> {
  configRequest ??= api<SearchConfig>("/api/config/search").then(sanitize).catch(() => { configRequest = null; return SEARCH_DEFAULTS; });
  return configRequest;
}
/** For tests: forget the cached answer. */
export const resetSearchConfig = () => { configRequest = null; };

export function useSearchConfig(): SearchConfig {
  const [config, setConfig] = useState(SEARCH_DEFAULTS);
  useEffect(() => {
    let active = true;
    void loadSearchConfig().then(next => { if (active) setConfig(next); });
    return () => { active = false; };
  }, []);
  return config;
}

/** Two online rows are the same title when any identity they carry is shared (ISIN, FIGI, WKN and the provider symbols are unique per instrument). */
function identities(row: SearchRow): string[] {
  return [row.id > 0 ? `id:${row.id}` : "", row.figi && `figi:${row.figi}`, row.isin && `isin:${row.isin}`, row.wkn && `wkn:${row.wkn}`,
    row.online?.yahooSymbol && `yahoo:${row.online.yahooSymbol}`, row.online?.avSymbol && `av:${row.online.avSymbol}`].filter((x): x is string => !!x);
}

/**
 * The dropdown's sections: the local rows first, then the online rows that add something.
 * An online row is dropped when it is a local row (same existingInstrumentId) or repeats an earlier online row.
 */
export function mergeSections(local: SearchRow[], online: { provider?: string; rows: SearchRow[] } | null): SearchSection[] {
  const localIds = new Set(local.map(r => r.id));
  const seen = new Set<string>();
  const extra = (online?.rows ?? []).filter(row => {
    if (row.id > 0 && localIds.has(row.id)) return false;
    const ids = identities(row);
    if (ids.some(id => seen.has(id))) return false;
    ids.forEach(id => seen.add(id));
    return true;
  });
  return ([
    { key: "local" as const, title: "In your database", rows: local },
    { key: "online" as const, title: providerTitle(online?.provider), rows: extra },
  ]).filter(s => s.rows.length > 0);
}

/**
 * One search, shared by Manage items and the header:
 * - the local database answers while typing (debounced, free);
 * - after `onlineDelayMs` without typing the online search (Yahoo → Eulerpool → OpenFIGI) runs by itself;
 * - Enter / the Search button run it at once; Alpha Vantage only ever runs from `searchOnline("av")`, never by itself.
 * Typing cancels pending and in-flight requests at once, and an answer to an older query is discarded.
 */
export function useInstrumentSearch({ portfolioId }: { portfolioId?: number } = {}) {
  const config = useSearchConfig();
  const [query, setQueryState] = useState("");
  const [local, setLocal] = useState<SearchRow[]>([]);
  const [online, setOnline] = useState<{ provider?: string; rows: SearchRow[] } | null>(null);
  const [avOffer, setAVOffer] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [onlineError, setOnlineError] = useState("");
  const [lastOnline, setLastOnline] = useState<OnlineProvider>("default");
  const [retry, setRetry] = useState(0);
  const requestVersion = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const onlineVersion = useRef(0);
  const onlineController = useRef<AbortController | null>(null);
  const autoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rowSeq = useRef(0);

  const normalized = query.trim();
  const isEnough = useCallback((value: string) => [...value.trim()].length >= config.minQueryLength, [config.minQueryLength]);
  const enough = isEnough(query);
  const scope = portfolioId === undefined ? "" : `&portfolioId=${portfolioId}`;

  // Local search: live while typing, free.
  useEffect(() => {
    if (!enough) return;
    const version = requestVersion.current;
    const abort = new AbortController(); controller.current = abort;
    const timer = setTimeout(async () => {
      if (abort.signal.aborted) return;
      try {
        const found = await api<Instrument[]>(`/api/instruments/search?q=${encodeURIComponent(normalized)}${scope}`, { signal: abort.signal });
        if (version === requestVersion.current && !abort.signal.aborted) { setLocal(found.map(i => ({ ...i, key: `l${i.id}` }))); setLoading(false); }
      } catch (e) {
        if (version === requestVersion.current && !abort.signal.aborted) { setSearchError((e as Error).message); setLoading(false); }
      }
    }, LOCAL_DEBOUNCE_MS);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [normalized, scope, enough, retry]);

  const searchOnline = useCallback(async (provider: OnlineProvider = "default") => {
    if (!enough) return;
    // An explicit search replaces the pending automatic one, so a query is never searched twice.
    clearTimeout(autoTimer.current);
    // Independent of the local search, which keeps running (and finishing) on its own.
    onlineController.current?.abort();
    const version = ++onlineVersion.current;
    const abort = new AbortController(); onlineController.current = abort;
    setOnlineLoading(true); setOnlineError(""); setWarnings([]); setLastOnline(provider);
    try {
      const found = await api<OnlineSearch>(`/api/instruments/search/online?q=${encodeURIComponent(normalized)}${scope}${provider === "av" ? "&provider=av" : ""}`, { signal: abort.signal });
      if (version !== onlineVersion.current || abort.signal.aborted) return;
      const resolved = provider === "av" ? "ALPHAVANTAGE" : found.provider;
      // Alpha Vantage is offered only when no online source had anything to show.
      if (provider === "default") setAVOffer(found.results.length === 0 && resolved !== "EULERPOOL" && resolved !== "YAHOO");
      setOnline({ provider: resolved, rows: found.results.map(row => ({ ...row, key: `o${++rowSeq.current}`, id: row.existingInstrumentId ?? -rowSeq.current, isin: row.isin ?? "", wkn: row.wkn ?? null, online: row })) });
      setWarnings([...(found.warnings ?? []).map(code => warningText(code, resolved)), ...(found.warning ? [onlineMessage(found.warning)] : [])]);
      if (provider === "default" && found.warning) setAVOffer(true);
    } catch (e) {
      if (version === onlineVersion.current && !abort.signal.aborted) {
        if (provider === "default") setAVOffer(true);
        setOnlineError(e instanceof APIError && provider === "av" ? e.message : onlineMessage(e instanceof APIError ? e.code : "UPSTREAM_ERROR"));
      }
    } finally {
      if (provider === "av") window.dispatchEvent(new window.Event("av-budget-changed"));
      if (version === onlineVersion.current && !abort.signal.aborted) setOnlineLoading(false);
    }
  }, [enough, normalized, scope]);
  const searchOnlineRef = useRef(searchOnline); searchOnlineRef.current = searchOnline;

  // The automatic online search: always the default chain, never Alpha Vantage.
  useEffect(() => {
    if (!enough) return;
    const timer = setTimeout(() => { void searchOnlineRef.current("default"); }, config.onlineDelayMs);
    autoTimer.current = timer;
    return () => clearTimeout(timer);
  }, [normalized, scope, enough, config.onlineDelayMs]);

  /** Typing: everything pending or in flight is cancelled before the new query renders. */
  const setQuery = useCallback((value: string) => {
    // Only surrounding whitespace changed: same search, nothing to reset.
    if (value.trim() === normalized) { setQueryState(value); return; }
    // Invalidate immediately, before effect cleanup, including when deleting below the minimum.
    requestVersion.current++; controller.current?.abort(); onlineVersion.current++; onlineController.current?.abort(); clearTimeout(autoTimer.current);
    setQueryState(value); setLocal([]); setOnline(null); setAVOffer(false); setWarnings([]); setSearchError(""); setOnlineError(""); setOnlineLoading(false);
    setLoading(isEnough(value));
  }, [normalized, isEnough]);

  const retryLocal = useCallback(() => { setSearchError(""); setLoading(true); setRetry(n => n + 1); }, []);
  /** Replace a row (by key) in whichever list holds it, e.g. with the saved instrument or a new favorite flag. */
  const updateRow = useCallback((key: string, change: (row: SearchRow) => SearchRow) => {
    const apply = (rows: SearchRow[]) => rows.map(row => row.key === key ? change(row) : row);
    setLocal(apply); setOnline(o => o && { ...o, rows: apply(o.rows) });
  }, []);
  useEffect(() => () => { clearTimeout(autoTimer.current); controller.current?.abort(); onlineController.current?.abort(); }, []);

  const sections = mergeSections(local, online);
  return {
    query, normalized, enough, isEnough, setQuery, minQueryLength: config.minQueryLength, onlineDelayMs: config.onlineDelayMs,
    sections, flat: sections.flatMap(s => s.rows.map(row => ({ row, section: s.key }))),
    online, loading, onlineLoading, searchError, onlineError, warnings, lastOnline,
    canOfferAV: avOffer && !isIdentifier(normalized),
    searchOnline, retryLocal, updateRow,
  };
}
