"use client";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { Performance, TransactionPage, TransactionRow } from "../lib/transactions";
import { Modal } from "./modal";
import { usePortfolioUpdates } from "./portfolio-updates";
import {PageSize,useTableColumns} from "./table-controls";
import { TransactionGroups, groupLines } from "./transaction-groups";
import { PerformanceOverview } from "./performance-overview";
import { useInstrumentSelection } from "./use-instrument-selection";
import { useDailyPricesSwitch, useDailyValues } from "./use-daily-values";
import { dateLabel } from "../lib/performance";
export { HoldingsChart, instrumentColor } from "./holdings-chart";

const NO_SELECTION_MESSAGE = "No positions selected. Use the legend to show a position.";
const EMPTY_PAGE: TransactionPage = { lines: [], total: 0, page: 1, groups: {} };

/** Lines of a transaction that the delete would remove but the filter hides. Pages split by line, so this uses the group summary, never the rows on the page. */
export function hiddenLineCount(summary: { allLines: number; totalLines: number } | undefined) {
 const hidden = summary ? summary.allLines - summary.totalLines : 0;
 return Number.isFinite(hidden) && hidden > 0 ? hidden : 0;
}

export function Dashboard({id}:{id:string}){
 const [pageSize,setPageSize]=useState(50);
 const fieldLabels=["Date","Ticker","Name","Quantity","Price €","Amount €","Performance","Source"];
 const columns=useTableColumns(fieldLabels);
 const {revision,changed,activeTab}=usePortfolioUpdates();
 const baseVersion=useRef(0);
 const transactionVersion=useRef(0);
 const [performance,setPerformance]=useState<Performance|null>(null);const [items,setItems]=useState<number|null>(null);const [transactions,setTransactions]=useState<TransactionPage|null>(null);
 const selection=useInstrumentSelection(id,performance);
 const [dailyOn,setDailyOn]=useDailyPricesSwitch();
 const dailyValues=useDailyValues(id,performance,activeTab==="dashboard",dailyOn);
 // One stable object, so the memoized chart only redraws when the switch or the daily data change.
 const dailyPrices=useMemo(()=>({on:dailyOn,onChange:setDailyOn,values:dailyValues.daily,status:dailyValues.status,incomplete:dailyValues.incomplete}),[dailyOn,setDailyOn,dailyValues.daily,dailyValues.status,dailyValues.incomplete]);
 const {filterIds,selected,allShown}=selection;
 const noneSelected=filterIds==="";
 // The page belongs to the selection it was chosen under. Every selection change, including a revert, starts at page 1 for good:
 // resetting while rendering (not in an effect) keeps it to one table request, and returning to an earlier selection cannot bring its old page back.
 const filterKey=filterIds??"all";
 const [pageState,setPageState]=useState({key:filterKey,page:1});
 if(pageState.key!==filterKey)setPageState({key:filterKey,page:1});
 const page=pageState.key===filterKey?pageState.page:1;
 const setPage=(value:number)=>setPageState({key:filterKey,page:value});
 // Each request owns its error, so one succeeding never hides the other's failure.
 const [baseError,setBaseError]=useState("");const [tableError,setTableError]=useState("");const [toast,setToast]=useState("");const [deleting,setDeleting]=useState<TransactionRow|null>(null);const [busy,setBusy]=useState(false);const [baseLoading,setBaseLoading]=useState(false);const [transactionsLoading,setTransactionsLoading]=useState(false);
 const loading=baseLoading||transactionsLoading;
 // The chart's figures and the item count; independent of the table's page and filter.
  const loadBase = async () => {
    const version = ++baseVersion.current;
    setBaseLoading(true);
    try {
      const [nextPerformance, portfolio] = await Promise.all([
        api<Performance>(`/api/portfolios/${id}/performance`),
        api<{ itemCount: number }>(`/api/portfolios/${id}`),
      ]);
      if (version !== baseVersion.current) return;
      setPerformance(nextPerformance);
      setItems(portfolio.itemCount);
      setBaseError("");
    } catch (e) {
      if (version === baseVersion.current) setBaseError((e as Error).message);
    } finally {
      if (version === baseVersion.current) setBaseLoading(false);
    }
  };
 // The table page for the current selection. A newer request, or a changed selection, makes an older response lose.
  const loadTransactions = async () => {
    const version = ++transactionVersion.current;
    if (noneSelected) {
      // Nothing is selected: the empty state is derived, so there is nothing to request.
      setTransactions(EMPTY_PAGE);
      setTableError("");
      setTransactionsLoading(false);
      return;
    }
    setTransactionsLoading(true);
    try {
      const filter = filterIds === null ? "" : `&instrumentIds=${filterIds}`;
      const next = await api<TransactionPage>(`/api/portfolios/${id}/transactions?pageSize=${pageSize}&page=${page}${filter}`);
      if (version !== transactionVersion.current) return;
      setTransactions(next);
      setTableError("");
    } catch (e) {
      if (version === transactionVersion.current) setTableError((e as Error).message);
    } finally {
      if (version === transactionVersion.current) setTransactionsLoading(false);
    }
  };
 useEffect(()=>{void loadBase();return()=>{baseVersion.current++;};},[id,revision]);
 useEffect(()=>{void loadTransactions();return()=>{transactionVersion.current++;};},[id,page,pageSize,revision,filterKey]);
 useEffect(()=>{if(activeTab==="dashboard"&&sessionStorage.getItem("transaction-committed")===id){setToast("Transaction committed successfully.");sessionStorage.removeItem("transaction-committed");}},[id,activeTab,revision]);
 // changed() bumps the revision, which reloads the figures and the table (one owner); stepping back a page rides on the same render.
  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api(`/api/portfolios/${id}/transactions/${deleting.transactionId}`, { method: "DELETE" });
      changed();
      setDeleting(null);
      const onlyThisTransactionOnPage = transactions?.lines.every(line => line.transactionId === deleting.transactionId);
      if (page > 1 && onlyThisTransactionOnPage) setPage(page - 1);
    } catch (e) {
      setTableError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
 const hiddenLines=deleting?hiddenLineCount(transactions?.groups?.[deleting.transactionId]):0;
 const pages=noneSelected||!transactions?1:Math.max(1,Math.ceil(transactions.total/pageSize));
  return (
    <section className="dashboard" aria-busy={loading}>
      {toast && <p className="toast" role="status">{toast}</p>}
      {baseError && <p className="error" role="alert">{baseError}</p>}
      {tableError && <p className="error" role="alert">{tableError}</p>}
      {!performance||!transactions||items===null ? <p>Loading dashboard…</p>
        : !items ? <p>No items yet. <Link href={`/portfolios/${id}/items`}>Manage items</Link></p>
        : !performance.dates.length ? <p>Commit a transaction to get started. <Link href={`/portfolios/${id}/transactions`}>Go to transactions</Link></p>
        : <>
          <PerformanceOverview id={id} performance={performance} selection={selection} reload={async () => changed()} dailyPrices={dailyPrices} />
          <h2>Transactions</h2>
          <div className="table-toolbar">
            <PageSize value={pageSize} disabled={loading || busy} onChange={value => { setPageSize(value); setPage(1); }} />
            {!allShown && <p className="transaction-filter" data-testid="transaction-filter-tickers">{noneSelected ? "No positions selected" : `Showing: ${selected.map(item => item.ticker).join(", ")}`}</p>}
            {columns.controls}
          </div>
          {noneSelected ? <p className="transaction-empty" role="status" data-testid="transaction-empty-selection">{NO_SELECTION_MESSAGE}</p> : <TransactionGroups
            groups={groupLines(transactions.lines)}
            summaries={transactions.groups}
            labels={fieldLabels}
            visible={columns.visible}
            disabled={busy || loading}
            onDelete={setDeleting}
          />}
          <div className="pagination">
            <button disabled={noneSelected || page === 1 || loading} onClick={() => setPage(page - 1)}>Previous</button>
            <span data-testid="transaction-pagination-label">Page {noneSelected ? 1 : page} of {pages}</span>
            <button disabled={noneSelected || page * pageSize >= transactions.total || loading} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        </>}
      {deleting && (
        <Modal title="Delete transaction" close={() => { if (!busy) setDeleting(null); }}>
          <p>Delete the entire transaction from {dateLabel(deleting.date)}? All its lines will be removed.</p>
          {hiddenLines > 0 && <p data-testid="transaction-delete-hidden-warning">This also deletes {hiddenLines} {hiddenLines === 1 ? "line" : "lines"} for positions not shown.</p>}
          <div className="dialog-actions">
            <button disabled={busy} onClick={() => setDeleting(null)}>Cancel</button>
            <button className="danger" disabled={busy} onClick={() => void remove()}>{busy ? "Deleting…" : "Delete transaction"}</button>
          </div>
        </Modal>
      )}
    </section>
  );
}
