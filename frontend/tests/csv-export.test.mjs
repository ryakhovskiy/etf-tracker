import assert from 'node:assert/strict';
import { test } from 'node:test';

const { buildCSV, encodeCSV, exportFileName, exportRows, exportSettingsProblems, formatExportDate, formatExportNumber, transactionCount, unmappableCharacter, withIsin } = await import('../lib/csv-export.ts');
const { defaultSettings } = await import('../lib/csv-import.ts');

const line = (over = {}) => ({ transactionId: 1, instrumentId: 1, date: '2024-03-02', ticker: 'EUNL', name: 'iShares Core', isin: 'IE00B4X9L533', quantity: '1.500000', price: '100.0000', amount: '150.00', ...over });
const settings = (over = {}) => ({ ...defaultSettings(), ...over });
const mapping = spec => Object.fromEntries(['isin', 'wkn', 'ticker', 'name', 'quantity', 'price', 'date', 'total'].map(f => [f, spec[f] === undefined ? null : typeof spec[f] === 'number' ? { index: spec[f] } : { header: spec[f] }]));
const text = (rows, s = settings()) => { const built = buildCSV(rows, s); assert.equal(built.error, undefined); return built.text; };

test('german defaults: header line, fixed column order, CRLF, trimmed decimals, WKN left out', () => {
  assert.equal(text([line()]), 'Symbol;ISIN;Name;Amount;Open Price;Date;Total Invest\r\nEUNL;IE00B4X9L533;iShares Core;1,5;100;02.03.2024;150\r\n');
  assert.ok(!text([line()]).includes('WKN'));
});

test('Total is the stored amount, not quantity times price', () => {
  assert.ok(text([line({ quantity: '7.792770', price: '32.0800', amount: '250.00' })]).endsWith(';7,79277;32,08;02.03.2024;250\r\n'));
  assert.ok(text([line({ quantity: '2.000000', price: '110.5000', amount: '221.04' })]).endsWith(';2;110,5;02.03.2024;221,04\r\n'));
});

test('headerRow No writes no header line', () => {
  const s = settings({ headerRow: false, mapping: mapping({ isin: 1, quantity: 2, price: 3, date: 4 }) });
  assert.equal(text([line()], s), 'IE00B4X9L533;1,5;100;02.03.2024\r\n');
});

test('delimiter, decimal separator and date formats apply as set; thousands separator, skip lines and strip € have no effect', () => {
  const s = settings({ delimiter: '|', decimalSeparator: '.', thousandsSeparator: ',', dateFormat: 'MM/DD/YYYY', skipLines: 5, stripEuro: false });
  assert.equal(text([line({ quantity: '1234.500000', amount: '123450.00' })], s).split('\r\n')[1], 'EUNL|IE00B4X9L533|iShares Core|1234.5|100|03/02/2024|123450');
  assert.equal(formatExportDate('2024-03-02', 'DD/MM/YYYY'), '02/03/2024');
  assert.equal(formatExportDate('2024-03-02', 'YYYY-MM-DD'), '2024-03-02');
  assert.equal(formatExportDate('2024-03-02', 'DD.MM.YYYY'), '02.03.2024');
  assert.throws(() => formatExportDate('02.03.2024', 'DD.MM.YYYY'));
});

test('numbers are exact decimal strings with trailing zeros trimmed, never floats', () => {
  assert.equal(formatExportNumber('1.500000', ','), '1,5');
  assert.equal(formatExportNumber('100.00', ','), '100');
  assert.equal(formatExportNumber('0.050000', '.'), '0.05');
  assert.equal(formatExportNumber('0.00', ','), '0');
  assert.equal(formatExportNumber('1000.000000', ','), '1000');
  assert.equal(formatExportNumber('12345678901234567890.123456', ','), '12345678901234567890,123456');
  assert.equal(formatExportNumber('0.1000', ','), '0,1');
  assert.equal(formatExportNumber('7', ','), '7');
  for (const bad of ['', '-1', '1e3', '1,5', 'abc', '1.']) assert.throws(() => formatExportNumber(bad, ','), bad);
  const built = buildCSV([line({ price: 'NaN' })], settings());
  assert.match(built.error, /Row 2024-03-02 iShares Core .*invalid number/);
});

test('unmapped fields are left out; index mappings keep their column and gaps stay empty; header line uses field labels', () => {
  const s = settings({ mapping: mapping({ isin: 'ISIN', quantity: 'Units', price: 'Kurs', date: 'Datum' }) });
  assert.equal(text([line()], s), 'ISIN;Units;Kurs;Datum\r\nIE00B4X9L533;1,5;100;02.03.2024\r\n');
  const gaps = settings({ mapping: mapping({ date: 1, isin: 2, quantity: 4, price: 5, name: 7, total: 8 }) });
  assert.equal(text([line()], gaps), 'Date;ISIN;;Amount;Price €;;Name;Total €\r\n02.03.2024;IE00B4X9L533;;1,5;100;;iShares Core;150\r\n');
});

test('mixed mappings: index fields take their column, header fields fill the rest left to right in the fixed order', () => {
  const s = settings({ mapping: mapping({ date: 1, total: 4, ticker: 'Ticker', isin: 'ISIN', name: 'Titel', quantity: 'Units', price: 'Kurs' }) });
  assert.equal(text([line()], s), 'Date;Ticker;ISIN;Total €;Titel;Units;Kurs\r\n02.03.2024;EUNL;IE00B4X9L533;150;iShares Core;1,5;100\r\n');
});

test('WKN is never written: header-mapped it is left out, index-mapped it is an empty column with an empty header cell', () => {
  const byHeader = settings({ mapping: mapping({ isin: 'ISIN', wkn: 'WKN', quantity: 'Q', price: 'P', date: 'D' }) });
  assert.equal(text([line()], byHeader), 'ISIN;Q;P;D\r\nIE00B4X9L533;1,5;100;02.03.2024\r\n');
  const byIndex = settings({ mapping: mapping({ isin: 1, wkn: 2, quantity: 3, price: 4, date: 5 }) });
  assert.equal(text([line()], byIndex), 'ISIN;;Amount;Price €;Date\r\nIE00B4X9L533;;1,5;100;02.03.2024\r\n');
  const last = settings({ mapping: mapping({ isin: 1, quantity: 2, price: 3, date: 4, wkn: 5 }) });
  assert.equal(text([line()], last), 'ISIN;Amount;Price €;Date;\r\nIE00B4X9L533;1,5;100;02.03.2024;\r\n');
});

test('quoting: delimiter, quote character, CR/LF and leading or trailing spaces; the quote character is doubled', () => {
  const cells = name => text([line({ name })], settings({ mapping: mapping({ isin: 'ISIN', name: 'Name', quantity: 'Q', price: 'P', date: 'D' }) })).split('\r\n')[1];
  assert.equal(cells('A;B'), 'IE00B4X9L533;"A;B";1,5;100;02.03.2024');
  assert.equal(cells('Say "hi"'), 'IE00B4X9L533;"Say ""hi""";1,5;100;02.03.2024');
  assert.equal(cells(' lead'), 'IE00B4X9L533;" lead";1,5;100;02.03.2024');
  assert.equal(cells('trail '), 'IE00B4X9L533;"trail ";1,5;100;02.03.2024');
  assert.equal(cells('plain'), 'IE00B4X9L533;plain;1,5;100;02.03.2024');
  assert.equal(cells("O'Brien"), "IE00B4X9L533;O'Brien;1,5;100;02.03.2024");
  assert.ok(text([line({ name: 'a\nb' })]).includes('"a\nb"'));
  assert.ok(text([line({ name: 'a\r\nb' })]).includes('"a\r\nb"'));
  const single = settings({ quoteChar: "'" });
  assert.ok(text([line({ name: "O'Brien" })], single).includes("'O''Brien'"));
  assert.ok(text([line({ name: 'Say "hi"' })], single).includes('Say "hi"'));
});

test('quote character None: a value with the delimiter, CR or LF stops the export and names the row', () => {
  const none = settings({ quoteChar: '' });
  for (const name of ['A;B', 'A\nB', 'A\rB']) {
    const built = buildCSV([line(), line({ date: '2024-04-05', name })], none);
    assert.equal(built.text, '');
    assert.match(built.error, /^Row 2024-04-05 /);
    assert.match(built.error, /quote character/);
  }
  assert.equal(buildCSV([line({ name: ' spaced ' })], none).error, undefined);
  assert.equal(buildCSV([line({ name: 'with "quotes" and \'apostrophes\'' })], none).error, undefined);
  const header = buildCSV([line()], settings({ quoteChar: '', mapping: mapping({ isin: 'IS;IN', quantity: 'Q', price: 'P', date: 'D' }) }));
  assert.match(header.error, /^The header line /);
});

test('formula prefix: text starting with = + - @ TAB or CR gets a leading apostrophe, numbers are untouched', () => {
  for (const first of ['=', '+', '-', '@', '\t', '\r']) {
    const out = text([line({ name: `${first}SUM(A1)`, ticker: `${first}T` })], settings({ quoteChar: '"' }));
    // a CR inside the value also makes the cell quoted
    const cell = value => (first === '\r' ? `"${value}"` : value);
    assert.ok(out.includes(`${cell(`'${first}T`)};`), JSON.stringify(first));
    assert.ok(out.includes(cell(`'${first}SUM(A1)`)), JSON.stringify(first));
  }
  assert.ok(text([line({ name: 'a=b', ticker: 'x-y' })]).includes('x-y;IE00B4X9L533;a=b'));
  // the apostrophe makes the value contain the quote character, so a single-quote file escapes it
  assert.ok(text([line({ name: '=1' })], settings({ quoteChar: "'" })).includes("'''=1'"));
  // numbers are never prefixed
  assert.ok(text([line({ quantity: '10.000000', price: '0.5000', amount: '5.00' })]).includes(';10;0,5;02.03.2024;5\r\n'));
});

test('UTF-8 (and Auto) is written with a BOM, Windows-1252 without', () => {
  const bytes = encodeCSV('Größe €\r\n', 'utf-8');
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), '﻿Größe €\r\n');
  assert.deepEqual([...encodeCSV('a', 'auto')], [0xef, 0xbb, 0xbf, 0x61]);
  assert.deepEqual([...encodeCSV('', 'utf-8')], [0xef, 0xbb, 0xbf]);
  assert.deepEqual([...encodeCSV('😀', 'utf-8').subarray(3)], [0xf0, 0x9f, 0x98, 0x80]);
  assert.deepEqual([...encodeCSV('Größe €', 'windows-1252')], [0x47, 0x72, 0xf6, 0xdf, 0x65, 0x20, 0x80]);
});

test('Windows-1252 table: all 256 bytes round-trip through the WHATWG decoder, including 0x80-0x9F and the five C1 bytes', () => {
  const decoder = new TextDecoder('windows-1252');
  for (let byte = 0; byte < 256; byte++) {
    const char = decoder.decode(Uint8Array.of(byte));
    assert.equal(unmappableCharacter(char), '', `0x${byte.toString(16)}`);
    assert.deepEqual([...encodeCSV(char, 'windows-1252')], [byte], `0x${byte.toString(16)} ${JSON.stringify(char)}`);
  }
  // the bytes Microsoft leaves undefined are the C1 controls of the same value (as in the backend decoder)
  for (const byte of [0x81, 0x8d, 0x8f, 0x90, 0x9d]) assert.deepEqual([...encodeCSV(String.fromCharCode(byte), 'windows-1252')], [byte]);
  assert.deepEqual([...encodeCSV('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ', 'windows-1252')], [0x80, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8e, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9e, 0x9f]);
  assert.equal(unmappableCharacter('abc ü'), '');
  assert.equal(unmappableCharacter('ab→c'), '→');
  assert.equal(unmappableCharacter('x😀'), '😀');
  assert.equal(unmappableCharacter('Ł'), 'Ł');
  assert.equal(unmappableCharacter('\u0100'), '\u0100', 'U+0100 is the first code point above the table');
  assert.throws(() => encodeCSV('Ł', 'windows-1252'), /can't be written in Windows-1252/);
});

test('a character Windows-1252 cannot write stops the export and names the row', () => {
  const s = settings({ encoding: 'windows-1252' });
  assert.equal(buildCSV([line({ name: 'Müller €' })], s).error, undefined);
  const built = buildCSV([line(), line({ date: '2024-05-06', name: 'Fonds → Zukunft' })], s);
  assert.equal(built.text, '');
  assert.match(built.error, /^Row 2024-05-06 Fonds → Zukunft: "→" can't be written in Windows-1252/);
  assert.equal(buildCSV([line({ ticker: 'Ł' })], s).error?.startsWith('Row 2024-03-02 iShares Core'), true);
  assert.equal(buildCSV([line()], settings({ encoding: 'windows-1252', mapping: mapping({ isin: 'ISIN→', quantity: 'Q', price: 'P', date: 'D' }) })).error?.startsWith('The header line'), true);
  assert.equal(buildCSV([line({ name: '→' })], settings({ encoding: 'utf-8' })).error, undefined);
});

test('settings are validated like the backend: invalid settings block the export', () => {
  const problems = over => exportSettingsProblems(settings(over));
  assert.deepEqual(problems({}), []);
  assert.ok(problems({ encoding: 'latin1' })[0].startsWith('Encoding'));
  for (const delimiter of ['', ';;', '\n', '\r', '\0', '�']) assert.ok(problems({ delimiter }).some(p => p.startsWith('Delimiter')), JSON.stringify(delimiter));
  assert.deepEqual(problems({ delimiter: '😀' }), []);
  assert.deepEqual(problems({ delimiter: '§', encoding: 'windows-1252' }), [], 'a delimiter inside Windows-1252 is fine');
  const emoji = buildCSV([line()], settings({ delimiter: '😀', encoding: 'windows-1252' }));
  assert.equal(emoji.text, '');
  assert.equal(emoji.error, `Delimiter: "😀" can't be written in Windows-1252.`, 'reported up front, not when Save is clicked');
  assert.ok(problems({ delimiter: ',' }).some(p => p.startsWith('Delimiter')), 'delimiter equals the decimal separator');
  assert.ok(problems({ delimiter: '.' }).some(p => p.startsWith('Delimiter')), 'delimiter equals the thousands separator');
  assert.ok(problems({ delimiter: '"' }).some(p => p.startsWith('Delimiter')), 'delimiter equals the quote character');
  assert.ok(problems({ quoteChar: '`' }).some(p => p.startsWith('Quote')));
  assert.ok(problems({ skipLines: 21 }).some(p => p.startsWith('Skip')));
  assert.ok(problems({ skipLines: -1 }).some(p => p.startsWith('Skip')));
  assert.ok(problems({ decimalSeparator: ';' }).some(p => p.startsWith('Decimal')));
  assert.ok(problems({ thousandsSeparator: ',' }).some(p => p.startsWith('Thousands')), 'thousands equals decimal');
  assert.ok(problems({ dateFormat: 'YYYY' }).some(p => p.startsWith('Date format')));
  assert.ok(problems({ mapping: mapping({ quantity: 'Q', price: 'P', date: 'D' }) }).includes('ISIN: map ISIN or WKN.'));
  assert.deepEqual(problems({ mapping: mapping({ wkn: 'W', quantity: 'Q', price: 'P', date: 'D' }) }), []);
  for (const missing of ['quantity', 'price', 'date']) assert.ok(problems({ mapping: { ...defaultSettings().mapping, [missing]: null } }).some(p => p.includes('required')), missing);
  assert.ok(problems({ mapping: mapping({ isin: 'ISIN', quantity: 'isin ', price: 'P', date: 'D' }) }).some(p => p.includes('only be mapped once')), 'header names compare trimmed and case-insensitively');
  assert.ok(problems({ headerRow: false, mapping: mapping({ isin: 1, quantity: 1, price: 3, date: 4 }) }).some(p => p.includes('only be mapped once')));
  assert.ok(problems({ headerRow: false, mapping: mapping({ isin: 'ISIN', quantity: 2, price: 3, date: 4 }) }).some(p => p.includes('without a header row')));
  assert.ok(problems({ mapping: mapping({ isin: 0, quantity: 'Q', price: 'P', date: 'D' }) }).some(p => p.startsWith('ISIN: map a header')));
  assert.ok(problems({ mapping: mapping({ isin: 10001, quantity: 'Q', price: 'P', date: 'D' }) }).some(p => p.startsWith('ISIN: map a header')));
  assert.ok(problems({ mapping: mapping({ isin: '  ', quantity: 'Q', price: 'P', date: 'D' }) }).some(p => p.startsWith('ISIN: map a header')));
  const blocked = buildCSV([line()], settings({ delimiter: ',' }));
  assert.equal(blocked.text, '');
  assert.match(blocked.error, /Delimiter/);
});

test('warnings: rows without ISIN, ISIN not mapped, shared header names', () => {
  assert.deepEqual(buildCSV([line()], settings()).warnings, []);
  assert.deepEqual(buildCSV([line({ isin: '' })], settings()).warnings, ["1 row has no ISIN and can't be re-imported."]);
  assert.deepEqual(buildCSV([line({ isin: '' }), line({ isin: '', date: '2024-03-03' }), line()], settings()).warnings, ["2 rows have no ISIN and can't be re-imported."]);
  const noIsin = settings({ mapping: mapping({ wkn: 'WKN', ticker: 'Symbol', quantity: 'Q', price: 'P', date: 'D' }) });
  const built = buildCSV([line({ isin: '' })], noIsin);
  assert.equal(built.error, undefined);
  assert.deepEqual(built.warnings, ["ISIN isn't mapped, so this file can't be re-imported with these settings."]);
  assert.ok(built.text.length > 0, 'not blocking');
  const shared = settings({ mapping: mapping({ isin: 'ISIN', ticker: 'Name', date: 1, quantity: 'Q', price: 'P' }) });
  assert.equal(buildCSV([line({ name: 'x' })], shared).warnings.length, 0, 'name unmapped, so no clash');
  const clash = settings({ mapping: mapping({ isin: 'ISIN', ticker: 'Name', name: 6, date: 1, quantity: 'Q', price: 'P' }) });
  assert.match(buildCSV([line()], clash).warnings[0], /share the header "name"/);
});

test('exportRows: inclusive range, oldest first, lines of a transaction stay together and in order', () => {
  // the API order: newest transaction first, stored line order inside a transaction
  const api = [
    { transactionId: 4, date: '2024-05-01', n: 'd1' }, { transactionId: 4, date: '2024-05-01', n: 'd2' },
    { transactionId: 3, date: '2024-04-10', n: 'c1' },
    { transactionId: 2, date: '2024-04-10', n: 'b1' }, { transactionId: 2, date: '2024-04-10', n: 'b2' }, { transactionId: 2, date: '2024-04-10', n: 'b3' },
    { transactionId: 1, date: '2024-03-31', n: 'a1' },
  ];
  const names = (from, to) => exportRows(api, from, to).map(r => r.n);
  assert.deepEqual(names('2024-01-01', '2024-12-31'), ['a1', 'b1', 'b2', 'b3', 'c1', 'd1', 'd2']);
  assert.deepEqual(names('2024-03-31', '2024-04-10'), ['a1', 'b1', 'b2', 'b3', 'c1'], 'both boundaries are included');
  assert.deepEqual(names('2024-04-01', '2024-04-10'), ['b1', 'b2', 'b3', 'c1']);
  assert.deepEqual(names('2024-04-10', '2024-04-10'), ['b1', 'b2', 'b3', 'c1']);
  assert.deepEqual(names('2024-04-11', '2024-04-30'), []);
  assert.deepEqual(names('2024-05-02', '2024-05-01'), []);
  assert.deepEqual(names('2024-05-01', '2024-05-01'), ['d1', 'd2']);
  assert.deepEqual(exportRows([], '2024-01-01', '2024-12-31'), []);
  assert.equal(transactionCount(exportRows(api, '2024-01-01', '2024-12-31')), 4);
  assert.equal(transactionCount([]), 0);
  // a page boundary that splits nothing, but transactions that arrive interleaved are still grouped
  const interleaved = [{ transactionId: 2, date: '2024-02-01', n: 'b1' }, { transactionId: 1, date: '2024-01-01', n: 'a1' }, { transactionId: 2, date: '2024-02-01', n: 'b2' }];
  assert.deepEqual(exportRows(interleaved, '2024-01-01', '2024-12-31').map(r => r.n), ['a1', 'b1', 'b2']);
  // the input array is not modified
  assert.equal(api[0].n, 'd1');
});

test('withIsin joins lines to items by instrument id; a missing instrument or ISIN counts as no ISIN', () => {
  const lines = [{ instrumentId: 1 }, { instrumentId: 2 }, { instrumentId: 3 }];
  assert.deepEqual(withIsin(lines, [{ instrumentId: 1, isin: 'IE00B4X9L533' }, { instrumentId: 2, isin: null }]).map(l => l.isin), ['IE00B4X9L533', '', '']);
});

test('file name: <portfolio>-transactions-<from>_<to>.csv without characters that file systems reject', () => {
  assert.equal(exportFileName('Growth', '2023-01-17', '2024-12-31'), 'Growth-transactions-2023-01-17_2024-12-31.csv');
  assert.equal(exportFileName('My/Portfolio: "A*B"?<>|\\', '2023-01-17', '2024-12-31'), 'MyPortfolio AB-transactions-2023-01-17_2024-12-31.csv');
  assert.equal(exportFileName('a\u0000b\u001fc\u007fd\ne', '2023-01-17', '2024-12-31'), 'abcde-transactions-2023-01-17_2024-12-31.csv');
  assert.equal(exportFileName('Größe €', '2023-01-17', '2024-12-31'), 'Größe €-transactions-2023-01-17_2024-12-31.csv');
  assert.equal(exportFileName('  ', '2023-01-17', '2024-12-31'), 'portfolio-transactions-2023-01-17_2024-12-31.csv');
  assert.equal(exportFileName('///', '2023-01-17', '2024-12-31'), 'portfolio-transactions-2023-01-17_2024-12-31.csv');
});

test('the export path contains no floating point arithmetic', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../lib/csv-export.ts', import.meta.url), 'utf8');
  assert.ok(!/parseFloat|\bNumber\(|toFixed|\bMath\.(round|floor|ceil|trunc)\b|decimal\.js|\bparseInt\(/.test(source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
});
