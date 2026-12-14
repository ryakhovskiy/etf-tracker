"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { Performance } from "../lib/transactions";

/**
 * The position selection shared by the Dashboard's chart, figures, tiles and transaction table.
 * `hiddenIds` are the positions switched off in the chart legend. When any is hidden, the totals
 * for the remaining positions come from `GET /performance?instrumentIds=…`; if that request fails,
 * the selection falls back to the last one that was applied, and every consumer follows.
 */
export function useInstrumentSelection(id: string, performance: Performance | null) {
 const [hiddenIds, setHiddenIds] = useState<number[]>([]);
 const [filtered, setFiltered] = useState<Performance | null>(null);
 const [loading, setLoading] = useState(false);
 const [error, setError] = useState("");
 const appliedHidden = useRef<number[]>([]);
 const series = performance?.series ?? [];
 const selected = series.filter(item => !hiddenIds.includes(item.instrumentId));
 const selectedIds = selected.map(item => item.instrumentId).join(",");
 const allShown = selected.length === series.length;
 useEffect(() => {
  if (!performance || allShown) {
   setFiltered(null);
   setLoading(false);
   appliedHidden.current = [];
   return;
  }
  const abort = new AbortController();
  setLoading(true);
  api<Performance>(`/api/portfolios/${id}/performance?instrumentIds=${selectedIds}`, { signal: abort.signal }).then(next => {
   if (abort.signal.aborted) return;
   setFiltered(next);
   appliedHidden.current = [...hiddenIds];
  }).catch(e => {
   if (abort.signal.aborted) return;
   setError(`Could not update the chart selection. ${(e as Error).message}`);
   setHiddenIds(appliedHidden.current);
  }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
  return () => abort.abort();
 }, [id, performance, selectedIds, allShown]);
 const toggle = useCallback((instrumentId: number) => {
  setError("");
  setHiddenIds(current => current.includes(instrumentId) ? current.filter(value => value !== instrumentId) : [...current, instrumentId]);
 }, []);
 const showAll = useCallback(() => { setError(""); setHiddenIds([]); }, []);
 return {
  hiddenIds,
  /** Selected positions in legend order. */
  selected,
  allShown,
  /** `null` while all positions are shown, otherwise the comma-separated ids (empty when none). */
  filterIds: allShown ? null : selectedIds,
  displayed: !performance ? null : allShown ? performance : filtered ?? performance,
  loading,
  error,
  toggle,
  showAll,
 };
}

export type InstrumentSelection = ReturnType<typeof useInstrumentSelection>;
