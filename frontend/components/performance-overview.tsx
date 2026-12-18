"use client";
import { memo } from "react";
import type { DailyValues, Performance } from "../lib/transactions";
import { HoldingsChart } from "./holdings-chart";
import { HoldingTiles } from "./holding-tiles";
import { PerformanceFigures } from "./performance-figures";
import type { InstrumentSelection } from "./use-instrument-selection";

const MemoizedHoldingsChart = memo(HoldingsChart);

/** The chart, figures and tiles. The selection is owned by the Dashboard so the transaction table can follow it. */
export function PerformanceOverview({ id, performance, selection, reload, daily = null, dailyIncomplete = false }: { id: string; performance: Performance; selection: InstrumentSelection; reload: () => Promise<unknown>; daily?: DailyValues | null; dailyIncomplete?: boolean }) {
 const { hiddenIds, allShown, loading, error, toggle, showAll } = selection;
 const displayed = selection.displayed ?? performance;
 return <div className="performance-overview" aria-busy={loading}>
  <div className="performance-selection"><span>{performance.series.length - performance.series.filter(series => hiddenIds.includes(series.instrumentId)).length} of {performance.series.length} positions shown</span>
   {!allShown && <button type="button" onClick={showAll}>Show all</button>}
   {loading && <span role="status">Updating chart and totals…</span>}
  </div>
  {error && <p className="error" role="alert">{error}</p>}
  <PerformanceFigures id={id} performance={displayed} fetchPerformance={performance} reload={reload}/>
  <MemoizedHoldingsChart performance={displayed} instruments={performance.series} historyStart={performance.dates[0]} hiddenIds={hiddenIds} onToggleInstrument={toggle} daily={daily} dailyIncomplete={dailyIncomplete}/>
  <HoldingTiles performance={performance} hiddenIds={hiddenIds}/>
 </div>;
}
