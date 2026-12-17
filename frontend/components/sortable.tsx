"use client";
/**
 * The long-press / keyboard reordering shared by the favorites tiles and the portfolio cards:
 * sensors, announcements, the stray-click guard after a drag, the optimistic save that reverts on
 * error, and the "changed elsewhere" (409) reload. A list supplies its items, how to save an order
 * and how to reload; the markup of a tile stays its own.
 */
import {
  DndContext, DragOverlay, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors,
  type Announcements, type DragEndEvent, type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useCallback, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { APIError } from "../lib/api";

/** Hold ~300 ms before a drag starts, so a normal swipe still scrolls the page. */
const ACTIVATION = { delay: 300, tolerance: 8 };

export const reorderInstructions = (noun: string) =>
  `To reorder, press Space to lift this ${noun}, use the arrow keys to move it, press Space to drop it or Escape to cancel.`;

export type SortableListOptions<T> = {
  /** The list on screen; null while it loads. */
  items: T[] | null;
  getId: (item: T) => number;
  /** Singular noun for announcements ("favorite", "portfolio"). */
  noun: string;
  nameOf: (item: T) => string;
  /** Puts the new order on screen (optimistically, and again to revert a failed save). */
  setItems: (items: T[]) => void;
  /** Optional: post-process the moved list, e.g. renumber positions. */
  renumber?: (moved: T[]) => T[];
  /** Sends the order to the server and shows the saved response; throws on failure. */
  save: (ids: number[]) => Promise<void>;
  /** API error code that means the list changed elsewhere. */
  staleCode: string;
  staleNotice: string;
  setError: (message: string) => void;
  /** Reloads the list from the server; resolves true when the list on screen is the server's. */
  reload: () => Promise<boolean>;
};

export function useSortableList<T>(options: SortableListOptions<T>) {
  const opts = useRef(options); opts.current = options;
  const [saving, setSaving] = useState(false);
  const [active, setActive] = useState<T | null>(null);
  const [notice, setNotice] = useState("");
  const version = useRef(0);
  const busy = useRef(false);
  const stale = useRef(false);
  const loading = useRef(0);
  // True from a pointer lift until just after the drop: the click that ends a long press is not a tap.
  const justDragged = useRef(false);
  const releaseClick = () => { window.setTimeout(() => { justDragged.current = false; }, 250); };

  /**
   * Fetch and apply a fresh list unless a drag or a save is in flight (reloaded afterwards instead)
   * or a newer load started. Resolves true when `apply` ran.
   */
  const guardedLoad = useCallback(async <R,>(fetcher: () => Promise<R>, apply: (next: R) => void, onError: (error: Error) => void): Promise<boolean> => {
    if (busy.current) { stale.current = true; return false; }
    const mine = ++version.current;
    loading.current++;
    try {
      const next = await fetcher();
      if (mine !== version.current || busy.current) { if (busy.current) stale.current = true; return false; }
      apply(next);
      return true;
    } catch (e) {
      if (mine === version.current) onError(e as Error);
      return false;
    } finally { loading.current--; }
  }, []);
  const settle = () => {
    busy.current = false; setSaving(false);
    if (stale.current) { stale.current = false; void opts.current.reload(); }
  };

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: ACTIVATION }),
    useSensor(TouchSensor, { activationConstraint: ACTIVATION }),
    // Enter opens the tile's page, so only Space lifts a tile (Space or Enter drops it).
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates, keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] } }),
  );

  const list = () => opts.current.items ?? [];
  const find = (id: unknown) => list().find(item => opts.current.getId(item) === id);
  const indexOf = (id: unknown) => list().findIndex(item => opts.current.getId(item) === id);
  const nameOf = (id: unknown) => { const item = find(id); return item ? opts.current.nameOf(item) : opts.current.noun; };
  const total = () => list().length;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${opts.current.noun} ${nameOf(active.id)}. Position ${indexOf(active.id) + 1} of ${total()}.`,
    // Over itself right after the lift: nothing moved yet, and a message here would replace "Picked up".
    onDragOver: ({ active, over }) => over && over.id !== active.id ? `Moved ${nameOf(active.id)} to position ${indexOf(over.id) + 1} of ${total()}.` : undefined,
    onDragEnd: ({ active, over }) => `Dropped ${nameOf(active.id)} at position ${(over ? indexOf(over.id) : indexOf(active.id)) + 1} of ${total()}.`,
    onDragCancel: () => "Reordering cancelled.",
  };

  const dragStart = ({ active: lifted, activatorEvent }: DragStartEvent) => {
    // Only a pointer drag ends in a stray click. A keyboard drop cancels its own Enter keydown, and a
    // later Enter must open the tile at once.
    justDragged.current = !(activatorEvent instanceof KeyboardEvent);
    busy.current = true;
    // A load still in flight holds a snapshot from before this drag: it must not land after the
    // save. Drop it (its failure too) and load again once the drag and the save are over.
    if (loading.current > 0) { version.current++; stale.current = true; }
    setActive(find(lifted.id) ?? null);
  };
  const dragEnd = async ({ active: lifted, over }: DragEndEvent) => {
    const o = opts.current;
    setActive(null); releaseClick();
    const before = o.items;
    const from = before ? indexOf(lifted.id) : -1;
    const to = before && over ? indexOf(over.id) : -1;
    if (!before || from < 0 || to < 0 || from === to) { settle(); return; }
    const moved = arrayMove(before, from, to);
    const optimistic = o.renumber ? o.renumber(moved) : moved;
    o.setItems(optimistic); setSaving(true); o.setError(""); setNotice("");
    let reload = false;
    try {
      await o.save(optimistic.map(o.getId));
    } catch (e) {
      // The rejected order never stays on screen: back to what was shown, then (on 409) to what the server has.
      o.setItems(before);
      if ((e as APIError).code === o.staleCode) reload = true;
      else o.setError(`Could not save the new order. ${(e as Error).message}`);
    } finally { settle(); }
    if (reload) {
      stale.current = false;
      // A failed reload sets its own error; the notice only claims what happened.
      setNotice(await o.reload() ? o.staleNotice : "");
    }
  };
  const dragCancel = () => { setActive(null); releaseClick(); settle(); };

  return {
    /** For the list's own load: true while a drag or save is in flight. */
    saving, active, notice, justDragged, guardedLoad,
    dnd: { sensors, announcements, dragStart, dragEnd, dragCancel, noun: options.noun },
  };
}

export type SortableList<T> = ReturnType<typeof useSortableList<T>>;

/** DndContext + SortableContext + the list element + the lifted overlay. Children are the sortable cells. */
export function SortableGrid<T>({ id, sort, ids, className, testId, busy, overlay, children }: {
  id: string; sort: SortableList<T>; ids: number[]; className: string; testId?: string; busy?: boolean; overlay: ReactNode; children: ReactNode;
}) {
  const { sensors, announcements, dragStart, dragEnd, dragCancel, noun } = sort.dnd;
  return <DndContext id={id} sensors={sensors} collisionDetection={closestCenter} accessibility={{ announcements, screenReaderInstructions: { draggable: reorderInstructions(noun) } }}
    onDragStart={dragStart} onDragEnd={e => void dragEnd(e)} onDragCancel={dragCancel}>
    <SortableContext items={ids} strategy={rectSortingStrategy}>
      <ul className={className} data-testid={testId} aria-busy={busy}>{children}</ul>
    </SortableContext>
    <DragOverlay>{overlay}</DragOverlay>
  </DndContext>;
}

/**
 * One sortable cell: put `cell` on the element that moves and `activator` on the link that starts the
 * drag. The activator is a link, so a tap still opens it, but a long-press drag that ends on it must not.
 */
export function useSortableCell(id: number, disabled: boolean, justDragged: { current: boolean }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const open = (event: MouseEvent) => { if (justDragged.current || isDragging) event.preventDefault(); };
  const cell = { ref: setNodeRef, style: { transform: CSS.Transform.toString(transform), transition } as CSSProperties };
  // Disabled (nothing to reorder, or a save is running): the link keeps only its native behaviour, with none of
  // dnd-kit's aria-disabled, "press Space to reorder" description or drag handlers. The stray-click guard stays,
  // because the click that ends a drag can arrive while the save is still running.
  const activator = disabled ? { draggable: false as const, onClick: open } : {
    ...attributes, ...listeners, role: undefined, "aria-pressed": undefined, draggable: false as const,
    onClick: open, onContextMenu: (event: MouseEvent) => event.preventDefault(),
  };
  return { cell, activator, isDragging, sortable: !disabled };
}
