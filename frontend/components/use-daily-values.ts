"use client";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { parseDailyValues, type DailyValues, type Performance } from "../lib/transactions";

/**
 * The daily market values behind the dashboard chart's last segment, loaded separately from the
 * performance so the figures never wait for Yahoo. Requested once per loaded performance (a new
 * performance means a transaction or a price fetch changed something) and only when the chart has a
 * current-value point. Until it arrives, or when it fails, the chart draws without it; `incomplete`
 * is then true after a failure, a malformed response or a `warning`.
 */
export function useDailyValues(id: string, performance: Performance | null) {
 const [state, setState] = useState<{ daily: DailyValues | null; incomplete: boolean }>({ daily: null, incomplete: false });
 const wanted = !!performance?.current?.chartPoint && performance.dates.length > 0;
 useEffect(() => {
  // Values of an earlier performance (other units) must never be drawn with a newer one.
  setState({ daily: null, incomplete: false });
  if (!wanted) return;
  const abort = new AbortController();
  api<unknown>(`/api/portfolios/${id}/daily-values`, { signal: abort.signal }).then(raw => {
   if (abort.signal.aborted) return;
   const daily = parseDailyValues(raw);
   setState({ daily, incomplete: !daily || !!daily.warning });
  }).catch(() => {
   if (!abort.signal.aborted) setState({ daily: null, incomplete: true });
  });
  return () => abort.abort();
 }, [id, performance, wanted]);
 return state;
}
