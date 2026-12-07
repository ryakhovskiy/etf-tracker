// Golden files for the CSV export: the contract between the frontend writer and the Go import parser.
//
// Each case is written to backend/internal/database/testdata/csv-export/<case>.{csv,settings.json,expected.json}.
// `UPDATE_GOLDEN=1 node --import tsx --test tests/csv-export.golden.test.mjs` regenerates them.
// Without it, the committed bytes must be identical to what the current code produces (drift check);
// the Go test (backend/internal/database/csv_export_golden_test.go) feeds the same files to the real import parser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import Decimal from 'decimal.js';

const { buildCSV, encodeCSV, exportRows, withIsin } = await import('../lib/csv-export.ts');
const { defaultSettings } = await import('../lib/csv-import.ts');

const dir = new URL('../../backend/internal/database/testdata/csv-export/', import.meta.url);
const update = process.env.UPDATE_GOLDEN === '1';

// ---- fixtures -------------------------------------------------------------------------------------------------

const luhn = digits => {
  let sum = 0, double = false;
  for (const ch of [...digits].reverse()) {
    let v = Number(ch);
    if (double) { v *= 2; if (v > 9) v -= 9; }
    sum += v; double = !double;
  }
  return sum % 10 === 0;
};
const isinDigits = isin => [...isin].map(c => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c)).join('');
/** ISIN with a valid check digit for an 11 character prefix (same algorithm as the backend's validISIN). */
function makeIsin(prefix) {
  for (let check = 0; check < 10; check++) if (luhn(isinDigits(prefix) + check)) return prefix + check;
  throw new Error('no check digit');
}

const instruments = {
  eunl: { id: 1, ticker: 'EUNL', name: 'iShares Core MSCI World UCITS ETF', type: 'ETF', isin: 'IE00B4X9L533' },
  sap: { id: 2, ticker: 'SAP', name: 'SAP SE', type: 'STOCK', isin: 'DE0007164600' },
  vwce: { id: 3, ticker: 'VWCE', name: 'Vanguard FTSE All-World UCITS ETF', type: 'ETF', isin: 'IE00BK5BQT80' },
  sie: { id: 4, ticker: 'SIE', name: 'Siemens AG', type: 'STOCK', isin: 'DE0007236101' },
  mue: { id: 5, ticker: 'MUE', name: 'Müller Größe €-Fonds ’Spezial’', type: 'ETF', isin: makeIsin('DE000MUELLE') },
  obr: { id: 6, ticker: 'OBR', name: "O'Brien & Co", type: 'STOCK', isin: makeIsin('IE000OBRIEN') },
  evil: { id: 7, ticker: 'EVIL', name: 'Evil, "Quoted" Fund', type: 'ETF', isin: makeIsin('DE000EVILFD') },
  formula: { id: 8, ticker: '@AT', name: '=HYPERLINK("http://example.invalid")', type: 'STOCK', isin: makeIsin('DE000FORMUL') },
  plus: { id: 9, ticker: '-NEG', name: '+Plus Fund', type: 'ETF', isin: makeIsin('DE000PLUSFD') },
  multi: { id: 10, ticker: 'MULTI', name: 'Zeilen\nUmbruch Fonds', type: 'ETF', isin: makeIsin('DE000MULTIL') },
  legacy: { id: 11, ticker: 'OLD', name: 'Legacy Fund', type: 'ETF', isin: '' },
};
for (const i of Object.values(instruments)) assert.ok(i.isin === '' || (/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(i.isin) && luhn(isinDigits(i.isin))), `${i.ticker}: invalid ISIN`);

const money = (quantity, price) => new Decimal(quantity).mul(price).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
/** One transaction per entry, oldest first; `lines` are [instrument, quantity (6 dp), price (4 dp)]. */
function transactions(...entries) {
  return entries.map(([date, ...lines], n) => ({
    id: n + 1,
    date,
    // an optional fourth entry is a stored amount that differs from quantity * price
    lines: lines.map(([key, quantity, price, amount]) => ({ key, quantity, price, amount: amount ?? money(quantity, price) })),
  }));
}
/** The API's view: newest transaction first, the lines of a transaction in their stored order. */
function apiLines(txs) {
  return [...txs].reverse().flatMap(tx => tx.lines.map(line => {
    const i = instruments[line.key];
    return { transactionId: tx.id, instrumentId: i.id, date: tx.date, ticker: i.ticker, name: i.name, amount: line.amount, quantity: line.quantity, price: line.price };
  }));
}

const base = transactions(
  ['2023-01-17', ['eunl', '2.500000', '78.4000'], ['sap', '3.000000', '105.5500']],
  ['2023-02-28', ['vwce', '10.000000', '99.1250'], ['eunl', '0.050000', '80.0000']],
  ['2024-03-15', ['sie', '1.000000', '150.0000']],
  ['2024-12-31', ['eunl', '1000.000000', '1.2500'], ['sap', '12.500000', '210.0000']],
);

function mapping(spec) {
  const out = {};
  for (const field of ['isin', 'wkn', 'ticker', 'name', 'quantity', 'price', 'date', 'total']) {
    const v = spec[field] ?? null;
    out[field] = v === null ? null : typeof v === 'number' ? { index: v } : { header: v };
  }
  return out;
}
const settingsWith = over => ({ ...defaultSettings(), ...over });

// ---- cases ---------------------------------------------------------------------------------------------------

const cases = [
  { name: '01-german-defaults', settings: defaultSettings(), txs: base },
  { name: '02-dot-comma-iso-date', settings: settingsWith({ delimiter: ',', decimalSeparator: '.', thousandsSeparator: '', dateFormat: 'YYYY-MM-DD' }), txs: base },
  { name: '03-date-dd-mm-yyyy', settings: settingsWith({ dateFormat: 'DD/MM/YYYY' }), txs: base },
  { name: '04-date-mm-dd-yyyy', settings: settingsWith({ dateFormat: 'MM/DD/YYYY' }), txs: base },
  {
    name: '05-quote-single', settings: settingsWith({ quoteChar: "'" }),
    txs: transactions(['2023-05-22', ['obr', '4.000000', '60.2500'], ['eunl', '1.500000', '80.0000']], ['2023-06-30', ['obr', '2.000000', '61.0000']]),
  },
  {
    name: '06-quote-none', settings: settingsWith({ quoteChar: '' }),
    txs: transactions(['2023-05-22', ['eunl', '3.000000', '80.0000'], ['sie', '1.250000', '140.0000']], ['2023-06-30', ['sap', '2.000000', '120.5000']]),
  },
  {
    name: '07-no-header-index-gap',
    settings: settingsWith({ headerRow: false, mapping: mapping({ date: 1, isin: 2, quantity: 4, price: 5, name: 7, total: 8 }) }),
    txs: base,
  },
  {
    name: '08-mixed-header-index',
    settings: settingsWith({ mapping: mapping({ date: 1, total: 4, ticker: 'Ticker', isin: 'ISIN', name: 'Titel', quantity: 'Units', price: 'Kurs' }) }),
    txs: base,
  },
  {
    name: '09-windows-1252', settings: settingsWith({ encoding: 'windows-1252' }),
    txs: transactions(['2023-04-19', ['mue', '5.000000', '25.5000'], ['sap', '1.000000', '100.0000']], ['2023-08-25', ['mue', '2.500000', '27.0000']]),
  },
  {
    name: '10-delimiter-quotes-formula', settings: defaultSettings(),
    txs: transactions(
      ['2023-03-14', ['evil', '1.500000', '40.0000'], ['formula', '2.000000', '33.3300']],
      ['2023-03-29', ['plus', '10.000000', '15.5000'], ['multi', '3.000000', '20.0000']],
    ),
  },
  {
    name: '11-wkn-by-header',
    settings: settingsWith({ delimiter: '|', mapping: mapping({ ticker: 'Ticker', isin: 'ISIN', wkn: 'WKN-Nr', name: 'Name', quantity: 'Stück', price: 'Kurs', date: 'Datum', total: 'Wert' }) }),
    txs: base,
  },
  {
    name: '12-wkn-by-index',
    settings: settingsWith({ mapping: mapping({ isin: 1, ticker: 2, wkn: 3, name: 4, quantity: 5, price: 6, date: 7, total: 8 }) }),
    txs: base,
  },
  {
    name: '13-title-without-isin', settings: defaultSettings(),
    txs: transactions(['2023-01-17', ['eunl', '2.000000', '80.0000'], ['legacy', '5.000000', '12.5000']], ['2023-09-18', ['legacy', '1.000000', '13.0000']]),
  },
  {
    name: '14-multi-line-same-date', settings: defaultSettings(),
    txs: transactions(
      ['2024-05-06', ['eunl', '1.000000', '90.0000'], ['sap', '2.000000', '200.0000'], ['sie', '3.000000', '150.0000']],
      ['2024-05-06', ['eunl', '2.000000', '91.5000'], ['vwce', '4.000000', '110.0000']],
    ),
  },
  {
    name: '15-total-unmapped',
    settings: settingsWith({ mapping: mapping({ isin: 'ISIN', ticker: 'Symbol', name: 'Name', quantity: 'Amount', price: 'Open Price', date: 'Date' }) }),
    txs: base,
  },
  {
    // The Total column is the STORED amount, never quantity * price recomputed (differences within the importer tolerance).
    name: '16-total-differs-from-product', settings: defaultSettings(),
    txs: transactions(
      ['2024-02-20', ['eunl', '7.792770', '32.0800', '250.00'], ['sap', '2.000000', '110.5000', '221.04']],
      ['2024-07-15', ['vwce', '10.000000', '99.9900', '1000.40']],
    ),
  },

];

// ---- generation ------------------------------------------------------------------------------------------------

const guard = value => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);

function generate({ settings, txs }) {
  const source = apiLines(txs);
  const items = Object.values(instruments)
    .filter(i => source.some(l => l.instrumentId === i.id))
    .map(i => ({ instrumentId: i.id, isin: i.isin === '' ? null : i.isin }));
  const rows = exportRows(withIsin(source, items), '1990-01-01', '2999-12-31');
  const built = buildCSV(rows, settings);
  assert.equal(built.error, undefined);
  const first = (settings.headerRow ? 2 : 1) + settings.skipLines;
  const mapped = field => settings.mapping[field] !== null;
  const expected = {
    instruments: items.filter(i => i.isin).map(i => {
      const { ticker, name, type, isin } = Object.values(instruments).find(x => x.id === i.instrumentId);
      return { ticker, name, isin, type };
    }),
    rows: rows.map((row, n) => ({
      rowNumber: first + n,
      status: row.isin ? 'OK' : 'ERROR',
      instrument: row.isin || null,
      fields: {
        date: row.date,
        isin: mapped('isin') ? row.isin : '',
        ticker: mapped('ticker') ? guard(row.ticker) : '',
        name: mapped('name') ? guard(row.name) : '',
        quantity: row.quantity,
        price: row.price,
        total: row.amount,
      },
    })),
  };
  return {
    warnings: built.warnings,
    files: {
      csv: Buffer.from(encodeCSV(built.text, settings.encoding)),
      settings: Buffer.from(JSON.stringify(settings, null, 2) + '\n'),
      expected: Buffer.from(JSON.stringify(expected, null, 2) + '\n'),
    },
  };
}
const extension = { csv: 'csv', settings: 'settings.json', expected: 'expected.json' };

test('golden files match what the export writes today (UPDATE_GOLDEN=1 regenerates them)', () => {
  if (update) mkdirSync(dir, { recursive: true });
  const expectedNames = new Set();
  for (const c of cases) {
    const { files } = generate(c);
    for (const [kind, bytes] of Object.entries(files)) {
      const file = `${c.name}.${extension[kind]}`;
      expectedNames.add(file);
      const url = new URL(file, dir);
      if (update) { writeFileSync(url, bytes); continue; }
      let committed;
      try { committed = readFileSync(url); } catch { assert.fail(`${file} is missing; run with UPDATE_GOLDEN=1`); }
      assert.ok(committed.equals(bytes), `${file} differs from the export output; run with UPDATE_GOLDEN=1 if the change is intended`);
    }
  }
  if (!update) assert.deepEqual(readdirSync(dir).filter(f => !expectedNames.has(f)), [], 'unexpected files in the golden directory');
});

test('golden cases cover the documented situations and stay valid import fixtures', () => {
  const generated = new Map(cases.map(c => [c.name, generate(c)]));
  const text = name => generated.get(name).files.csv.toString('latin1');
  // Every ISIN is unique per instrument, dates are past real dates, amounts stay in the importer's limits.
  assert.equal(new Set(Object.values(instruments).map(i => i.isin).filter(Boolean)).size, Object.values(instruments).filter(i => i.isin).length);
  for (const c of cases) {
    const keys = new Set();
    for (const tx of c.txs) {
      assert.ok(tx.date >= '1990-01-01' && tx.date <= '2026-06-30', c.name);
      for (const l of tx.lines) {
        const key = [tx.date, l.key, l.quantity, l.price].join('|');
        assert.ok(!keys.has(key), `${c.name}: duplicate line ${key}`);
        keys.add(key);
        assert.ok(new Decimal(l.quantity).gt(0) && new Decimal(l.quantity).lte(1e6) && new Decimal(l.price).gt(0) && new Decimal(l.amount).gt(0) && new Decimal(l.amount).lte(1e6), c.name);
      }
    }
    assert.deepEqual(Object.keys(c.settings.mapping), ['isin', 'wkn', 'ticker', 'name', 'quantity', 'price', 'date', 'total']);
  }
  assert.ok(generated.get('09-windows-1252').files.csv.includes(Buffer.from([0x80])), 'the euro sign is byte 0x80');
  assert.ok(generated.get('09-windows-1252').files.csv.includes(Buffer.from([0x92])), 'the right single quote is byte 0x92');
  assert.ok(!generated.get('09-windows-1252').files.csv.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  assert.ok(generated.get('01-german-defaults').files.csv.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  assert.ok(!text('01-german-defaults').includes('WKN'), 'a header-mapped WKN column is left out');
  assert.ok(text('12-wkn-by-index').split('\r\n')[0].includes(';;'), 'an index-mapped WKN column stays empty');
  assert.deepEqual(generated.get('13-title-without-isin').warnings, ["2 rows have no ISIN and can't be re-imported."]);
  assert.ok(text('10-delimiter-quotes-formula').includes(`"'=HYPERLINK(""http://example.invalid"")"`));
});
