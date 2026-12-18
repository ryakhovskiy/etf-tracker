"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { chartDailyStorageKey, defaultChartDaily, parseChartDaily } from "../lib/chart-range";
import { parseDailyValues, type DailyValues, type Performance } from "../lib/transactions";

/** The "Daily prices" switch: on by default, remembered per browser (read after mount so the first paint matches the server's). */
export function useDailyPricesSwitch() {
 const [on, setOn] = useState(defaultChartDaily);
 useEffect(() => {
  try {
   const stored = parseChartDaily(window.localStorage.getItem(chartDailyStorageKey));
   if (stored !== null) setOn(stored);
  } catch { /* Use the default when browser storage is unavailable. */ }
 }, []);
 const change = useCallback((next: boolean) => {
  setOn(next);
  try { window.localStorage.setItem(chartDailyStorageKey, next ? "on" : "off"); } catch { /* The choice still applies without storage. */ }
 }, []);
 return [on, change] as const;
}

export type DailyStatus = "off" | "loading" | "ready" | "failed";
const NONE = { daily: null, incomplete: false } as const;

/**
 * The daily closes behind the dashboard chart, loaded separately from the performance so the figures never wait
 * for Yahoo. Requested once per visit to the Dashboard tab while the "Daily prices" switch is on (the tabs stay
 * mounted, and a hidden or switched-off chart must not spend Yahoo quota; coming back, or switching on, asks again,
 * which also retries a failure) and for each newly loaded performance. It is keyed on the unfiltered performance, so
 * legend toggles never request it: the chart sums the visible positions from the same response. `status` is
 * "loading" until the answer arrives and "failed" after a request error or a malformed response; `incomplete` is
 * also true when the answer carries a `warning`. Values are only ever returned for the performance they were
 * loaded for.
 */
export function useDailyValues(id: string, performance: Performance | null, active: boolean, enabled: boolean) {
 const [state, setState] = useState<{ for: Performance | null; daily: DailyValues | null; incomplete: boolean }>({ for: null, ...NONE });
 const requested = useRef<Performance | null>(null);
 const wanted = !!performance && performance.dates.length > 0;
 useEffect(() => {
  if (!performance || !wanted) { requested.current = null; return; }
  // Hidden or switched off: nothing is requested, and the next visit (or switching on) starts a new request.
  if (!active || !enabled) {
   requested.current = null;
   // Left the tab or switched off: what was loaded is dropped, so the next visit (or switching on) shows the loading state
   // with the purchase-price chart until the new answer arrives, never the old daily chart.
   setState(current => current.for === null ? current : { for: null, ...NONE });
   return;
  }
  if (requested.current === performance) return;
  requested.current = performance;
  const abort = new AbortController();
  let done = false;
  api<unknown>(`/api/portfolios/${id}/daily-values`, { signal: abort.signal }).then(raw => {
   done = true;
   if (abort.signal.aborted) return;
   const daily = parseDailyValues(raw);
   setState({ for: performance, daily, incomplete: !daily || !!daily.warning });
  }).catch(() => {
   done = true;
   if (!abort.signal.aborted) setState({ for: performance, daily: null, incomplete: true });
  });
  return () => {
   // Left the Dashboard (or switched off) before the answer came: ask again on the next visit.
   if (!done) { abort.abort(); if (requested.current === performance) requested.current = null; }
  };
 }, [id, performance, wanted, active, enabled]);
 const mine = performance && state.for === performance ? state : { for: null, ...NONE };
 const status: DailyStatus = !enabled || !wanted ? "off" : mine.for === null ? "loading" : mine.daily ? "ready" : "failed";
 return { daily: enabled ? mine.daily : null, incomplete: enabled && mine.for !== null && mine.incomplete, status };
}
