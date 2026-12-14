import { test as base, expect } from '@playwright/test';
import { mockTransactionFilter } from './transaction-filter-fixtures.mjs';
import { assertNoOverflow, captureBrowserErrors } from './helpers.mjs';

const test = base.extend({
  filterFixture: async ({ page }, use) => {
    const fixture = await mockTransactionFilter(page);
    const errors = captureBrowserErrors(page);
    try { await use(fixture); }
    finally {
      // Always release deliberately deferred requests, including on assertion failure.
      fixture.hold = () => false;
      for (const held of fixture.held.splice(0)) await held.release().catch(() => {});
      expect(fixture.unexpected, 'All API/auth calls are mocked').toEqual([]);
      const unexpectedErrors = errors.filter(error => !fixture.calls.some(call =>
        fixture.failures.has(`${call.endpoint}:${call.query.instrumentIds ?? 'all'}`)
        && error.startsWith('Failed to load resource: the server responded with a status of 503') && error.includes(call.url)));
      expect(unexpectedErrors, 'No browser exceptions, hydration or unexpected console errors').toEqual([]);
    }
  },
});

const dashboard = page => page.locator('.dashboard');
const caption = page => dashboard(page).getByTestId('transaction-filter-tickers');
const pagination = page => dashboard(page).getByTestId('transaction-pagination-label');
const legend = page => page.getByRole('group', { name: 'Chart positions', exact: true });
const rows = page => dashboard(page).getByTestId('transaction-line');
const tickers = page => rows(page).locator('[data-field="Ticker"] dd');
const warning = page => page.getByTestId('transaction-delete-hidden-warning');

async function open(page) {
  await page.goto('/portfolios/1/dashboard');
  await expect(legend(page).getByRole('button')).toHaveCount(5);
  await expect(dashboard(page)).toHaveAttribute('aria-busy', 'false');
  await expect(rows(page)).toHaveCount(42);
}

async function select(page, fixture, ids) {
  for (const position of fixture.positions) {
    const button = legend(page).getByRole('button', { name: position.name, exact: true });
    if ((await button.getAttribute('aria-pressed') === 'true') !== ids.includes(position.instrumentId)) await button.click();
  }
  await expect(dashboard(page)).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.performance-overview')).toHaveAttribute('aria-busy', 'false');
}

async function showAll(page) {
  await page.getByRole('button', { name: 'Show all', exact: true }).click();
  await expect(caption(page)).toHaveCount(0);
  await expect(dashboard(page)).toHaveAttribute('aria-busy', 'false');
}

test('2 of 5 positions filter mixed groups, summaries and pages in legend order; Show all resets page', async ({ page, filterFixture }) => {
  await open(page);
  await dashboard(page).getByRole('combobox', { name: 'Rows per page', exact: true }).selectOption('10');
  await expect(pagination(page)).toHaveText('Page 1 of 5');
  await dashboard(page).getByRole('button', { name: 'Next', exact: true }).click();
  await expect(pagination(page)).toHaveText('Page 2 of 5');
  await select(page, filterFixture, [5, 9]);
  await expect(caption(page)).toHaveText('Showing: ZZZ, MSFT');
  await expect(pagination(page)).toHaveText('Page 1 of 2');
  await expect(tickers(page)).toHaveText(['ZZZ', 'MSFT', 'ZZZ', 'MSFT', 'ZZZ', 'MSFT', 'ZZZ', 'MSFT', 'ZZZ', 'MSFT']);
  const mixed = dashboard(page).getByRole('region', { name: 'Transaction 80', exact: true });
  await expect(mixed.getByTestId('transaction-line')).toHaveCount(2);
  await expect(mixed.locator('.transaction-performance-total')).toHaveText('Performance: ▲ +40,00 € (+20,00 %)');
  const fields = await caption(page).evaluate(element => ({
    previous: element.previousElementSibling?.textContent,
    next: element.nextElementSibling?.textContent,
  }));
  expect(fields.previous).toContain('Rows per page');
  expect(fields.next).toContain('Fields shown');
  expect(filterFixture.calls.some(call => call.endpoint === 'transactions' && call.query.instrumentIds === '5,9' && call.query.page === '1')).toBe(true);
  await dashboard(page).getByRole('button', { name: 'Next', exact: true }).click();
  await expect(pagination(page)).toHaveText('Page 2 of 2');
  await expect(rows(page)).toHaveCount(8);
  await expect(caption(page)).toHaveText('Showing: ZZZ, MSFT');
  await showAll(page);
  await expect(pagination(page)).toHaveText('Page 1 of 5');
  await expect(tickers(page)).toHaveText(['ZZZ', 'MSFT', 'ZZZ', 'AAPL', 'MSFT', 'VWCE.DE', 'EUNL.DE', 'ZZZ', 'AAPL', 'MSFT']);
  await assertNoOverflow(page, 'Filtered dashboard and toolbar');
});

test('all off gives the explicit table empty state and page 1 of 1, then Show all recovers', async ({ page, filterFixture }) => {
  await open(page);
  await select(page, filterFixture, []);
  await expect(caption(page)).toHaveText('No positions selected');
  await expect(dashboard(page).getByTestId('transaction-empty-selection')).toHaveText('No positions selected. Use the legend to show a position.');
  await expect(rows(page)).toHaveCount(0);
  await expect(pagination(page)).toHaveText('Page 1 of 1');
  await expect(dashboard(page).getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
  await expect(dashboard(page).getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
  await assertNoOverflow(page, 'No positions selected');
  await showAll(page);
  await expect(rows(page)).toHaveCount(42);
});

test('delete counts hidden positions across page splits, uses singular/plural, and deletes the whole group', async ({ page, filterFixture }) => {
  await open(page);
  await dashboard(page).getByRole('combobox', { name: 'Rows per page', exact: true }).selectOption('10');
  // Only 3 of 5 lines of transaction 70 fit page 1. Paging alone hides no positions.
  await dashboard(page).getByRole('button', { name: 'Delete transaction 70', exact: true }).click();
  await expect(warning(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await select(page, filterFixture, [5, 2, 9]);
  // Only 2 of its 3 matching lines fit; exactly 2 unselected lines are hidden.
  await dashboard(page).getByRole('button', { name: 'Delete transaction 60', exact: true }).click();
  await expect(warning(page)).toHaveText('This also deletes 2 lines for positions not shown.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await select(page, filterFixture, [5, 2, 9, 1]);
  await dashboard(page).getByRole('button', { name: 'Delete transaction 80', exact: true }).click();
  await expect(warning(page)).toHaveText('This also deletes 1 line for positions not shown.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await select(page, filterFixture, [5, 9]);
  await dashboard(page).getByRole('button', { name: 'Delete transaction 90', exact: true }).click();
  await expect(warning(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dashboard(page).getByRole('button', { name: 'Delete transaction 80', exact: true }).click();
  await expect(warning(page)).toHaveText('This also deletes 3 lines for positions not shown.');
  await page.getByRole('dialog', { name: 'Delete transaction', exact: true }).getByRole('button', { name: 'Delete transaction', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => filterFixture.deleted).toEqual([80]);
  await expect(dashboard(page).getByRole('region', { name: 'Transaction 80', exact: true })).toHaveCount(0);
  await showAll(page);
  await dashboard(page).getByRole('combobox', { name: 'Rows per page', exact: true }).selectOption('50');
  await expect(rows(page)).toHaveCount(37);
  expect(filterFixture.lines.some(line => line.transactionId === 80)).toBe(false);
});

test('selection survives tabs, leaves saving-plan and CSV export unfiltered, and resets on reload', async ({ page, filterFixture }) => {
  await page.addInitScript(() => {
    window.filterCSV = [];
    window.showSaveFilePicker = async () => ({ name: 'all-transactions.csv', createWritable: async () => ({
      write: async bytes => { window.filterCSV.push(new TextDecoder().decode(bytes)); }, close: async () => {},
    }) });
  });
  await open(page);
  await select(page, filterFixture, [5, 9]);
  const tabs = page.getByRole('navigation', { name: 'Portfolio', exact: true });
  await tabs.getByRole('link', { name: 'Transactions', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Commit transaction', exact: true })).toBeVisible();
  for (const position of filterFixture.positions) await expect(page.getByTestId(`plan-row-${position.instrumentId}`)).toBeVisible();
  await tabs.getByRole('link', { name: 'Import/Export', exact: true }).click();
  await page.getByRole('button', { name: 'Export transactions', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export transactions', exact: true });
  await expect(dialog.getByTestId('csv-export-summary')).toHaveText('9 transactions · 42 rows');
  await dialog.getByRole('button', { name: 'Save…', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const csv = await page.evaluate(() => window.filterCSV[0]);
  expect(csv.split('\r\n').filter(Boolean)).toHaveLength(43);
  for (const position of filterFixture.positions) expect(csv).toContain(`${position.ticker};`);
  expect(filterFixture.calls.some(call => call.endpoint === 'transactions' && call.query.pageSize === '250' && !('instrumentIds' in call.query))).toBe(true);
  // The Next dev indicator covers the bottom-left phone tab. Native keyboard
  // navigation exercises the same link in both dev and standalone production.
  await tabs.getByRole('link', { name: 'Dashboard', exact: true }).press('Enter');
  await expect(caption(page)).toHaveText('Showing: ZZZ, MSFT');
  await expect(rows(page)).toHaveCount(18);
  await page.reload();
  await expect(caption(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(42);
});

test('long selected ticker text wraps inside the toolbar at phone widths', async ({ page, filterFixture }, testInfo) => {
  const long = ['LONG.TICKER.FIRST', 'LONG.TICKER.SECOND', 'LONG.TICKER.THIRD', 'LONG.TICKER.FOURTH'];
  filterFixture.positions.slice(0, 4).forEach((position, index) => { position.ticker = long[index]; });
  await open(page);
  await select(page, filterFixture, [5, 2, 9, 1]);
  await expect(caption(page)).toHaveText(`Showing: ${long.join(', ')}`);
  await assertNoOverflow(page, 'Long selected tickers');
  const geometry = await caption(page).evaluate(element => {
    const style = getComputedStyle(element);
    return { height: element.getBoundingClientRect().height, lineHeight: parseFloat(style.lineHeight),
      scroll: element.scrollWidth, client: element.clientWidth };
  });
  expect(geometry.scroll).toBeLessThanOrEqual(geometry.client + 1);
  if (page.viewportSize().width <= 375) expect(geometry.height).toBeGreaterThan(geometry.lineHeight * 1.5);
  await page.screenshot({ path: testInfo.outputPath('transaction-filter-wrap.png'), fullPage: true });
});

test('Fields shown popup stays inside the viewport after the filtered toolbar wraps', async ({ page, filterFixture }) => {
  filterFixture.positions.slice(0, 4).forEach((position, index) => { position.ticker = `LONG.TICKER.NUMBER.${index + 1}`; });
  await open(page);
  const fields = dashboard(page).locator('.table-columns');
  for (const ids of [filterFixture.positions.map(position => position.instrumentId), [], [5, 2, 9, 1]]) {
    await select(page, filterFixture, ids);
    await fields.locator('summary').click();
    await expect(fields).toHaveAttribute('open', '');
    const panel = await fields.locator('.column-options').boundingBox();
    expect(panel?.x, 'Fields shown left edge stays on screen').toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width, 'Fields shown right edge stays on screen').toBeLessThanOrEqual(page.viewportSize().width);
    await assertNoOverflow(page, 'Opened Fields shown under a filtered toolbar');
    await fields.locator('summary').click();
  }
});

test('failed new chart selection reverts an applied filter and a late candidate table response cannot win', async ({ page, filterFixture }) => {
  await open(page);
  await select(page, filterFixture, [5, 9]);
  await expect(rows(page)).toHaveCount(18);
  filterFixture.failures.add('performance:9');
  filterFixture.hold = call => call.query.instrumentIds === '9';
  await legend(page).getByRole('button', { name: filterFixture.positions[0].name, exact: true }).click();
  await expect.poll(() => filterFixture.held.map(call => call.endpoint).sort()).toEqual(['performance', 'transactions']);
  const performance = filterFixture.held.find(call => call.endpoint === 'performance');
  const transactions = filterFixture.held.find(call => call.endpoint === 'transactions');
  await performance.release();
  filterFixture.held = filterFixture.held.filter(call => call !== performance);
  await expect(dashboard(page).getByRole('alert')).toContainText('Could not update the chart selection.');
  await expect(caption(page)).toHaveText('Showing: ZZZ, MSFT');
  await expect(rows(page)).toHaveCount(18);
  await expect(dashboard(page)).toHaveAttribute('aria-busy', 'false');
  await transactions.release();
  filterFixture.held = filterFixture.held.filter(call => call !== transactions);
  // The held response has now completed; a render boundary settles any callbacks.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(tickers(page)).toHaveText(Array.from({ length: 9 }, () => ['ZZZ', 'MSFT']).flat());
  await expect(caption(page)).toHaveText('Showing: ZZZ, MSFT');
  await expect(pagination(page)).toHaveText('Page 1 of 1');
});
