"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, Portfolio } from "../lib/api";
import type { PortfolioSummary } from "../lib/portfolio-summary";
import { Favorites } from "./favorites";
import { Modal } from "./modal";
import { IconPlus } from "./icons";
import { MetricsSkeleton, PortfolioMetrics } from "./portfolio-metrics";
import { SortableGrid, useSortableCell, useSortableList } from "./sortable";
import { FavoritesRefresh, SummaryStrip } from "./summary-strip";
import { usePortfolioSummaries } from "./use-portfolio-summaries";

type PortfoliosResponse = { portfolios: Portfolio[]; limit: number };

export function Portfolios() {
  const router = useRouter();
  const [data, setData] = useState<PortfoliosResponse | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Portfolio | "create" | null>(null);
  const [deleting, setDeleting] = useState<Portfolio | null>(null);
  const [busy, setBusy] = useState(false);
  const [favoriteCount, setFavoriteCount] = useState(0);
  const [favoritesKey, setFavoritesKey] = useState(0);
  // Favorites are priced by the refresh too, so a workspace with only favorites (no portfolio) keeps its refresh path.
  const summaries = usePortfolioSummaries(!!data && (data.portfolios.length > 0 || favoriteCount > 0));
  const sort = useSortableList<Portfolio>({
    items: data?.portfolios ?? null, getId: p => p.id, noun: "portfolio", nameOf: p => p.name,
    setItems: portfolios => setData(d => d && { ...d, portfolios }),
    save: async ids => {
      const saved = await api<PortfoliosResponse | undefined>("/api/portfolios/order", { method: "PUT", body: JSON.stringify({ portfolioIds: ids }) });
      if (Array.isArray(saved?.portfolios)) setData(d => ({ portfolios: saved.portfolios, limit: saved.limit ?? d?.limit ?? 0 }));
    },
    staleCode: "PORTFOLIOS_STALE", staleNotice: "Your portfolios changed elsewhere. They were reloaded.", setError, reload: () => load(),
  });
  const { guardedLoad } = sort;
  const load: () => Promise<boolean> = useCallback(() => guardedLoad(() => api<PortfoliosResponse>("/api/portfolios"), setData, e => setError(e.message)), [guardedLoad]);
  useEffect(() => { void load(); }, [load]);
  const summaryOf = (id: number) => summaries.data?.summaries.find(row => row.portfolioId === id);
  const remove = async () => {
    if (!deleting) return;
    setBusy(true); setError("");
    try { await api(`/api/portfolios/${deleting.id}`, { method: "DELETE" }); setDeleting(null); await load(); setFavoritesKey(k => k + 1); void summaries.retry(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="portfolios">
    {error && <p className="error" role="alert">{error}</p>}
    {sort.notice && <p className="muted" role="status" data-testid="portfolios-notice">{sort.notice}</p>}
    {!data ? <p role="status">{error ? "Portfolios could not be loaded." : "Loading portfolios…"}</p> : <>
      {data.portfolios.length === 0 ? <><div className="portfolio-empty tile"><div className="empty-mark" aria-hidden="true"><IconPlus size={26} /></div><h1>Your portfolios</h1><p className="muted">Create a portfolio to start selecting stocks and ETFs.</p><button className="primary" onClick={() => setEditing("create")}>Create portfolio</button></div>{favoriteCount > 0 && <FavoritesRefresh data={summaries.data} updating={summaries.updating} progress={summaries.progress} notice={summaries.notice} onRefresh={() => void summaries.refresh()} />}<Favorites updating={summaries.updating} reloadKey={favoritesKey} onCountChange={setFavoriteCount} /></> : <>
        <div className="section-heading"><div><p className="eyebrow">Your workspace</p><h1>Portfolios</h1><p className="muted">{data.portfolios.length} / {data.limit} portfolios</p></div><button className="primary" disabled={data.portfolios.length >= data.limit} onClick={() => setEditing("create")}>Create portfolio</button></div>
        {data.portfolios.length >= data.limit && <p className="hint">Portfolio limit reached. Delete a portfolio to create another.</p>}
        <SummaryStrip hasFavorites={favoriteCount > 0} data={summaries.data} loading={summaries.loading} failed={summaries.failed} updating={summaries.updating} progress={summaries.progress} notice={summaries.notice} onRefresh={() => void summaries.refresh()} onRetry={() => void summaries.retry()} />
        <SortableGrid id="portfolios-dnd" sort={sort} ids={data.portfolios.map(p => p.id)} className="portfolio-grid" busy={summaries.loading || summaries.updating || sort.saving}
          overlay={sort.active && <div className="portfolio-card tile is-lifted" aria-hidden="true"><CardBody portfolio={sort.active} summary={summaryOf(sort.active.id)} loading={summaries.loading} updating={summaries.updating} /><CardActions portfolio={sort.active} inert /></div>}>
          {data.portfolios.map(p => <PortfolioCard key={p.id} portfolio={p} summary={summaryOf(p.id)} loading={summaries.loading} updating={summaries.updating} disabled={sort.saving || data.portfolios.length < 2} justDragged={sort.justDragged} onRename={() => setEditing(p)} onDelete={() => setDeleting(p)} />)}
        </SortableGrid>
        <Favorites updating={summaries.updating} reloadKey={favoritesKey} onCountChange={setFavoriteCount} />
      </>}
    </>}
    {editing && <NameDialog portfolio={editing} close={() => setEditing(null)} saved={async p => { const create = editing === "create"; setEditing(null); if (create) router.push(`/portfolios/${p.id}`); else await load(); }} />}
    {deleting && <Modal title="Delete portfolio" close={() => { if (!busy) setDeleting(null); }}><p>Delete “{deleting.name}”? All items and transactions in this portfolio will be deleted.</p><div className="dialog-actions"><button disabled={busy} onClick={() => setDeleting(null)}>Cancel</button><button className="danger" disabled={busy} onClick={remove}>{busy ? "Deleting…" : "Delete portfolio"}</button></div></Modal>}
  </section>;
}

type CardProps = { portfolio: Portfolio; summary: PortfolioSummary | undefined; loading: boolean; updating: boolean };

/** Name, item count and metrics. In the card the link area (stretched over the whole card) starts a drag. */
function CardBody({ portfolio: p, summary, loading, updating, link, sortable }: CardProps & { link?: ReturnType<typeof useSortableCell>["activator"]; sortable?: boolean }) {
  const face = <><span className="portfolio-card-mark" aria-hidden="true">{p.name.trim().charAt(0).toUpperCase() || "#"}</span><strong>{p.name}</strong><span className="muted">{p.itemCount} {p.itemCount === 1 ? "item" : "items"}</span></>;
  return <>
    {link ? <Link {...link} href={`/portfolios/${p.id}`} className={`portfolio-card-link${sortable ? " is-sortable" : ""}`}>{face}</Link> : <div className="portfolio-card-link">{face}</div>}
    {summary ? <PortfolioMetrics summary={summary} updating={updating} /> : loading ? <MetricsSkeleton /> : null}
  </>;
}

/** Rename and Delete are ordinary buttons: they are not drag activators. `inert` is the lifted copy. */
function CardActions({ portfolio: p, inert, onRename, onDelete }: { portfolio: Portfolio; inert?: boolean; onRename?: () => void; onDelete?: () => void }) {
  return <div className="row-actions"><button tabIndex={inert ? -1 : undefined} onClick={onRename}>Rename<span className="sr-only"> {p.name}</span></button><button tabIndex={inert ? -1 : undefined} onClick={onDelete}>Delete<span className="sr-only"> {p.name}</span></button></div>;
}

function PortfolioCard({ portfolio, disabled, justDragged, onRename, onDelete, ...rest }: CardProps & { disabled: boolean; justDragged: { current: boolean }; onRename: () => void; onDelete: () => void }) {
  const { cell, activator, isDragging, sortable } = useSortableCell(portfolio.id, disabled, justDragged);
  return <li ref={cell.ref} style={cell.style} className={`portfolio-card tile tile-interactive${isDragging ? " is-placeholder" : ""}`} data-testid="portfolio-card" data-portfolio-id={portfolio.id}>
    <CardBody portfolio={portfolio} link={activator} sortable={sortable} {...rest} />
    <CardActions portfolio={portfolio} onRename={onRename} onDelete={onDelete} />
  </li>;
}

function NameDialog({ portfolio, close, saved }: { portfolio: Portfolio | "create"; close: () => void; saved: (p: Portfolio) => Promise<void> }) {
  const [name, setName] = useState(portfolio === "create" ? "" : portfolio.name);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try { const p = await api<Portfolio>(portfolio === "create" ? "/api/portfolios" : `/api/portfolios/${portfolio.id}`, { method: portfolio === "create" ? "POST" : "PATCH", body: JSON.stringify({ name }) }); await saved(p); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <Modal title={portfolio === "create" ? "Create portfolio" : "Rename portfolio"} close={() => { if (!busy) close(); }}><form onSubmit={submit}><label htmlFor="portfolio-name">Name</label><input id="portfolio-name" autoFocus maxLength={100} value={name} onChange={e => setName(e.target.value)} required />{error && <p className="error" role="alert">{error}</p>}<div className="dialog-actions"><button type="button" disabled={busy} onClick={close}>Cancel</button><button className="primary" disabled={busy || !name.trim()}>{busy ? "Saving…" : "Save"}</button></div></form></Modal>;
}
