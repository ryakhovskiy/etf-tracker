import { fieldLabels, type CSVSettings, type Mapping } from "./csv-import";

/** A transaction line as `GET /api/portfolios/{id}/transactions` returns it (the fields the export needs). */
export type ExportSource = { transactionId: number; instrumentId: number; date: string; ticker: string; name: string; amount: string; quantity: string; price: string };
/** The same line joined to its instrument's ISIN (`""` when the instrument has none). */
export type ExportLine = ExportSource & { isin: string };
/** The part of `GET /api/portfolios/{id}/items` the export needs. */
export type ExportItem = { instrumentId: number; isin: string | null };
export type BuiltCSV = { text: string; warnings: string[]; error?: string };

type FieldKey = "ticker" | "isin" | "wkn" | "name" | "quantity" | "price" | "date" | "total";
/** Fixed order of header-mapped columns: Symbol, ISIN, WKN, Name, Amount, Price, Date, Total. */
const fieldOrder: FieldKey[] = ["ticker", "isin", "wkn", "name", "quantity", "price", "date", "total"];
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const plainDecimal = /^\d+(\.\d+)?$/;
const formulaStart = /^[=+\-@\t\r]/;

/** Joins lines to ISINs by instrument id. A line whose instrument is missing from the items counts as "no ISIN". */
export function withIsin(lines: ExportSource[], items: ExportItem[]): ExportLine[] {
  const isins = new Map(items.map(item => [item.instrumentId, item.isin ?? ""]));
  return lines.map(line => ({ ...line, isin: isins.get(line.instrumentId) ?? "" }));
}

/**
 * Lines in [from, to] (both inclusive, `YYYY-MM-DD`), oldest transaction first.
 * The input is newest first (the API order); the lines of one transaction stay together in their given order.
 */
export function exportRows<T extends { transactionId: number; date: string }>(lines: T[], from: string, to: string): T[] {
  const groups = new Map<number, T[]>();
  for (const line of lines) {
    if (line.date < from || line.date > to) continue;
    const group = groups.get(line.transactionId);
    if (group) group.push(line); else groups.set(line.transactionId, [line]);
  }
  // Reverse (newest first -> oldest first), then a stable sort by date keeps same-date transactions in that order.
  return [...groups.values()].reverse().sort((a, b) => (a[0].date < b[0].date ? -1 : a[0].date > b[0].date ? 1 : 0)).flat();
}

export const transactionCount = (rows: { transactionId: number }[]) => new Set(rows.map(row => row.transactionId)).size;

const characters = (value: string) => [...value].length;
const isMapped = (mapping: Mapping | undefined): mapping is NonNullable<Mapping> => !!mapping;

/** Port of `CSVSettings.Validate` (backend/internal/database/csv_settings.go): the problems that would make an import with these settings fail. */
export function exportSettingsProblems(s: CSVSettings): string[] {
  const problems: string[] = [];
  if (!["auto", "utf-8", "windows-1252"].includes(s.encoding)) problems.push("Encoding: choose Auto, UTF-8 or Windows-1252.");
  if (characters(s.delimiter) !== 1 || /[\r\n\0]/.test(s.delimiter) || s.delimiter === "�") problems.push("Delimiter: choose one delimiter character.");
  if (s.encoding === "windows-1252" && characters(s.delimiter) === 1 && unmappableCharacter(s.delimiter)) problems.push(`Delimiter: "${s.delimiter}" can't be written in Windows-1252.`);
  if (!['"', "'", ""].includes(s.quoteChar)) problems.push("Quote character: invalid.");
  if (!Number.isInteger(s.skipLines) || s.skipLines < 0 || s.skipLines > 20) problems.push("Skip leading lines: choose 0–20 lines.");
  if (![",", "."].includes(s.decimalSeparator)) problems.push("Decimal separator: choose comma or dot.");
  if (![".", ",", " ", "'", ""].includes(s.thousandsSeparator) || s.thousandsSeparator === s.decimalSeparator) problems.push("Thousands separator: choose a different thousands separator.");
  if (s.delimiter === s.decimalSeparator || s.delimiter === s.thousandsSeparator || s.delimiter === s.quoteChar) problems.push("Delimiter: must differ from the numeric separators and the quote character.");
  if (!["DD.MM.YYYY", "YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY"].includes(s.dateFormat)) problems.push("Date format: invalid.");
  const seen = new Set<string>();
  for (const field of fieldOrder) {
    const column = s.mapping[field];
    if (!isMapped(column)) continue;
    const label = fieldLabels[field];
    const header = "header" in column ? column.header.trim().toLowerCase() : "";
    const index = "index" in column ? column.index : 0;
    if ((header === "") === (index === 0) || !Number.isInteger(index) || index < 0 || index > 10000) problems.push(`${label}: map a header or a positive 1-based column number.`);
    const key = index > 0 ? `i:${index}` : `h:${header}`;
    if (seen.has(key)) problems.push(`${label}: a column can only be mapped once.`);
    seen.add(key);
    if (!s.headerRow && "header" in column) problems.push(`${label}: without a header row, map columns by number.`);
  }
  if (!isMapped(s.mapping.isin) && !isMapped(s.mapping.wkn)) problems.push("ISIN: map ISIN or WKN.");
  for (const field of ["quantity", "price", "date"] as const) if (!isMapped(s.mapping[field])) problems.push(`${fieldLabels[field]}: this mapping is required.`);
  return problems;
}

/** Quote when the value has the delimiter, the quote character, a CR/LF, or leading/trailing spaces. */
function needsQuotes(value: string, s: CSVSettings): boolean {
  return value.includes(s.delimiter) || /[\r\n]/.test(value) || (s.quoteChar !== "" && value.includes(s.quoteChar)) || value.startsWith(" ") || value.endsWith(" ");
}

class CellError extends Error {}

function cell(value: string, s: CSVSettings): string {
  if (!needsQuotes(value, s)) return value;
  if (s.quoteChar === "") {
    // Spaces alone are written as they are; only the delimiter and line breaks make the file ambiguous.
    if (!value.includes(s.delimiter) && !/[\r\n]/.test(value)) return value;
    throw new CellError("has no quote character and contains the delimiter or a line break (choose a quote character)");
  }
  return s.quoteChar + value.replaceAll(s.quoteChar, s.quoteChar + s.quoteChar) + s.quoteChar;
}

/** Text starting with = + - @ TAB or CR would run as a formula in a spreadsheet. */
const guarded = (value: string) => (formulaStart.test(value) ? `'${value}` : value);

export function formatExportDate(iso: string, format: string): string {
  if (!isoDate.test(iso)) throw new CellError(`has an invalid date "${iso}"`);
  const [y, m, d] = iso.split("-");
  switch (format) {
    case "YYYY-MM-DD": return iso;
    case "DD/MM/YYYY": return `${d}/${m}/${y}`;
    case "MM/DD/YYYY": return `${m}/${d}/${y}`;
    default: return `${d}.${m}.${y}`;
  }
}

/** Exact decimal string -> trailing zeros trimmed, chosen decimal separator. String operations only. */
export function formatExportNumber(value: string, decimalSeparator: string): string {
  if (!plainDecimal.test(value)) throw new CellError(`has an invalid number "${value}"`);
  let [whole, fraction = ""] = value.split(".");
  fraction = fraction.replace(/0+$/, "");
  whole = whole.replace(/^0+(?=\d)/, "");
  return fraction ? whole + decimalSeparator + fraction : whole;
}

type Layout = { columns: (FieldKey | null)[]; headers: string[] };

/**
 * Column placement. Index mappings sit at their column number. Header mappings fill the remaining columns
 * left to right in the fixed order. WKN is never exported: header-mapped it is left out, index-mapped it leaves
 * its column (and header cell) empty so the other columns keep their positions.
 */
function layout(s: CSVSettings): Layout {
  const columns: (FieldKey | null)[] = [];
  const headers: string[] = [];
  const taken = new Set<number>();
  for (const field of fieldOrder) {
    const column = s.mapping[field];
    if (!column || !("index" in column)) continue;
    columns[column.index - 1] = field === "wkn" ? null : field;
    headers[column.index - 1] = field === "wkn" ? "" : fieldLabels[field];
    taken.add(column.index);
  }
  let next = 1;
  for (const field of fieldOrder) {
    const column = s.mapping[field];
    if (!column || !("header" in column) || field === "wkn") continue;
    while (taken.has(next)) next++;
    columns[next - 1] = field;
    headers[next - 1] = column.header;
    taken.add(next);
  }
  const count = Math.max(0, ...taken);
  return { columns: Array.from({ length: count }, (_, i) => columns[i] ?? null), headers: Array.from({ length: count }, (_, i) => headers[i] ?? "") };
}

function valueOf(line: ExportLine, field: FieldKey, s: CSVSettings): string {
  switch (field) {
    case "ticker": return guarded(line.ticker);
    case "isin": return guarded(line.isin);
    case "name": return guarded(line.name);
    case "quantity": return formatExportNumber(line.quantity, s.decimalSeparator);
    case "price": return formatExportNumber(line.price, s.decimalSeparator);
    case "total": return formatExportNumber(line.amount, s.decimalSeparator);
    case "date": return formatExportDate(line.date, s.dateFormat);
    default: return "";
  }
}

const rowLabel = (line: ExportLine) => `${line.date} ${line.name}`;

/** One CSV record as text; throws a CellError for a value that can't be written. */
function record(cells: string[], s: CSVSettings): string {
  return cells.map(value => cell(value, s)).join(s.delimiter);
}

export function buildCSV(rows: ExportLine[], settings: CSVSettings): BuiltCSV {
  const problems = exportSettingsProblems(settings);
  if (problems.length) return { text: "", warnings: [], error: problems.join(" ") };
  const { columns, headers } = layout(settings);
  const warnings: string[] = [];
  if (!settings.mapping.isin) {
    warnings.push("ISIN isn't mapped, so this file can't be re-imported with these settings.");
  } else {
    const missing = rows.filter(row => row.isin === "").length;
    if (missing) warnings.push(`${missing} ${missing === 1 ? "row has" : "rows have"} no ISIN and can't be re-imported.`);
  }
  const named = headers.filter(header => header.trim() !== "").map(header => header.trim().toLowerCase());
  const repeated = named.find((header, i) => named.indexOf(header) !== i);
  if (settings.headerRow && repeated !== undefined) warnings.push(`Two columns share the header "${repeated}", so this file can't be re-imported with these settings.`);

  const lines: string[] = [];
  if (settings.headerRow) {
    const bad = settings.encoding === "windows-1252" ? unmappableCharacter(headers.join("")) : "";
    if (bad) return { text: "", warnings, error: `The header line: "${bad}" can't be written in Windows-1252 (choose UTF-8).` };
    try { lines.push(record(headers, settings)); } catch (e) { return { text: "", warnings, error: `The header line ${(e as Error).message}.` }; }
  }
  for (const row of rows) {
    try {
      const cells = columns.map(field => (field ? valueOf(row, field, settings) : ""));
      if (settings.encoding === "windows-1252") {
        const bad = unmappableCharacter(cells.join(""));
        if (bad) return { text: "", warnings, error: `Row ${rowLabel(row)}: "${bad}" can't be written in Windows-1252 (choose UTF-8).` };
      }
      lines.push(record(cells, settings));
    } catch (e) {
      if (e instanceof CellError) return { text: "", warnings, error: `Row ${rowLabel(row)} ${e.message}.` };
      throw e;
    }
  }
  return { text: lines.map(line => line + "\r\n").join(""), warnings };
}

// Windows-1252 bytes 0x80-0x9F. The five bytes Microsoft leaves undefined (0x81 0x8D 0x8F 0x90 0x9D) map to the
// C1 control code points of the same value, exactly like the WHATWG decoder and the backend's import decoder,
// so all 256 bytes round-trip.
const cp1252High = [0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178];
const cp1252 = new Map<number, number>();
for (let byte = 0; byte < 256; byte++) {
  cp1252.set(byte >= 0x80 && byte <= 0x9f ? cp1252High[byte - 0x80] : byte, byte);
}

/** The first character Windows-1252 can't represent, or `""` when all of them can be written. */
export function unmappableCharacter(text: string): string {
  for (const char of text) if (!cp1252.has(char.codePointAt(0)!)) return char;
  return "";
}

/** UTF-8 with BOM (for Auto and UTF-8), or Windows-1252 without BOM. */
export function encodeCSV(text: string, encoding: string): Uint8Array {
  if (encoding !== "windows-1252") {
    const body = new TextEncoder().encode(text);
    const bytes = new Uint8Array(body.length + 3);
    bytes.set([0xef, 0xbb, 0xbf]);
    bytes.set(body, 3);
    return bytes;
  }
  const bytes: number[] = [];
  for (const char of text) {
    const byte = cp1252.get(char.codePointAt(0)!);
    if (byte === undefined) throw new Error(`"${char}" can't be written in Windows-1252.`);
    bytes.push(byte);
  }
  return Uint8Array.from(bytes);
}

/** `<portfolio>-transactions-<from>_<to>.csv` without characters that file systems reject. */
export function exportFileName(portfolioName: string, from: string, to: string): string {
  const safe = portfolioName.replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, "").trim() || "portfolio";
  return `${safe}-transactions-${from}_${to}.csv`;
}
