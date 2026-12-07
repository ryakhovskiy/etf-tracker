import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/portfolios/1/import' });
for (const key of ['window', 'document', 'HTMLElement', 'Node', 'MutationObserver', 'HTMLDialogElement', 'sessionStorage']) globalThis[key] = dom.window[key];
globalThis.self = dom.window;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
HTMLDialogElement.prototype.showModal = function () { this.open = true; };
HTMLDialogElement.prototype.close = function () { this.open = false; };
const { render, screen, fireEvent, waitFor, cleanup, within, act } = await import('@testing-library/react');
const { CSVExport } = await import('../components/csv-export.tsx');
const { CSVImport } = await import('../components/csv-import.tsx');
const { PortfolioUpdatesProvider } = await import('../components/portfolio-updates.tsx');
const { defaultSettings } = await import('../lib/csv-import.ts');
const { today } = await import('../lib/transactions.ts');

const originalUserAgent = dom.window.navigator.userAgent;
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete dom.window.showSaveFilePicker;
  for (const key of ['userAgent', 'platform', 'maxTouchPoints']) delete dom.window.navigator[key];
  delete dom.window.navigator.canShare;
  delete dom.window.navigator.share;
});

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const items = [
  { instrumentId: 1, ticker: 'EUNL', isin: 'IE00B4X9L533', name: 'iShares Core', type: 'ETF' },
  { instrumentId: 2, ticker: 'OLD', isin: null, name: 'Legacy Fund', type: 'ETF' },
];
// the API order: newest transaction first
const apiLines = [
  { id: 4, transactionId: 3, instrumentId: 1, date: '2024-06-03', ticker: 'EUNL', name: 'iShares Core', amount: '250.00', quantity: '2.500000', price: '100.0000' },
  { id: 3, transactionId: 2, instrumentId: 2, date: '2024-04-02', ticker: 'OLD', name: 'Legacy Fund', amount: '10.00', quantity: '1.000000', price: '10.0000' },
  { id: 2, transactionId: 1, instrumentId: 1, date: '2024-01-05', ticker: 'EUNL', name: 'iShares Core', amount: '50.00', quantity: '0.500000', price: '100.0000' },
  { id: 1, transactionId: 1, instrumentId: 1, date: '2024-01-05', ticker: 'EUNL', name: 'iShares Core', amount: '100.00', quantity: '1.000000', price: '100.0000' },
];
// transaction 1 has two lines; the API returns them in stored order, the first stored line first
apiLines.splice(2, 2, apiLines[3], apiLines[2]);

function mockAPI(t, { lines = apiLines, itemList = items, failItems = false } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    url = String(url).replace(/^https?:\/\/[^/]+/, '');
    calls.push(url);
    const m = /\/transactions\?page=(\d+)&pageSize=(\d+)/.exec(url);
    if (m) {
      const page = Number(m[1]), size = Number(m[2]);
      return json({ lines: lines.slice((page - 1) * size, page * size), total: lines.length, page, groups: {} });
    }
    if (url.endsWith('/items')) return failItems ? json({ error: { code: 'X', message: 'Items failed' } }, 500) : json(itemList);
    if (url.endsWith('/csv-settings')) return json({ settings: defaultSettings(), saved: false });
    throw new Error(url);
  });
  return calls;
}

function mountDialog(props = {}) {
  const spies = { closed: 0, done: [] };
  const view = render(React.createElement(CSVExport, { id: '1', name: 'Growth', settings: defaultSettings(), close: () => { spies.closed++; }, done: (m) => spies.done.push(m), ...props }));
  return { view, spies };
}
// One turn of the event loop inside act(): every pending promise chain (no timers involved) and React update has settled afterwards.
const settle = () => act(() => new Promise((resolve) => setImmediate(resolve)));
const dialog = () => screen.getByTestId('csv-export-dialog');
const saveButton = () => within(dialog()).getByRole('button', { name: 'Save…' });
const ready = () => waitFor(() => assert.ok(screen.queryByText('Loading transactions…') === null && screen.queryByLabelText('From') !== null), { timeout: 3000 });
const decode = (bytes) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
const abort = () => Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
const stubPicker = (impl) => {
  const picked = { options: null, written: [], closed: false };
  dom.window.showSaveFilePicker = async (options) => {
    picked.options = options;
    if (impl) await impl();
    return { name: 'chosen-name.csv', createWritable: async () => ({ write: async (data) => { picked.written.push(data); }, close: async () => { picked.closed = true; } }) };
  };
  return picked;
};

test('opens with all transactions loaded, From = first date, To = today, a summary and the ISIN warning', async (t) => {
  const calls = mockAPI(t);
  mountDialog();
  assert.ok(screen.getByText('Loading transactions…'));
  await ready();
  assert.equal(screen.getByLabelText('From').value, '2024-01-05');
  assert.equal(screen.getByLabelText('To').value, today());
  assert.equal(screen.getByLabelText('From').type, 'date');
  assert.equal(screen.getByTestId('csv-export-summary').textContent, '3 transactions · 4 rows');
  assert.equal(screen.getByTestId('csv-export-warning').textContent, "1 row has no ISIN and can't be re-imported.");
  assert.equal(saveButton().disabled, false);
  assert.deepEqual(calls, ['/api/portfolios/1/transactions?page=1&pageSize=250', '/api/portfolios/1/items']);
  assert.equal(dialog().getAttribute('aria-label'), 'Export transactions');
});

test('From after To disables Save with a message; fixing the range enables it again', async (t) => {
  mockAPI(t);
  mountDialog();
  await ready();
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2025-01-01' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-12-31' } });
  assert.ok(screen.getByText('From must not be after To.'));
  assert.equal(saveButton().disabled, true);
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2024-12-31' } });
  assert.ok(screen.queryByText('From must not be after To.') === null);
  assert.ok(screen.getByText('No transactions in this period'), 'one day without transactions is an empty range, not an error');
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '' } });
  assert.ok(screen.getByText('Choose both dates.'));
  assert.equal(saveButton().disabled, true);
});

test('an empty range says so and Save stays disabled, so no dialog opens', async (t) => {
  mockAPI(t);
  const picked = stubPicker();
  mountDialog();
  await ready();
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2024-02-01' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-03-01' } });
  assert.ok(screen.getByText('No transactions in this period'));
  assert.ok(screen.queryByTestId('csv-export-summary') === null);
  assert.equal(saveButton().disabled, true);
  fireEvent.click(saveButton());
  assert.equal(picked.options, null);
});

test('range boundaries are inclusive and the summary follows the range', async (t) => {
  mockAPI(t);
  mountDialog();
  await ready();
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2024-04-02' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-06-03' } });
  assert.equal(screen.getByTestId('csv-export-summary').textContent, '2 transactions · 2 rows');
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-04-02' } });
  assert.equal(screen.getByTestId('csv-export-summary').textContent, '1 transaction · 1 row');
  assert.ok(screen.queryByTestId('csv-export-warning') !== null, 'the no-ISIN row is in this range');
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2024-06-03' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-06-03' } });
  assert.equal(screen.getByTestId('csv-export-summary').textContent, '1 transaction · 1 row');
  assert.ok(screen.queryByTestId('csv-export-warning') === null);
});

test('Save opens the save dialog with the suggested name and writes the exact bytes, then closes with a status', async (t) => {
  mockAPI(t);
  const picked = stubPicker();
  const { spies } = mountDialog();
  await ready();
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-12-31' } });
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  assert.equal(picked.options.suggestedName, 'Growth-transactions-2024-01-05_2024-12-31.csv');
  assert.deepEqual(picked.options.types, [{ description: 'CSV file', accept: { 'text/csv': ['.csv'] } }]);
  assert.equal(picked.written.length, 1);
  assert.ok(picked.written[0] instanceof Uint8Array);
  assert.deepEqual([...picked.written[0].subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
  assert.equal(decode(picked.written[0]), [
    '﻿Symbol;ISIN;Name;Amount;Open Price;Date;Total Invest',
    'EUNL;IE00B4X9L533;iShares Core;1;100;05.01.2024;100',
    'EUNL;IE00B4X9L533;iShares Core;0,5;100;05.01.2024;50',
    'OLD;;Legacy Fund;1;10;02.04.2024;10',
    'EUNL;IE00B4X9L533;iShares Core;2,5;100;03.06.2024;250',
    '',
  ].join('\r\n'));
  assert.equal(picked.closed, true);
  assert.deepEqual(spies.done, ['Exported 4 rows to chosen-name.csv'], 'the name the user chose in the dialog');
});

test('Save is called straight from the click: the picker runs before any await', async (t) => {
  mockAPI(t);
  let calledInClick = false;
  stubPicker();
  const original = dom.window.showSaveFilePicker;
  dom.window.showSaveFilePicker = (options) => { calledInClick = inClick; return original(options); };
  let inClick = false;
  mountDialog();
  await ready();
  const button = saveButton();
  button.addEventListener('click', () => { inClick = true; queueMicrotask(() => { inClick = false; }); }, { capture: true });
  fireEvent.click(button);
  assert.equal(calledInClick, true, 'showSaveFilePicker is invoked synchronously in the click task');
});

test('cancelling the save dialog does nothing: the pop-up stays open and Save works again', async (t) => {
  mockAPI(t);
  let attempt = 0;
  const picked = stubPicker(async () => { if (++attempt === 1) throw abort(); });
  const { spies } = mountDialog();
  await ready();
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(attempt, 1));
  await settle();
  assert.equal(spies.closed, 0);
  assert.deepEqual(spies.done, []);
  assert.ok(screen.queryByRole('alert') === null, 'a cancel is not an error');
  assert.equal(picked.written.length, 0);
  assert.equal(saveButton().disabled, false);
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  assert.equal(picked.written.length, 1);
});

test('another failure while saving is shown and keeps the pop-up open', async (t) => {
  mockAPI(t);
  stubPicker(async () => { throw Object.assign(new Error('Disk full'), { name: 'NotAllowedError' }); });
  const { spies } = mountDialog();
  await ready();
  fireEvent.click(saveButton());
  await screen.findByText('Saving failed: Disk full');
  assert.equal(spies.closed, 0);
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2024-12-30' } });
  assert.ok(screen.queryByText('Saving failed: Disk full') === null, 'changing the range clears the old error');
});

function stubDownload(t) {
  const clicks = [];
  const blobs = [];
  t.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', function () { clicks.push({ download: this.download, href: this.href, attached: this.isConnected }); });
  t.mock.method(URL, 'createObjectURL', (blob) => { blobs.push(blob); return 'blob:test/1'; });
  const revoked = [];
  t.mock.method(URL, 'revokeObjectURL', (url) => revoked.push(url));
  return { clicks, blobs, revoked };
}

test('without a save dialog the file is downloaded under the suggested name, through a detached link', async (t) => {
  mockAPI(t);
  const { clicks, blobs } = stubDownload(t);
  const { spies } = mountDialog({ settings: { ...defaultSettings(), encoding: 'windows-1252' } });
  await ready();
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  assert.deepEqual(clicks, [{ download: `Growth-transactions-2024-01-05_${today()}.csv`, href: 'blob:test/1', attached: false }]);
  assert.equal(blobs[0].type, 'text/csv');
  const bytes = new Uint8Array(await blobs[0].arrayBuffer());
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'Windows-1252 has no BOM');
  assert.ok(decode(bytes).startsWith('Symbol;ISIN;'));
  assert.deepEqual(spies.done, [`Exported 4 rows to Growth-transactions-2024-01-05_${today()}.csv`]);
});

function pretendDevice({ userAgent, platform, maxTouchPoints }) {
  for (const [key, value] of Object.entries({ userAgent, platform, maxTouchPoints })) Object.defineProperty(dom.window.navigator, key, { configurable: true, value });
}

test('on iPhone and iPad the share sheet saves the file; cancelling it keeps the pop-up open', async (t) => {
  for (const device of [
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 },
  ]) {
    cleanup();
    pretendDevice(device);
    mockAPI(t);
    const { clicks } = stubDownload(t);
    const shared = [];
    let refuse = true;
    dom.window.navigator.canShare = (data) => data.files.length === 1;
    dom.window.navigator.share = async (data) => { shared.push(data); if (refuse) throw abort(); };
    const { spies } = mountDialog();
    await ready();
    fireEvent.click(saveButton());
    await waitFor(() => assert.equal(shared.length, 1));
    await settle();
    assert.equal(spies.closed, 0, 'cancel keeps the pop-up open');
    assert.equal(clicks.length, 0, 'cancel does not fall back to a download');
    refuse = false;
    fireEvent.click(saveButton());
    await waitFor(() => assert.equal(spies.closed, 1));
    assert.equal(clicks.length, 0);
    const file = shared[1].files[0];
    assert.equal(file.name, `Growth-transactions-2024-01-05_${today()}.csv`);
    assert.equal(file.type, 'text/csv');
    assert.equal(decode(new Uint8Array(await file.arrayBuffer())).split('\r\n')[0], '﻿Symbol;ISIN;Name;Amount;Open Price;Date;Total Invest');
    t.mock.reset();
  }
});

test('desktop Safari (a Mac without touch) downloads instead of using the share sheet', async (t) => {
  pretendDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 });
  mockAPI(t);
  const { clicks } = stubDownload(t);
  let shared = 0;
  dom.window.navigator.canShare = () => true;
  dom.window.navigator.share = async () => { shared++; };
  const { spies } = mountDialog();
  await ready();
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  assert.equal(shared, 0);
  assert.equal(clicks.length, 1);
});

test('an iPhone that cannot share files, or whose share sheet is refused for another reason, downloads', async (t) => {
  pretendDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15', platform: 'iPhone', maxTouchPoints: 5 });
  mockAPI(t);
  const { clicks } = stubDownload(t);
  dom.window.navigator.canShare = () => false;
  const { spies } = mountDialog();
  await ready();
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  assert.equal(clicks.length, 1);
  cleanup();
  dom.window.navigator.canShare = () => true;
  dom.window.navigator.share = async () => { throw Object.assign(new Error('expired'), { name: 'NotAllowedError' }); };
  const second = mountDialog();
  await ready();
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(second.spies.closed, 1));
  assert.equal(clicks.length, 2);
});

test('more than 250 lines are loaded page by page', async (t) => {
  const many = Array.from({ length: 600 }, (_, i) => ({ id: 600 - i, transactionId: 600 - i, instrumentId: 1, date: '2024-01-05', ticker: 'EUNL', name: 'iShares Core', amount: '10.00', quantity: `${600 - i}.000000`, price: `${(i % 7) + 1}.0000` }));
  const calls = mockAPI(t, { lines: many });
  const picked = stubPicker();
  const { spies } = mountDialog();
  await ready();
  assert.deepEqual(calls.filter((u) => u.includes('/transactions')), [1, 2, 3].map((p) => `/api/portfolios/1/transactions?page=${p}&pageSize=250`));
  assert.equal(screen.getByTestId('csv-export-summary').textContent, '600 transactions · 600 rows');
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  const rows = decode(picked.written[0]).split('\r\n');
  assert.equal(rows.length, 602, 'header, 600 rows and the final line break');
  assert.ok(rows[1].includes(';1;'), 'oldest first');
  assert.ok(rows[600].includes(';600;'));
});

test('blocking problems stop the export: an invalid setting, a value that cannot be written', async (t) => {
  mockAPI(t);
  mountDialog({ settings: { ...defaultSettings(), delimiter: ',' } });
  await ready();
  assert.match(screen.getByRole('alert').textContent, /Delimiter: must differ/);
  assert.equal(saveButton().disabled, true);
  cleanup();
  mockAPI(t, { lines: [{ ...apiLines[0], name: 'A;B' }], itemList: items });
  mountDialog({ settings: { ...defaultSettings(), quoteChar: '' } });
  await ready();
  assert.match(screen.getByRole('alert').textContent, /^Row 2024-06-03 A;B has no quote character/);
  assert.equal(saveButton().disabled, true);
  cleanup();
  mockAPI(t, { lines: [{ ...apiLines[0], name: 'Fonds → Zukunft' }] });
  mountDialog({ settings: { ...defaultSettings(), encoding: 'windows-1252' } });
  await ready();
  assert.match(screen.getByRole('alert').textContent, /"→" can't be written in Windows-1252/);
  assert.equal(saveButton().disabled, true);
});

test('Skip leading lines above 0 shows a hint; Save stays enabled and the file has no extra lines', async (t) => {
  mockAPI(t);
  const picked = stubPicker();
  const { spies } = mountDialog({ settings: { ...defaultSettings(), skipLines: 2 } });
  await ready();
  assert.equal(screen.getByTestId('csv-export-skiplines-hint').textContent, 'Skip leading lines is 2. Set it to 0 before re-importing this file.');
  assert.equal(screen.queryAllByTestId('csv-export-warning').length, 1, 'the hint is not one of the warnings');
  assert.equal(saveButton().disabled, false);
  fireEvent.click(saveButton());
  await waitFor(() => assert.equal(spies.closed, 1));
  assert.equal(decode(picked.written[0]), [
    '\uFEFFSymbol;ISIN;Name;Amount;Open Price;Date;Total Invest',
    'EUNL;IE00B4X9L533;iShares Core;1;100;05.01.2024;100',
    'EUNL;IE00B4X9L533;iShares Core;0,5;100;05.01.2024;50',
    'OLD;;Legacy Fund;1;10;02.04.2024;10',
    'EUNL;IE00B4X9L533;iShares Core;2,5;100;03.06.2024;250',
    '',
  ].join('\r\n'), 'the header is the first line: no empty lines are written before it');
});

test('Skip leading lines at 0 shows no hint', async (t) => {
  mockAPI(t);
  mountDialog();
  await ready();
  assert.ok(screen.queryByTestId('csv-export-skiplines-hint') === null);
});

test('the hint also shows next to a blocking problem', async (t) => {
  mockAPI(t);
  mountDialog({ settings: { ...defaultSettings(), skipLines: 1, delimiter: ',' } });
  await ready();
  assert.equal(screen.getByTestId('csv-export-skiplines-hint').textContent, 'Skip leading lines is 1. Set it to 0 before re-importing this file.');
  assert.equal(saveButton().disabled, true);
});

test('ISIN not mapped is a warning, not a blocker; a missing item counts as no ISIN', async (t) => {
  mockAPI(t, { itemList: [] });
  const noIsin = { ...defaultSettings(), mapping: { ...defaultSettings().mapping, isin: null } };
  mountDialog({ settings: noIsin });
  await ready();
  assert.equal(screen.getByTestId('csv-export-warning').textContent, "ISIN isn't mapped, so this file can't be re-imported with these settings.");
  assert.equal(saveButton().disabled, false);
  cleanup();
  mockAPI(t, { itemList: [] });
  mountDialog();
  await ready();
  assert.equal(screen.getByTestId('csv-export-warning').textContent, "4 rows have no ISIN and can't be re-imported.");
});

test('a failed load is reported and Save is unavailable; Cancel and Escape close the pop-up', async (t) => {
  mockAPI(t, { failItems: true });
  const { spies } = mountDialog();
  await screen.findByText('Items failed');
  assert.equal(saveButton().disabled, true);
  fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
  assert.equal(spies.closed, 1);
  fireEvent(dialog(), new dom.window.Event('cancel', { cancelable: true }));
  assert.equal(spies.closed, 2);
});

// ---- the import tab -------------------------------------------------------------------------------------------------

const mountTab = (props = {}) => render(React.createElement(PortfolioUpdatesProvider, { activeTab: 'import' }, React.createElement(CSVImport, { id: '1', name: 'Growth', ...props })));

test('import tab: heading, and the Export button sits next to Choose file', async (t) => {
  mockAPI(t);
  mountTab();
  const choose = await screen.findByRole('button', { name: 'Choose file' });
  const exportButton = screen.getByRole('button', { name: 'Export transactions' });
  assert.ok(screen.getByRole('heading', { name: 'Import / Export CSV' }));
  assert.ok(choose.parentElement === exportButton.parentElement);
  await waitFor(() => assert.equal(exportButton.disabled, false));
});

test('import tab: an empty portfolio disables Export and shows the hint', async (t) => {
  const calls = mockAPI(t, { lines: [] });
  mountTab();
  const exportButton = await screen.findByRole('button', { name: 'Export transactions' });
  await screen.findByText('No transactions to export');
  assert.equal(exportButton.disabled, true);
  assert.equal(exportButton.getAttribute('aria-describedby'), screen.getByText('No transactions to export').id);
  assert.ok(calls.includes('/api/portfolios/1/transactions?page=1&pageSize=1'));
  fireEvent.click(exportButton);
  assert.ok(screen.queryByTestId('csv-export-dialog') === null);
});

test('import tab: Export uses the on-screen settings, saved or not, leaves the draft alone and reports the result', async (t) => {
  const calls = mockAPI(t);
  const picked = stubPicker();
  mountTab();
  await screen.findByRole('button', { name: 'Choose file' });
  fireEvent.click(screen.getByText('Configuration', { selector: 'summary' }));
  fireEvent.change(screen.getByLabelText('Delimiter'), { target: { value: '|' } });
  fireEvent.change(screen.getByLabelText('Date format'), { target: { value: 'YYYY-MM-DD' } });
  await screen.findByText('Unsaved changes');
  const before = calls.length;
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Export transactions' }).disabled, false));
  fireEvent.click(screen.getByRole('button', { name: 'Export transactions' }));
  await ready();
  fireEvent.click(saveButton());
  await screen.findByText('Exported 4 rows to chosen-name.csv');
  assert.equal(screen.getByTestId('csv-export-status').textContent, 'Exported 4 rows to chosen-name.csv');
  assert.ok(screen.queryByTestId('csv-export-dialog') === null || !screen.getByTestId('csv-export-dialog').open, 'the pop-up closed');
  assert.equal(decode(picked.written[0]).split('\r\n')[1], 'EUNL|IE00B4X9L533|iShares Core|1|100|2024-01-05|100');
  assert.equal(screen.getByLabelText('Delimiter').value, '|', 'the unsaved settings are still on screen');
  assert.ok(screen.getByText('Unsaved changes'));
  assert.ok(calls.slice(before).every((u) => !u.includes('csv-settings') && !u.includes('/imports')), 'nothing is saved or imported');
});

test('import tab: the download does not trigger the leave-page guard of unsaved settings', async (t) => {
  mockAPI(t);
  const downloads = [];
  // like a browser: the click event is dispatched on the anchor, and bubbles only if the anchor is in the document
  t.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', function () {
    this.addEventListener('click', (e) => e.preventDefault());
    downloads.push(this.download);
    this.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  t.mock.method(URL, 'createObjectURL', () => 'blob:test/1');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  let confirmed = 0;
  t.mock.method(dom.window, 'confirm', () => { confirmed++; return false; });
  mountTab();
  await screen.findByRole('button', { name: 'Choose file' });
  fireEvent.click(screen.getByText('Configuration', { selector: 'summary' }));
  fireEvent.change(screen.getByLabelText('Date format'), { target: { value: 'YYYY-MM-DD' } });
  await screen.findByText('Unsaved changes');
  // positive control: the guard does ask when an attached link is clicked
  const link = document.createElement('a');
  link.href = '/portfolios/1/dashboard';
  document.body.append(link);
  link.addEventListener('click', (e) => e.preventDefault());
  link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(confirmed, 1);
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Export transactions' }).disabled, false));
  fireEvent.click(screen.getByRole('button', { name: 'Export transactions' }));
  await ready();
  fireEvent.click(saveButton());
  await screen.findByText(/^Exported 4 rows to Growth-transactions-/);
  assert.equal(downloads.length, 1);
  assert.equal(confirmed, 1, 'no further confirmation for the export download');
});

test('import tab: the count refreshes when the portfolio changes', async (t) => {
  let total = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/csv-settings')) return json({ settings: defaultSettings(), saved: false });
    if (url.includes('/transactions?')) return json({ lines: [], total, page: 1, groups: {} });
    throw new Error(url);
  });
  const { PortfolioUpdatesProvider: Provider, usePortfolioUpdates } = await import('../components/portfolio-updates.tsx');
  let announce = () => {};
  const Announcer = () => { announce = usePortfolioUpdates().changed; return null; };
  render(React.createElement(Provider, { activeTab: 'import' }, React.createElement(Announcer), React.createElement(CSVImport, { id: '1', name: 'Growth' })));
  await screen.findByText('No transactions to export');
  total = 3;
  announce();
  await waitFor(() => assert.ok(screen.queryByText('No transactions to export') === null));
  assert.equal(screen.getByRole('button', { name: 'Export transactions' }).disabled, false);
});

test('import tab: if the count cannot be loaded the button stays usable', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/csv-settings')) return json({ settings: defaultSettings(), saved: false });
    return json({ error: { code: 'X', message: 'down' } }, 500);
  });
  mountTab();
  const button = await screen.findByRole('button', { name: 'Export transactions' });
  await settle();
  assert.equal(button.disabled, false);
  assert.ok(screen.queryByText('No transactions to export') === null);
});

test('import tab: the hint reflects the unsaved Skip leading lines on screen', async (t) => {
  mockAPI(t);
  mountTab();
  await screen.findByRole('button', { name: 'Choose file' });
  fireEvent.click(screen.getByText('Configuration', { selector: 'summary' }));
  fireEvent.change(screen.getByLabelText('Skip leading lines'), { target: { value: '3' } });
  await screen.findByText('Unsaved changes');
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Export transactions' }).disabled, false));
  fireEvent.click(screen.getByRole('button', { name: 'Export transactions' }));
  await ready();
  assert.equal(screen.getByTestId('csv-export-skiplines-hint').textContent, 'Skip leading lines is 3. Set it to 0 before re-importing this file.');
  assert.equal(saveButton().disabled, false);
});
