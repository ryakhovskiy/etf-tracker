"use client";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { api, APIError, type Instrument } from "../lib/api";
import { announceFavoritesChanged } from "../lib/favorites";
import { providerName, useInstrumentSearch, type SearchRow } from "../lib/instrument-search";
import { Highlight, rowMeta, scrollRowIntoView, SearchIcon, Spinner } from "./search-bits";
import { StarToggle } from "./star-toggle";

/**
 * Search for any stock or ETF from the top bar, on every page. Each result opens the title's page;
 * its star adds or removes it from the favorites (the title does not have to be in a portfolio).
 *
 * Accessibility (WAI-ARIA APG combobox with a grid popup): the input is a combobox (`aria-haspopup="grid"`) and the
 * results are a grid, not a listbox, because every row holds a real star button and options may not contain
 * interactive content. Rows have two cells: the title (opens the page) and the star. Focus stays in the input;
 * Up/Down move the active row (`aria-activedescendant`), Enter opens it, Right moves the focus onto its star
 * (Enter/Space toggle it, Left/Up/Down/typing return to the input), Escape closes from anywhere inside and returns
 * the focus to the input. Stars are not tab stops. On phones (≤ 640px) a search button opens the field.
 */
export function HeaderSearch() {
  const router = useRouter();
  const search = useInstrumentSearch();
  const { query, normalized, enough, sections, flat, loading, onlineLoading, searchError, onlineError, warnings, online, lastOnline, canOfferAV } = search;
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const skipFocusOpen = useRef(false);
  // Set when the phone field is closed by the user: the toggle gets the focus once it is visible again.
  const restoreToggleFocus = useRef(false);
  // Where the caret goes once a text edit made from a star has rendered.
  const caret = useRef<number | null>(null);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const starring = useRef(new Set<string>());
  const creating = useRef(new Map<string, Promise<Instrument>>());
  const uid = useId();
  const listId = `${uid}-results`, fieldId = `${uid}-field`;
  const rowId = (row: SearchRow) => `${uid}-row-${row.key}`;
  const starId = (row: SearchRow) => `${rowId(row)}-star`;

  useEffect(() => {
    const outside = (e: PointerEvent) => { if (!wrapper.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);
  useEffect(() => {
    if (expanded) input.current?.focus();
    // The toggle is display:none while the field is open, so it can only take the focus after the collapse rendered.
    else if (restoreToggleFocus.current) { restoreToggleFocus.current = false; toggle.current?.focus(); }
  }, [expanded]);
  useEffect(() => {
    if (caret.current === null) return;
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [query]);

  const changeQuery = (value: string) => {
    search.setQuery(value);
    setActiveKey(null); setError(""); setOpen(search.isEnough(value));
  };
  /** Enter and the Alpha Vantage button: run the online search at once. */
  const searchNow = (provider: "default" | "av" = "default") => {
    if (!enough) return;
    setOpen(true); setActiveKey(null);
    void search.searchOnline(provider);
  };
  const dismiss = () => { setOpen(false); setActiveKey(null); };
  /** Done with the search (a title was opened, or the phone field was closed): back to an empty, closed box. */
  const finish = () => { changeQuery(""); setOpen(false); setExpanded(false); };

  /** The instrument's id, creating it from the online row first when it is not stored yet (once per row). */
  const ensureId = async (row: SearchRow): Promise<number> => {
    if (row.id > 0) return row.id;
    let request = creating.current.get(row.key);
    if (!request) {
      request = api<Instrument>("/api/instruments", { method: "POST", body: JSON.stringify(row.online) });
      creating.current.set(row.key, request);
    }
    try {
      const saved = await request;
      // Keep what the row shows (its star, its online details); only the identity becomes the stored one.
      search.updateRow(row.key, r => ({ ...r, id: saved.id, type: saved.type, isin: saved.isin || r.isin, ticker: saved.ticker || r.ticker }));
      return saved.id;
    } catch (e) { creating.current.delete(row.key); throw e; }
  };

  const openRow = async (row: SearchRow) => {
    if (opening) return;
    setOpening(true); setError("");
    try {
      const id = await ensureId(row);
      router.push(`/instruments/${id}`);
      finish();
    } catch (e) { setError(`Could not open ${row.name}. ${(e as Error).message}`); }
    finally { setOpening(false); }
  };

  const toggleStar = async (row: SearchRow) => {
    if (starring.current.has(row.key)) return;
    starring.current.add(row.key);
    const next = !row.favorite;
    search.updateRow(row.key, r => ({ ...r, favorite: next }));
    setError("");
    try {
      const id = await ensureId(row);
      await api(`/api/favorites/${id}`, { method: next ? "PUT" : "DELETE" });
      announceFavoritesChanged();
    } catch (e) {
      // Un-starring something that is already gone is the state the user asked for.
      if (!next && (e as APIError).status === 404) announceFavoritesChanged();
      else {
        search.updateRow(row.key, r => ({ ...r, favorite: !next }));
        setError(`Could not ${next ? "add" : "remove"} ${row.name} ${next ? "to" : "from"} favorites. ${(e as Error).message}`);
      }
    } finally { starring.current.delete(row.key); }
  };

  const showPanel = open && enough;
  const resultCount = flat.length;
  const nothing = !loading && !onlineLoading && !searchError && !onlineError && resultCount === 0;
  const announcement = !showPanel || loading || onlineLoading ? "" : searchError || onlineError ? "Search failed" : `${resultCount} ${resultCount === 1 ? "result" : "results"}`;
  // The active row is tracked by key, so rows arriving later (the online answer) never move it.
  const activeRow = activeKey === null ? undefined : flat.find(r => r.row.key === activeKey);

  /** Escape, from the input or from anything inside the box (a star, Retry): close the results, then the phone field, and put the focus back. */
  const onEscape = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape") return;
    if (showPanel) {
      e.preventDefault(); dismiss();
      // The focus returns to the input without reopening the results.
      skipFocusOpen.current = true; input.current?.focus(); skipFocusOpen.current = false;
    } else if (expanded) { e.preventDefault(); restoreToggleFocus.current = true; setExpanded(false); }
  };
  // Arrowing past the visible rows scrolls the results, so Enter never opens a title that is out of sight.
  useEffect(() => {
    if (showPanel && activeRow) scrollRowIntoView(results.current, document.getElementById(rowId(activeRow.row)));
    // Rows arriving above the active one (a slow local answer after the online one) move it too, so the count is a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, showPanel, flat.length]);
  const focusInput = () => { skipFocusOpen.current = true; input.current?.focus(); skipFocusOpen.current = false; };
  const moveRow = (direction: 1 | -1) => {
    if (!flat.length) return;
    const position = flat.findIndex(r => r.row.key === activeKey);
    setActiveKey(flat[(position < 0 ? (direction === 1 ? 0 : flat.length - 1) : (position + direction + flat.length) % flat.length)].row.key);
  };
  /**
   * The input drives the results and keeps the focus: Up/Down move the active row, Enter opens it, and Right
   * (caret at the end of the text) moves the focus onto its star.
   */
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(enough); moveRow(e.key === "ArrowDown" ? 1 : -1); return; }
    if (e.key === "ArrowRight" && showPanel && activeRow && e.currentTarget.selectionStart === query.length && e.currentTarget.selectionEnd === query.length) {
      const star = wrapper.current?.querySelector<HTMLElement>(`[id="${starId(activeRow.row)}"]`);
      if (star) { e.preventDefault(); star.focus(); }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (showPanel && activeRow) void openRow(activeRow.row); else searchNow();
    }
  };
  /**
   * With the focus on a star: Enter and Space press it natively (toggling, never opening the title), Left and
   * Up/Down go back to the input (and move the row), and typing continues in the input.
   */
  const onStarKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowLeft") { e.preventDefault(); focusInput(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); focusInput(); moveRow(e.key === "ArrowDown" ? 1 : -1); }
    else if (e.key === "Backspace" || e.key === "Delete" || (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey)) editFromStar(e);
  };
  /** The key was pressed on the star, so it is applied to the input's text (at its caret or selection) here, and the focus goes back. */
  const editFromStar = (e: React.KeyboardEvent) => {
    const el = input.current;
    if (!el) return;
    const start = el.selectionStart ?? query.length, end = el.selectionEnd ?? start;
    let from = start, to = end, insert = "";
    if (e.key === "Backspace") { if (start === end) from = Math.max(0, start - 1); }
    else if (e.key === "Delete") { if (start === end) to = Math.min(query.length, end + 1); }
    else insert = e.key;
    e.preventDefault();
    caret.current = from + insert.length;
    focusInput();
    changeQuery(query.slice(0, from) + insert + query.slice(to));
  };
  // Focus leaving the whole box closes the results; the text stays.
  const onBlur = (e: React.FocusEvent) => { if (!wrapper.current?.contains(e.relatedTarget as Node | null)) setOpen(false); };

  return <div className={`header-search${expanded ? " is-expanded" : ""}`} ref={wrapper} data-testid="header-search" onBlur={onBlur} onKeyDown={onEscape}>
    <button type="button" ref={toggle} className="header-search-toggle ghost icon-button" data-testid="header-search-toggle" aria-label="Search stocks and ETFs" aria-expanded={expanded} aria-controls={fieldId}
      onClick={() => setExpanded(true)}><SearchIcon size={20} /></button>
    <div className="header-search-field" id={fieldId}>
      <div className="search-field">
        <SearchIcon />
        <input ref={input} type="text" role="combobox" data-testid="header-search-input" aria-label="Search stocks and ETFs" aria-autocomplete="list" aria-haspopup="grid" aria-expanded={showPanel} aria-controls={listId}
          aria-activedescendant={showPanel && activeRow ? rowId(activeRow.row) : undefined} autoComplete="off" enterKeyHint="search" placeholder="Search name, ticker, ISIN or WKN" value={query}
          onChange={e => changeQuery(e.target.value)} onFocus={() => { if (enough && !skipFocusOpen.current) setOpen(true); }} onKeyDown={onKeyDown} />
        {onlineLoading ? <span className="header-search-busy" role="img" aria-label="Searching online"><Spinner /></span>
          : query && <button type="button" className="clear-button" aria-label="Clear search" onClick={() => { changeQuery(""); input.current?.focus(); }}>×</button>}
      </div>
      <button type="button" className="header-search-close ghost" data-testid="header-search-close" onClick={() => { restoreToggleFocus.current = true; finish(); }}>Close</button>
    </div>
    <div className="sr-only" role="status" aria-live="polite">{announcement}</div>
    {showPanel && <div className="search-dropdown header-search-dropdown" data-testid="header-search-results" ref={results}
      // Keep the focus in the input when a row or a star is pressed, so the panel is not closed by the blur.
      onMouseDown={e => e.preventDefault()}>
      <div id={listId} role="grid" aria-label="Search results" aria-busy={loading || onlineLoading}>
        {sections.map(section => <div key={section.key} role="rowgroup" aria-labelledby={`${uid}-${section.key}`}>
          <div className="section-title" id={`${uid}-${section.key}`}>{section.title}</div>
          {warnings.length > 0 && section.key === "online" && <div className="banner" role="note">{warnings.join(" · ")}</div>}
          {section.rows.map(row => <div key={row.key} id={rowId(row)} role="row" aria-selected={activeKey === row.key} data-testid="header-search-row" data-instrument-id={row.id > 0 ? row.id : undefined}
            className={`option${activeKey === row.key ? " active" : ""}`} onClick={() => void openRow(row)}>
            <div role="gridcell" className="option-cell">
              <span className={`pill ${row.type === "ETF" ? "pill-etf" : "pill-stock"}`}>{row.type === "ETF" ? "ETF" : "Stock"}</span>
              <span className="option-main">
                <strong className="option-name"><Highlight text={row.name} query={normalized} /></strong>
                <span className="option-meta">{rowMeta(row, true)}</span>
              </span>
            </div>
            <div role="gridcell" className="option-side">
              {row.currency && <span className="chip">{row.currency}</span>}
              {/* The star never opens the title: its click stops here. */}
              <span className="option-star" onClick={e => e.stopPropagation()} onKeyDown={onStarKeyDown}>
                <StarToggle id={starId(row)} tabIndex={-1} name={row.name} on={!!row.favorite} onToggle={() => void toggleStar(row)} />
              </span>
            </div>
          </div>)}
        </div>)}
      </div>
      {error && <p className="error header-search-error" role="alert">{error}</p>}
      {(loading || onlineLoading) && <div className="skeleton" aria-hidden="true">{[0, 1].map(n => <div key={n} className="skeleton-row"><span /><span /></div>)}</div>}
      {(loading || onlineLoading) && <p className="sr-only" role="status">Searching…</p>}
      {searchError && !loading && <div className="state error-state" role="alert"><p>{searchError}</p><button type="button" onClick={search.retryLocal}>Retry</button></div>}
      {onlineError && !onlineLoading && <div className="state error-state" role="alert"><p>{onlineError}</p><button type="button" onClick={() => searchNow(lastOnline)}>Retry</button></div>}
      {warnings.length > 0 && !sections.some(s => s.key === "online") && !onlineLoading && <div className="banner" role="note">{warnings.join(" · ")}</div>}
      {nothing && <div className="state empty-state"><p role="status">No results for “{normalized}”</p>{!online && <small>Searching online…</small>}</div>}
      {canOfferAV && !onlineLoading && <div className="state"><button type="button" onClick={() => searchNow("av")}>Try Alpha Vantage (1 request)</button></div>}
      {(online?.provider === "EULERPOOL" || online?.provider === "YAHOO") && <div className="dropdown-footer">Data by {providerName(online.provider)}</div>}
    </div>}
  </div>;
}
