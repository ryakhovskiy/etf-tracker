"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { dateLabel } from "../lib/performance";
import { sourceLabel, type SummaryAsOf } from "../lib/portfolio-summary";
import { FAVORITES_CHANGED, favoriteChange, favoriteIds, favoriteLabel, favoritePrice, favoritesAsOf, reorderFavorites, type Favorite, type FavoritesResponse } from "../lib/favorites";
import { timeLabel } from "./portfolio-metrics";
import { SortableGrid, reorderInstructions, useSortableCell, useSortableList } from "./sortable";

export const REORDER_INSTRUCTIONS = reorderInstructions("favorite");

/** "as of 14:32 · Yahoo real-time · fetched 14:33" */
function asOfLabel({ asOf, fetchedAt }: { asOf: SummaryAsOf; fetchedAt: string }) {
  const when = asOf.quoteTime ? timeLabel(asOf.quoteTime) : dateLabel(asOf.quoteDate);
  const source = sourceLabel(asOf);
  return `as of ${when}${source ? ` · ${source}` : ""} · fetched ${timeLabel(fetchedAt)}`;
}

function TileBody({ favorite }: { favorite: Favorite }) {
  const change = favoriteChange(favorite.change);
  return <>
    <span className="favorite-name" data-testid="favorite-name" title={favorite.name}>{favorite.name}</span>
    <span className="favorite-price num" data-testid="favorite-price">{favoritePrice(favorite.priceEur)}</span>
    <span className={`favorite-change num performance-${change.tone}`} data-testid="favorite-change">
      {favorite.change && <span className="sr-only">Change vs previous close: </span>}{change.text}
    </span>
  </>;
}

function SortableTile({ favorite, disabled, justDragged }: { favorite: Favorite; disabled: boolean; justDragged: { current: boolean } }) {
  const { cell, activator, isDragging } = useSortableCell(favorite.instrumentId, disabled, justDragged);
  return <li ref={cell.ref} className="favorite-cell" style={cell.style}>
    <Link {...activator} href={`/instruments/${favorite.instrumentId}`} prefetch={false}
      className={`favorite-tile tile${isDragging ? " is-placeholder" : ""}`} data-testid="favorite-tile" data-instrument-id={favorite.instrumentId}
      aria-label={favoriteLabel(favorite)}>
      <TileBody favorite={favorite} />
    </Link>
  </li>;
}

/**
 * The user's starred titles as compact tiles (name, price, change vs previous close), in the user's
 * order. Reorder by long-press and drag, or with the keyboard (Space, arrows, Space).
 * `updating` is the start page's price refresh: when it ends the tiles reload with the new prices.
 * `reloadKey` forces a reload (e.g. after a portfolio was deleted, which can drop favorites).
 */
export function Favorites({ updating, reloadKey = 0, onCountChange }: { updating: boolean; reloadKey?: number; onCountChange?: (count: number) => void }) {
  const [items, setItems] = useState<Favorite[] | null>(null);
  const [error, setError] = useState("");
  const notify = useRef(onCountChange); notify.current = onCountChange;
  const sort = useSortableList<Favorite>({
    items, getId: f => f.instrumentId, noun: "favorite", nameOf: f => f.name, setItems,
    renumber: moved => reorderFavorites(moved, favoriteIds(moved)),
    save: async ids => {
      const saved = await api<FavoritesResponse | undefined>("/api/favorites/order", { method: "PUT", body: JSON.stringify({ instrumentIds: ids }) });
      if (Array.isArray(saved?.favorites)) setItems(saved.favorites);
    },
    staleCode: "FAVORITES_STALE", staleNotice: "Your favorites changed elsewhere. They were reloaded.", setError, reload: () => load(),
  });
  const { guardedLoad, saving } = sort;

  /** Resolves true when the list on screen is the server's current one. */
  const load: () => Promise<boolean> = useCallback(() => guardedLoad(
    async () => {
      const next = await api<FavoritesResponse>("/api/favorites");
      if (!Array.isArray(next?.favorites)) throw new Error("Unexpected favorites response");
      return next.favorites;
    },
    next => { setItems(next); setError(""); },
    e => setError(`Could not load favorites. ${e.message}`),
  ), [guardedLoad]);

  useEffect(() => { void load(); }, [load, reloadKey]);
  // The header search stars titles from any page: reload the tiles when it does.
  useEffect(() => {
    const reload = () => { void load(); };
    window.addEventListener(FAVORITES_CHANGED, reload);
    return () => window.removeEventListener(FAVORITES_CHANGED, reload);
  }, [load]);
  const wasUpdating = useRef(updating);
  useEffect(() => { if (wasUpdating.current && !updating) void load(); wasUpdating.current = updating; }, [updating, load]);
  useEffect(() => { if (items) notify.current?.(items.length); }, [items]);

  const asOf = items ? favoritesAsOf(items) : null;
  return <section className="favorites" data-testid="favorites" aria-labelledby="favorites-title">
    <div className="favorites-head">
      <h2 id="favorites-title">Favorites</h2>
      {asOf && <span className="favorites-asof muted" data-testid="favorites-asof">{asOfLabel(asOf)}</span>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {sort.notice && <p className="muted" role="status" data-testid="favorites-notice">{sort.notice}</p>}
    {items === null ? (!error && <p className="muted" role="status">Loading favorites…</p>)
      : items.length === 0 ? <p className="favorites-empty muted" data-testid="favorites-empty">No favorites yet. Search for a title in the top bar and star it.</p>
      : <SortableGrid id="favorites-dnd" sort={sort} ids={favoriteIds(items)} className="favorites-grid" testId="favorites-list" busy={saving || updating}
          overlay={sort.active && <div className="favorite-tile tile is-lifted" aria-hidden="true"><TileBody favorite={sort.active} /></div>}>
          {items.map(favorite => <SortableTile key={favorite.instrumentId} favorite={favorite} disabled={saving} justDragged={sort.justDragged} />)}
        </SortableGrid>}
  </section>;
}
