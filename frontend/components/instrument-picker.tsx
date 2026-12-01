"use client";

import { useEffect, useId, useRef, useState } from "react";
import { api, Instrument, PortfolioDetail } from "../lib/api";
import { providerName, useInstrumentSearch, type SearchRow } from "../lib/instrument-search";
import { EtfInfoButton, EtfInfoPanel } from "./etf-info";
import { usePortfolioUpdates } from "./portfolio-updates";
import { Highlight, rowMeta, scrollRowIntoView, SearchIcon, Spinner } from "./search-bits";

export function InstrumentPicker({ initial }: { initial: PortfolioDetail }) {
  const [portfolio, setPortfolio] = useState(initial);
  const { changed } = usePortfolioUpdates();
  useEffect(() => { setPortfolio(initial); }, [initial]);
  const search = useInstrumentSearch({ portfolioId: portfolio.id });
  const { query, normalized, enough, sections, flat, loading, onlineLoading, searchError, onlineError, warnings, online, lastOnline, canOfferAV } = search;
  const [selected, setSelected] = useState<Instrument[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dropdown = useRef<HTMLDivElement>(null);
  const [info, setInfo] = useState<{ id: number; name: string } | null>(null);
  const uid = useId();
  const listId = `${uid}-results`;

  useEffect(() => {
    const outside = (e: PointerEvent) => { if (!wrapper.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);

  const changeQuery = (value: string) => {
    search.setQuery(value);
    setActiveKey(null); setOpen(search.isEnough(value));
  };
  /** An explicit search (Enter, the Search or Alpha Vantage button): opens the panel and runs at once. */
  const searchNow = (provider: "default" | "av" = "default") => {
    if (!enough) return;
    setOpen(true); setActiveKey(null);
    void search.searchOnline(provider);
  };

  const matches = (a: SearchRow | Instrument, b: SearchRow | Instrument) => a.id === b.id || !!((a as SearchRow).online?.yahooSymbol && (a as SearchRow).online?.yahooSymbol === (b as SearchRow).online?.yahooSymbol) || !!(a.figi && a.figi === b.figi) || !!(a.isin && a.isin === b.isin) || !!(a.wkn && a.wkn === b.wkn) || !!((a as SearchRow).online?.avSymbol && (a as SearchRow).online?.avSymbol === (b as SearchRow).online?.avSymbol);
  const inPortfolio = (i: Instrument) => i.inPortfolio || portfolio.instrumentIds.includes(i.id);
  const disabled = (i: SearchRow) => inPortfolio(i) || selected.some(s => matches(s, i));
  const isSelected = (i: SearchRow) => selected.some(s => matches(s, i));
  const optionId = (section: string, row: SearchRow) => section === "local" ? `instrument-${row.id}` : `instrument-online-${row.id}`;

  const choose = async (i: SearchRow) => {
    if (disabled(i) || busy) return;
    setBusy(true); setError("");
    try {
      const saved = i.online ? await api<Instrument>("/api/instruments", { method: "POST", body: JSON.stringify(i.online) }) : i;
      setSelected(s => s.some(row => matches(row, saved)) ? s : [...s, saved]);
      search.updateRow(i.key, row => ({ ...saved, key: row.key, inPortfolio: i.inPortfolio }));
      setActiveKey(null); setToast("");
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const skipFocusOpen = useRef(false);
  // Closing returns focus to the input without reopening the panel.
  const close = () => { setOpen(false); setActiveKey(null); skipFocusOpen.current = true; input.current?.focus(); skipFocusOpen.current = false; };
  const current = portfolio.instrumentIds.length;
  const overflow = current + selected.length > portfolio.itemLimit;
  const add = async () => {
    setBusy(true); setError(""); setToast("");
    try {
      const result = await api<{ added: number[]; skipped: number[] }>(`/api/portfolios/${portfolio.id}/items`, { method: "POST", body: JSON.stringify({ instrumentIds: selected.map(i => i.id) }) });
      changed();
      // Reflect the committed response even if the follow-up refresh fails.
      setPortfolio(p => ({ ...p, instrumentIds: [...new Set([...p.instrumentIds, ...result.added, ...result.skipped])] }));
      setSelected([]); setToast(`${result.added.length} added`);
      const updated = await api<PortfolioDetail>(`/api/portfolios/${portfolio.id}`); setPortfolio(updated);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const showPanel = open && enough;
  const resultCount = flat.length;
  const nothing = !loading && !onlineLoading && !searchError && !onlineError && resultCount === 0;
  const announcement = !showPanel || loading || onlineLoading ? "" : searchError || onlineError ? "Search failed" : `${resultCount} ${resultCount === 1 ? "result" : "results"}`;
  // The active option is tracked by key, so rows arriving later (the online answer, a slow local one) never move it.
  const activeIndex = activeKey === null ? -1 : flat.findIndex(r => r.row.key === activeKey);
  const activeRow = activeIndex >= 0 ? flat[activeIndex] : undefined;

  // Arrowing past the visible options scrolls the dropdown (the focus stays in the input).
  useEffect(() => {
    if (showPanel && activeRow) scrollRowIntoView(dropdown.current, document.getElementById(optionId(activeRow.section, activeRow.row)));
    // Rows arriving above the active one (a slow local answer after the online one) move it too, so the count is a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, showPanel, flat.length]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { if (showPanel) { e.preventDefault(); close(); } return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); setOpen(enough);
      const available = flat.filter(r => !disabled(r.row));
      if (!available.length) return;
      const position = available.findIndex(r => r.row.key === activeKey);
      setActiveKey(available[(position + (e.key === "ArrowDown" ? 1 : position < 0 ? 0 : -1) + available.length) % available.length].row.key);
      return;
    }
    if ((e.key === "i" || e.key === "I") && e.altKey) {
      if (activeRow?.row.type === "ETF" && activeRow.row.id > 0) { e.preventDefault(); setInfo({ id: activeRow.row.id, name: activeRow.row.name }); }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (open && activeRow) void choose(activeRow.row); else searchNow();
    }
  };

  return <>
    <div className="search-picker" ref={wrapper}>
      <label htmlFor="instrument-search">Find stocks and ETFs</label>
      <div className="search-bar">
        <div className="search-field">
          <SearchIcon />
          <input ref={input} id="instrument-search" role="combobox" aria-autocomplete="list" aria-expanded={showPanel} aria-controls={listId} aria-keyshortcuts="Alt+I" aria-activedescendant={activeRow ? optionId(activeRow.section, activeRow.row) : undefined} autoComplete="off" placeholder="Name, ticker, ISIN or WKN" value={query} onChange={e => changeQuery(e.target.value)} onFocus={() => { if (enough && !skipFocusOpen.current) setOpen(true); }} onKeyDown={onKeyDown} />
          {query && <button type="button" className="clear-button" aria-label="Clear search" onClick={() => { changeQuery(""); input.current?.focus(); }}>×</button>}
        </div>
        <button type="button" className="search-button" aria-label="Search" disabled={!enough || busy} aria-busy={onlineLoading} onClick={() => searchNow()}>{onlineLoading ? <Spinner /> : <SearchIcon />}<span className="label">Search</span></button>
      </div>
      <div className="sr-only" role="status" aria-live="polite">{announcement}</div>
      {showPanel && <div className="search-dropdown" ref={dropdown}>
        <div id={listId} role="listbox" aria-label="Instrument results" aria-busy={loading || onlineLoading}>
          {sections.map(section => <div key={section.key} role="group" aria-labelledby={`${uid}-${section.key}`}>
            <div className="section-title" id={`${uid}-${section.key}`}>{section.title}</div>
            {warnings.length > 0 && section.key === "online" && <div className="banner" role="note">{warnings.join(" · ")}</div>}
            {section.rows.map(i => {
              const off = disabled(i);
              return <div key={optionId(section.key, i)} id={optionId(section.key, i)} role="option" aria-selected={isSelected(i)} aria-disabled={off || busy} className={`option ${off ? "disabled" : ""} ${activeKey === i.key ? "active" : ""}`} onClick={() => void choose(i)}>
                <span className={`pill ${i.type === "ETF" ? "pill-etf" : "pill-stock"}`}>{i.type === "ETF" ? "ETF" : "Stock"}</span>
                <span className="option-main">
                  <strong className="option-name"><Highlight text={i.name} query={normalized} /></strong>
                  <span className="option-meta">{rowMeta(i)}</span>
                </span>
                <span className="option-side">
                  {off && <span className="option-state">{inPortfolio(i) ? "✓ In portfolio" : "Selected"}</span>}
                  {i.currency && <span className="chip">{i.currency}</span>}
                  {/* Not a button: interactive children are not allowed inside a listbox. Keyboard users press Alt+I. */}
                  {i.type === "ETF" && i.id > 0 && <span className="info-button" aria-hidden="true" title="ETF profile (Alt+I)" onClick={e => { e.stopPropagation(); setInfo({ id: i.id, name: i.name }); }}>ⓘ</span>}
                </span>
              </div>;
            })}
          </div>)}
        </div>
        {(loading || onlineLoading) && <div className="skeleton" aria-hidden="true">{[0, 1, 2].map(n => <div key={n} className="skeleton-row"><span /><span /></div>)}</div>}
        {(loading || onlineLoading) && <p className="sr-only" role="status">Searching…</p>}
        {searchError && !loading && <div className="state error-state" role="alert"><p>{searchError}</p><button type="button" onClick={search.retryLocal}>Retry</button></div>}
        {onlineError && !onlineLoading && <div className="state error-state" role="alert"><p>{onlineError}</p><button type="button" disabled={busy} onClick={() => searchNow(lastOnline)}>Retry</button></div>}
        {warnings.length > 0 && !sections.some(s => s.key === "online") && !onlineLoading && <div className="banner" role="note">{warnings.join(" · ")}</div>}
        {nothing && <div className="state empty-state"><svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="m16.5 16.5 4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg><p role="status">No results for “{normalized}”</p>{!online && <small>Press Search to look online.</small>}</div>}
        {canOfferAV && !onlineLoading && <div className="state"><button type="button" disabled={busy || loading} onClick={() => searchNow("av")}>Try Alpha Vantage (1 request)</button></div>}
        {(online?.provider === "EULERPOOL" || online?.provider === "YAHOO") && <div className="dropdown-footer">Data by {providerName(online.provider)}</div>}
      </div>}
      {info && <EtfInfoPanel instrumentId={info.id} name={info.name} close={() => setInfo(null)} />}
    </div>
    <section className="selection"><h2>Selected</h2>{selected.length === 0 ? <p className="selection-empty">Search above to select stocks or ETFs.</p> : <ul className="selected-tiles">{selected.map(i => <li key={i.id} className="selected-tile tile" data-testid="selected-instrument" aria-label={`${i.ticker} ${i.name}`}><div className="selected-main"><div className="selected-title"><strong className="item-ticker">{i.ticker}</strong><span className="badge">{i.type}</span>{i.type === "ETF" && <EtfInfoButton instrumentId={i.id} name={i.name} />}</div><span className="item-name">{i.name}</span><span className="muted selected-ids num">ISIN {i.isin || "—"} · WKN {i.wkn ?? "—"}</span></div><button aria-label={`Remove ${i.ticker} from selection`} className="ghost icon-button" disabled={busy} onClick={() => setSelected(s => s.filter(row => row.id !== i.id))}>×</button></li>)}</ul>}</section>
    <div className="add-controls"><p className="muted">{current} / {portfolio.itemLimit} items | {selected.length} selected</p>{overflow && <p className="hint">Only {Math.max(0, portfolio.itemLimit - current)} more items fit in this portfolio. Remove some from the selection.</p>}{error && <p className="error" role="alert">{error}</p>}<button className="primary" disabled={!selected.length || busy || overflow || selected.length > 30} onClick={add}>{busy ? "Adding…" : "Add to portfolio"}</button>{toast && <p className="toast" role="status">{toast}</p>}</div>
  </>;
}
