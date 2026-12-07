import { test as base, expect } from '@playwright/test';
import { csvFile, mockAPI, portfolio } from './fixtures.mjs';
import { assertNoOverflow, captureBrowserErrors } from './helpers.mjs';

const TODAY = '2026-12-06';
const FIRST = '2026-09-01';
const fileName = (from = FIRST, to = TODAY) => `${portfolio.name}-transactions-${from}_${to}.csv`;
const sourceLines = [
  { id: 301, transactionId: 30, instrumentId: 1, date: '2026-11-18', ticker: '=WORLD', name: '=Growth; "München"', quantity: '1.500000', price: '123.4500', amount: '185.18', source: 'MANUAL' },
  { id: 201, transactionId: 20, instrumentId: 2, date: '2026-10-15', ticker: 'AAPL', name: 'Apple Inc.', quantity: '0.125000', price: '100.0000', amount: '12.50', source: 'MANUAL' },
  { id: 101, transactionId: 10, instrumentId: 1, date: FIRST, ticker: 'HMWO.L', name: 'HSBC World', quantity: '2.000000', price: '50.0000', amount: '100.00', source: 'MANUAL' },
  { id: 102, transactionId: 10, instrumentId: 2, date: FIRST, ticker: 'AAPL', name: 'Apple Inc.', quantity: '1.000000', price: '100.0000', amount: '100.00', source: 'MANUAL' },
];
// Hand-written expectations keep the browser contract independent of the exporter.
const germanHeader = 'Symbol;ISIN;Name;Amount;Open Price;Date;Total Invest';
const germanRows = [
  'HMWO.L;IE00B4X9L533;HSBC World;2;50;01.09.2026;100',
  'AAPL;US0378331005;Apple Inc.;1;100;01.09.2026;100',
  'AAPL;US0378331005;Apple Inc.;0,125;100;15.10.2026;12,5',
  '\'=WORLD;IE00B4X9L533;"\'=Growth; ""München""";1,5;123,45;18.11.2026;185,18',
];
const csvBytes = (rows = germanRows) => Buffer.from(`\ufeff${[germanHeader, ...rows].join('\r\n')}\r\n`, 'utf8');

const test = base.extend({
  csvFixture: async ({ page }, use) => {
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    const fixture = {
      lines: structuredClone(sourceLines),
      items: [
        { instrumentId: 1, ticker: 'HMWO.L', isin: 'IE00B4X9L533', wkn: 'NEVER-EXPORT-WKN', name: 'Current world name', type: 'ETF', payDelayDays: 30 },
        { instrumentId: 2, ticker: 'AAPL', isin: 'US0378331005', wkn: 'NEVER-EXPORT-WKN', name: 'Apple Inc.', type: 'STOCK', payDelayDays: 30 },
      ],
      calls: [],
    };
    await page.clock.setFixedTime(new Date(`${TODAY}T11:00:00Z`));
    await page.addInitScript(() => localStorage.setItem('holdings.theme', 'light'));
    await page.route(/\/api\/portfolios\/1\/transactions(?:\?|$)/, route => {
      const request = route.request();
      const url = new URL(request.url());
      fixture.calls.push({ method: request.method(), path: url.pathname, query: Object.fromEntries(url.searchParams) });
      if (request.method() !== 'GET') return route.fallback();
      const pageNumber = Number(url.searchParams.get('page') ?? 1);
      const pageSize = Number(url.searchParams.get('pageSize') ?? 100);
      return route.fulfill({ json: { page: pageNumber, total: fixture.lines.length,
        lines: fixture.lines.slice((pageNumber - 1) * pageSize, pageNumber * pageSize), groups: {} } });
    });
    await page.route('**/api/portfolios/1/items', route => route.request().method() === 'GET'
      ? route.fulfill({ json: fixture.items }) : route.fallback());
    await use(fixture);
    expect(unexpected, 'All requests stay in the API fixtures').toEqual([]);
    expect(fixture.calls.filter(call => call.method !== 'GET'), 'Export never writes portfolio transactions').toEqual([]);
    expect(errors, 'No browser exceptions, hydration failures or console errors').toEqual([]);
  },
});

async function installPicker(page, { abort = false, savedName = '' } = {}) {
  await page.addInitScript(({ abort, savedName }) => {
    window.csvExportQA = { abort, savedName, calls: [], bytes: [], closes: 0 };
    window.showSaveFilePicker = async options => {
      const state = window.csvExportQA;
      state.calls.push({ ...options, activeGesture: navigator.userActivation.isActive });
      if (state.abort) throw new DOMException('Cancelled by the user', 'AbortError');
      return { name: state.savedName || options.suggestedName, createWritable: async () => ({
        write: async bytes => { state.bytes.push(Array.from(bytes)); },
        close: async () => { state.closes++; },
      }) };
    };
  }, { abort, savedName });
}

async function openImport(page) {
  await page.goto('/portfolios/1/import');
  await expect(page.getByRole('heading', { name: 'Import / Export CSV', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose file', exact: true })).toBeEnabled();
}

async function openExport(page) {
  await page.getByRole('button', { name: 'Export transactions', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export transactions', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('From', { exact: true })).toHaveValue(FIRST);
  await expect(dialog.getByLabel('To', { exact: true })).toHaveValue(TODAY);
  return dialog;
}

async function writtenBytes(page) {
  return page.evaluate(() => window.csvExportQA.bytes);
}

test('default dates export every stored line as exact BOM/CRLF CSV through a direct save gesture', async ({ page, csvFixture }) => {
  await installPicker(page, { savedName: 'chosen-by-investor.csv' });
  await openImport(page);
  const dialog = await openExport(page);
  await expect(dialog.getByTestId('csv-export-summary')).toHaveText('3 transactions · 4 rows');
  expect(csvFixture.calls.some(call => call.query.page === '1' && call.query.pageSize === '1')).toBe(true);
  expect(csvFixture.calls.some(call => call.query.page === '1' && call.query.pageSize === '250')).toBe(true);
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('csv-export-status')).toHaveText('Exported 4 rows to chosen-by-investor.csv');
  expect(await writtenBytes(page)).toEqual([Array.from(csvBytes())]);
  expect(await page.evaluate(() => window.csvExportQA.calls)).toEqual([{
    suggestedName: fileName(), types: [{ description: 'CSV file', accept: { 'text/csv': ['.csv'] } }], activeGesture: true,
  }]);
  expect(await page.evaluate(() => window.csvExportQA.closes)).toBe(1);
});

test('narrowed dates include both boundary days and preserve stored line order', async ({ page, csvFixture }) => {
  await installPicker(page);
  await openImport(page);
  const dialog = await openExport(page);
  await dialog.getByLabel('To', { exact: true }).fill('2026-10-15');
  await expect(dialog.getByTestId('csv-export-summary')).toHaveText('2 transactions · 3 rows');
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await writtenBytes(page)).toEqual([Array.from(csvBytes(germanRows.slice(0, 3)))]);
  expect(await page.evaluate(() => window.csvExportQA.calls[0].suggestedName)).toBe(fileName(FIRST, '2026-10-15'));
});

test('From after To blocks saving and never opens a file picker', async ({ page, csvFixture }) => {
  await installPicker(page);
  await openImport(page);
  const dialog = await openExport(page);
  await dialog.getByLabel('From', { exact: true }).fill('2026-11-19');
  await dialog.getByLabel('To', { exact: true }).fill(FIRST);
  await expect(dialog.getByRole('alert')).toHaveText('From must not be after To.');
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.csvExportQA.calls)).toEqual([]);
});

test('an empty inclusive range gives a message and never opens a file picker', async ({ page, csvFixture }) => {
  await installPicker(page);
  await openImport(page);
  const dialog = await openExport(page);
  await dialog.getByLabel('From', { exact: true }).fill('2026-09-02');
  await dialog.getByLabel('To', { exact: true }).fill('2026-10-14');
  await expect(dialog.getByRole('status')).toHaveText('No transactions in this period');
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.csvExportQA.calls)).toEqual([]);
});

test('cancelling the native picker keeps the selected range open and permits retry', async ({ page, csvFixture }) => {
  await installPicker(page, { abort: true });
  await openImport(page);
  const dialog = await openExport(page);
  await dialog.getByLabel('To', { exact: true }).fill('2026-10-15');
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.csvExportQA.calls.length)).toBe(1);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('To', { exact: true })).toHaveValue('2026-10-15');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(page.getByTestId('csv-export-status')).toHaveCount(0);
  expect(await writtenBytes(page)).toEqual([]);
  await page.evaluate(() => { window.csvExportQA.abort = false; });
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await writtenBytes(page)).toEqual([Array.from(csvBytes(germanRows.slice(0, 3)))]);
});

test('without a picker the real download has the suggested name and exact CSV bytes', async ({ page, csvFixture }) => {
  await page.addInitScript(() => {
    delete window.showSaveFilePicker;
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
  });
  await openImport(page);
  const dialog = await openExport(page);
  const downloaded = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(fileName());
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(csvBytes());
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('csv-export-status')).toHaveText(`Exported 4 rows to ${fileName()}`);
  expect(await download.failure()).toBeNull();
  await download.delete();
});

test('an empty portfolio disables export with an accessible explanation', async ({ page, csvFixture }) => {
  csvFixture.lines = [];
  await installPicker(page);
  await openImport(page);
  const button = page.getByRole('button', { name: 'Export transactions', exact: true });
  await expect(button).toBeDisabled();
  await expect(button).toHaveAccessibleDescription('No transactions to export');
  await expect(page.getByText('No transactions to export', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Export transactions', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.csvExportQA.calls)).toEqual([]);
});

test('the tab bar and popup fit the viewport and phone date fields fill their rows', async ({ page, csvFixture }, testInfo) => {
  await installPicker(page);
  await openImport(page);
  const tabs = page.getByRole('navigation', { name: 'Portfolio', exact: true });
  const tab = tabs.getByRole('link', { name: 'Import/Export', exact: true });
  await expect(tab).toHaveAttribute('href', '/portfolios/1/import');
  await expect(tab).toHaveAttribute('aria-current', 'page');
  const caption = tab.locator('.tab-label');
  await expect(caption).toHaveAttribute('data-short', 'CSV');
  await expect(caption).toBeVisible();
  const paintedCaption = await caption.evaluate(element => {
    const text = getComputedStyle(element);
    const short = getComputedStyle(element, '::after');
    return parseFloat(text.fontSize) > 0 ? element.textContent
      : parseFloat(short.fontSize) > 0 ? short.content.replace(/^["']|["']$/g, '') : '';
  });
  expect(paintedCaption).toBe(page.viewportSize().width <= 640 ? 'CSV' : 'Import/Export');
  expect(await tabs.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'Portfolio tabs fit without horizontal scrolling').toBe(true);
  await assertNoOverflow(page, 'CSV tab before opening export');
  const dialog = await openExport(page);
  await expect(dialog.getByLabel('From', { exact: true })).toHaveAttribute('type', 'date');
  await expect(dialog.getByLabel('To', { exact: true })).toHaveAttribute('type', 'date');
  await assertNoOverflow(page, 'CSV export popup');
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'The popup has no internal horizontal overflow').toBe(true);
  if (page.viewportSize().width <= 375) {
    const from = await dialog.getByLabel('From', { exact: true }).boundingBox();
    const to = await dialog.getByLabel('To', { exact: true }).boundingBox();
    const fields = await dialog.locator('.csv-export-dates').boundingBox();
    expect(Math.abs(from.width - fields.width), 'From fills its phone row').toBeLessThanOrEqual(1);
    expect(Math.abs(to.width - fields.width), 'To fills its phone row').toBeLessThanOrEqual(1);
    expect(to.y).toBeGreaterThanOrEqual(from.y + from.height);
  }
  await page.screenshot({ path: testInfo.outputPath(`csv-export-${page.viewportSize().width}.png`), fullPage: true });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export transactions', exact: true })).toBeFocused();
});

test('unsaved comma settings are honored without saving the configuration', async ({ page, csvFixture }) => {
  const settingsWrites = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/users/me/csv-settings' && request.method() !== 'GET') settingsWrites.push(request.method());
  });
  await installPicker(page);
  await openImport(page);
  await page.getByText('Configuration', { exact: true }).click();
  await page.getByLabel('Thousands separator', { exact: true }).selectOption('');
  await page.getByLabel('Decimal separator', { exact: true }).selectOption('.');
  await page.getByLabel('Delimiter', { exact: true }).fill(',');
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
  const dialog = await openExport(page);
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const expected = '\ufeffSymbol,ISIN,Name,Amount,Open Price,Date,Total Invest\r\n'
    + 'HMWO.L,IE00B4X9L533,HSBC World,2,50,01.09.2026,100\r\n'
    + 'AAPL,US0378331005,Apple Inc.,1,100,01.09.2026,100\r\n'
    + 'AAPL,US0378331005,Apple Inc.,0.125,100,15.10.2026,12.5\r\n'
    + '\'=WORLD,IE00B4X9L533,"\'=Growth; ""München""",1.5,123.45,18.11.2026,185.18\r\n';
  expect(await writtenBytes(page)).toEqual([Array.from(Buffer.from(expected, 'utf8'))]);
  expect(settingsWrites).toEqual([]);
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
});

test('invalid on-screen separator settings block export instead of opening the picker', async ({ page, csvFixture }) => {
  await installPicker(page);
  await openImport(page);
  await page.getByText('Configuration', { exact: true }).click();
  await page.getByLabel('Delimiter', { exact: true }).fill(',');
  const dialog = await openExport(page);
  await expect(dialog.getByRole('alert')).toContainText('Delimiter');
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.csvExportQA.calls)).toEqual([]);
});

test('Skip leading lines shows a non-blocking re-import hint only above zero and leaves export bytes unchanged', async ({ page, csvFixture }) => {
  await installPicker(page);
  await openImport(page);
  let dialog = await openExport(page);
  await expect(dialog.getByTestId('csv-export-skiplines-hint')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByText('Configuration', { exact: true }).click();
  await page.getByLabel('Skip leading lines', { exact: true }).fill('2');
  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
  dialog = await openExport(page);
  await expect(dialog.getByTestId('csv-export-skiplines-hint')).toHaveText('Skip leading lines is 2. Set it to 0 before re-importing this file.');
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await writtenBytes(page)).toEqual([Array.from(csvBytes())]);
  await expect(page.getByLabel('Skip leading lines', { exact: true })).toHaveValue('2');

  await page.getByLabel('Skip leading lines', { exact: true }).fill('0');
  dialog = await openExport(page);
  await expect(dialog.getByTestId('csv-export-skiplines-hint')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeEnabled();
});

test('ISIN warnings count exported lines joined to the current portfolio items', async ({ page, csvFixture }) => {
  csvFixture.items[0].isin = '';
  await installPicker(page);
  await openImport(page);
  const dialog = await openExport(page);
  await expect(dialog.getByTestId('csv-export-warning')).toHaveText("2 rows have no ISIN and can't be re-imported.");
  await expect(dialog.getByRole('button', { name: 'Save…', exact: true })).toBeEnabled();
  await dialog.getByLabel('From', { exact: true }).fill('2026-11-18');
  await expect(dialog.getByTestId('csv-export-warning')).toHaveText("1 row has no ISIN and can't be re-imported.");
  await expect(dialog.getByTestId('csv-export-summary')).toHaveText('1 transaction · 1 row');
});

test('export preserves an edited import preview and its leave-page guard', async ({ page, csvFixture }) => {
  await installPicker(page);
  await openImport(page);
  await page.getByLabel('CSV file', { exact: true }).setInputFiles({ name: 'draft.csv', mimeType: 'text/csv', buffer: Buffer.from(csvFile) });
  const amount = page.getByLabel('Row 2 Amount', { exact: true });
  await expect(amount).toBeVisible();
  const validated = page.waitForResponse(response => new URL(response.url()).pathname === '/api/portfolios/1/imports/validate');
  await amount.fill('3');
  await validated;
  await expect(amount).toHaveValue('3');
  const dialog = await openExport(page);
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(amount).toHaveValue('3');
  expect(await writtenBytes(page)).toEqual([Array.from(csvBytes())]);
  const confirmation = page.waitForEvent('dialog');
  const navigation = page.getByRole('navigation', { name: 'Portfolio', exact: true }).getByRole('link', { name: 'Transactions', exact: true }).click();
  const prompt = await confirmation;
  expect(prompt.type()).toBe('confirm');
  expect(prompt.message()).toMatch(/unsaved changes/);
  await prompt.dismiss();
  await navigation;
  await expect(page).toHaveURL(/\/portfolios\/1\/import$/);
  await expect(amount).toHaveValue('3');
});
