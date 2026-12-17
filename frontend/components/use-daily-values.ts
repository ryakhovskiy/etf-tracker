"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { parseDailyValues, type DailyValues, type Performance } from "../lib/transactions";

const NONE = { daily: null, incomplete: false } as const;

/**
 * The daily market values behind the dashboard chart's last segment, loaded separately from the
 * performance so the figures never wait for Yahoo. Requested once per visit to the Dashboard tab
 * (the tabs stay mounted, and a hidden chart must not spend Yahoo quota; coming back asks again,
 * which also retries a failure) and for each newly loaded performance (a transaction or a price
 * fetch changed something). It is keyed on the unfiltered performance, so legend toggles never
 * request it, and it is wanted whenever that performance has a current block: a selection that
 * hides the positions with older quotes can have a current-value point even when the whole
 * portfolio has none. Until it arrives, or when it fails, the chart draws without it; `incomplete`
 * is then true after a failure, a malformed response or a `warning`. Values are only ever
 * returned for the performance they were loaded for.
 */
export function useDailyValues(id: string, performance: Performance | null, active: boolean) {
 const [state, setState] = useState<{ for: Performance | null; daily: DailyValues | null; incomplete: boolean }>({ for: null, ...NONE });
 const requested = useRef<Performance | null>(null);
 const wanted = !!performance?.current && performance.dates.length > 0;
 useEffect(() => {
  if (!performance || !wanted) { requested.current = null; return; }
  // Hidden: nothing is requested, and the next visit starts a new request.
  if (!active) { requested.current = null; return; }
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
   // Left the Dashboard before the answer came: ask again on the next visit.
   if (!done) { abort.abort(); if (requested.current === performance) requested.current = null; }
  };
 }, [id, performance, wanted, active]);
 return performance && state.for === performance ? state : { for: null, ...NONE };
}
