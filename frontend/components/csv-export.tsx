"use client";

import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import {
  buildCSV,
  encodeCSV,
  exportFileName,
  exportRows,
  transactionCount,
  withIsin,
  type ExportItem,
  type ExportSource,
} from "../lib/csv-export";
import type { CSVSettings } from "../lib/csv-import";
import { today, type TransactionPage } from "../lib/transactions";
import { Modal } from "./modal";

const PAGE_SIZE = 250;

type SaveHandle = {
  name: string;
  createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }>;
};
type SavePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<SaveHandle>;

const isAbort = (e: unknown) => e instanceof Error && e.name === "AbortError";

/** iPhone and iPad (iPadOS reports itself as a Mac with a touch screen). Desktop Safari has no touch points. */
function isIOS(): boolean {
  const { userAgent, platform, maxTouchPoints } = navigator;
  return /iPhone|iPad|iPod/.test(userAgent) || (platform === "MacIntel" && maxTouchPoints > 1);
}

/** A detached anchor, so the click never reaches the import tab's "leave with unsaved changes" guard. */
function download(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/csv" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Saves the bytes and resolves to the file name that was used, or `null` when the user cancelled.
 * Must be called straight from the click handler, before any `await`: the save dialog and the
 * share sheet both need that user gesture.
 */
async function saveFile(bytes: Uint8Array, name: string): Promise<string | null> {
  try {
    const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
    if (picker) {
      const handle = await picker.call(window, { suggestedName: name, types: [{ description: "CSV file", accept: { "text/csv": [".csv"] } }] });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return handle.name || name;
    }
    if (isIOS()) {
      const file = new File([bytes], name, { type: "text/csv" });
      if (navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
          return name;
        } catch (e) {
          if (isAbort(e)) return null;
          // The share sheet was refused (for example the gesture expired): fall back to a download.
        }
      }
    }
    download(bytes, name);
    return name;
  } catch (e) {
    if (isAbort(e)) return null;
    throw e;
  }
}

async function loadLines(id: string): Promise<ExportSource[]> {
  const lines: ExportSource[] = [];
  for (let page = 1; ; page++) {
    const result = await api<TransactionPage>(`/api/portfolios/${id}/transactions?page=${page}&pageSize=${PAGE_SIZE}`);
    lines.push(...result.lines);
    if (!result.lines.length || lines.length >= result.total) return lines;
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function CSVExport({
  id,
  name,
  settings,
  close,
  done,
}: {
  id: string;
  name: string;
  settings: CSVSettings;
  close: () => void;
  done: (message: string) => void;
}) {
  const [data, setData] = useState<{ lines: ExportSource[]; items: ExportItem[] } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState(today);
  const [saveError, setSaveError] = useState("");

  // Everything is loaded up front, so the Save click can open the save dialog directly.
  useEffect(() => {
    let live = true;
    Promise.all([loadLines(id), api<ExportItem[]>(`/api/portfolios/${id}/items`)])
      .then(([lines, items]) => {
        if (!live) return;
        const first = lines.reduce((min, line) => (line.date < min ? line.date : min), lines[0]?.date ?? today());
        setFrom(first);
        setData({ lines, items });
      })
      .catch((e) => {
        if (live) setLoadError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [id]);

  const validRange = /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to);
  const reversed = validRange && from > to;
  const built = useMemo(() => {
    if (!data || !validRange || reversed) return null;
    const rows = exportRows(withIsin(data.lines, data.items), from, to);
    return { rows, csv: rows.length ? buildCSV(rows, settings) : null };
  }, [data, from, to, validRange, reversed, settings]);

  const empty = !!built && built.rows.length === 0;
  const csv = built?.csv ?? null;
  const canSave = !!built && !!csv && !csv.error;
  const fileName = exportFileName(name, from, to);

  const save = () => {
    if (!built || !csv || csv.error) return;
    setSaveError("");
    let bytes: Uint8Array;
    try {
      bytes = encodeCSV(csv.text, settings.encoding);
    } catch (e) {
      setSaveError((e as Error).message);
      return;
    }
    saveFile(bytes, fileName).then(
      (saved) => {
        if (saved === null) return; // Cancelled: the pop-up stays open.
        done(`Exported ${plural(built.rows.length, "row", "rows")} to ${saved}`);
        close();
      },
      (e) => setSaveError(`Saving failed: ${(e as Error).message}`),
    );
  };

  return (
    <Modal title="Export transactions" close={close} testId="csv-export-dialog">
      <div className="csv-export">
        <p className="muted">Writes the transactions with the settings on screen, oldest first.</p>
        {loadError ? (
          <p role="alert" className="error">{loadError}</p>
        ) : !data ? (
          <p role="status">Loading transactions…</p>
        ) : (
          <>
            <div className="csv-export-dates">
              <label>
                From
                <input type="date" aria-label="From" value={from} onChange={(e) => { setFrom(e.target.value); setSaveError(""); }} />
              </label>
              <label>
                To
                <input type="date" aria-label="To" value={to} onChange={(e) => { setTo(e.target.value); setSaveError(""); }} />
              </label>
            </div>
            {!validRange && <p role="alert" className="error">Choose both dates.</p>}
            {reversed && <p role="alert" className="error">From must not be after To.</p>}
            {empty && <p role="status">No transactions in this period</p>}
            {built && !empty && (
              <p role="status" data-testid="csv-export-summary">
                {plural(transactionCount(built.rows), "transaction", "transactions")} · {plural(built.rows.length, "row", "rows")}
              </p>
            )}
            {csv?.error && <p role="alert" className="error">{csv.error}</p>}
            {csv?.warnings.map((warning) => (
              <p key={warning} role="status" className="hint" data-testid="csv-export-warning">{warning}</p>
            ))}
            {settings.skipLines > 0 && (
              <p role="status" className="hint" data-testid="csv-export-skiplines-hint">
                Skip leading lines is {settings.skipLines}. Set it to 0 before re-importing this file.
              </p>
            )}
            {saveError && <p role="alert" className="error">{saveError}</p>}
          </>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={close}>Cancel</button>
        <button type="button" className="primary" disabled={!canSave} onClick={save}>Save…</button>
      </div>
    </Modal>
  );
}
