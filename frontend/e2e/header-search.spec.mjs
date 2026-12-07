import { test, expect } from '@playwright/test';
import { mockHeaderSearch } from './header-search-fixtures.mjs';
import { searchLocal, searchOnline } from '../tests/fixtures/header-search.mjs';
import { assertNoOverflow, captureBrowserErrors, ready } from './helpers.mjs';

const header = page => page.getByTestId('header-search');
const field = page => header(page).getByRole('combobox', { name: 'Search stocks and ETFs' });
const rows = page => header(page).getByRole('row');
async function openSearch(page) {
  if (page.viewportSize().width <= 640) await page.getByTestId('header-search-toggle').click();
  await expect(field(page)).toBeVisible();
  await field(page).focus();
}
const requests = (fixture, path) => fixture.calls.filter(call => call.path === path);
async function assertMetadataFits(page) {
  const clipped = await header(page).locator('.option-meta').evaluateAll(elements => elements
    .filter(element => element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1)
    .map(element => element.textContent));
  expect(clipped, 'Ticker, ISIN and exchange must remain fully readable').toEqual([]);
}
async function freezeClock(page) {
  await page.clock.install();
  // install() alone still advances with wall time between driver commands.
  // Freeze before typing so the 299/300 and 999/1000 boundaries are exact.
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
}

test('three characters show local then automatic online rows, star an unheld title in place and open its ticker', async ({ page }) => {
  const fixture = await mockHeaderSearch(page);
  const errors = captureBrowserErrors(page);
  try {
    await page.goto('/');
    await ready(page, 'portfolios');
    await openSearch(page);
    await freezeClock(page);
    await field(page).fill('st');
    await page.clock.runFor(1500);
    expect(requests(fixture, '/api/instruments/search')).toHaveLength(0);
    expect(requests(fixture, '/api/instruments/search/online')).toHaveLength(0);
    await field(page).fill('sto');
    await page.clock.runFor(299);
    expect(requests(fixture, '/api/instruments/search')).toHaveLength(0);
    await page.clock.runFor(1);
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('FLAT');
    await expect(rows(page).first()).toContainText('DE0007164600');
    await expect(rows(page).first()).toContainText('GR');
    await page.clock.runFor(699);
    expect(requests(fixture, '/api/instruments/search/online')).toHaveLength(0);
    await page.clock.runFor(1);
    await expect(rows(page)).toHaveCount(2);
    expect(requests(fixture, '/api/instruments/search/online')).toHaveLength(1);
    expect(requests(fixture, '/api/instruments/search/online')[0].query).toEqual({ q: 'sto' });
    await expect(header(page).getByRole('status').filter({ hasText: '2 results' })).toHaveCount(1);
    const online = rows(page).filter({ hasText: 'EMPTY' });
    await expect(online).toContainText('NASDAQ');
    await online.getByRole('button', { name: `Add ${searchOnline.name} to favorites`, exact: true }).click();
    await expect(online.getByRole('button', { name: `Remove ${searchOnline.name} from favorites`, exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => fixture.api.ids).toEqual([3]);
    expect(fixture.members).not.toContain(3);
    await expect(page.getByTestId('favorite-tile')).toHaveCount(1);
    await expect(page.getByTestId('favorite-tile')).toContainText(searchOnline.name);
    await expect(page).toHaveURL(/\/$/);
    await assertNoOverflow(page, 'header results and long online instrument');
    await online.getByRole('gridcell').first().click();
    await expect(page).toHaveURL(/\/instruments\/3$/);
    await expect(page.getByRole('heading', { name: searchOnline.name, exact: true })).toBeVisible();
    await expect(page.getByTestId('buy-marker')).toHaveCount(0);
    await expect(page.getByText(/buy markers|not in your portfolios/i)).toHaveCount(0);
    expect(requests(fixture, '/api/instruments')).toHaveLength(1);
    expect(fixture.unexpected).toEqual([]);
    expect(errors).toEqual([]);
  } finally { fixture.dispose(); }
});

test('grid keyboard moves between title and star, toggles without navigation, dismisses from star and types back into search', async ({ page }) => {
  const fixture = await mockHeaderSearch(page);
  try {
    await page.goto('/');
    await ready(page, 'portfolios');
    await openSearch(page);
    await field(page).fill('sto');
    await expect(rows(page).first()).toBeVisible();
    await field(page).press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect.poll(() => fixture.api.ids).toEqual([4]);
    // Fixture state changes before the HTTP response finishes. The live tile
    // confirms the app has settled the first save before the next activation.
    await expect(page.getByTestId('favorite-tile')).toHaveCount(1);
    await expect(page).toHaveURL(/\/$/);
    await page.keyboard.press('Space');
    await expect.poll(() => fixture.api.ids).toEqual([]);
    await expect(page.getByTestId('favorite-tile')).toHaveCount(0);
    const star = rows(page).first().getByRole('button', { name: `Add ${searchLocal.name} to favorites`, exact: true });
    await star.focus();
    await page.keyboard.press('Escape');
    await expect(header(page).getByRole('grid')).toHaveCount(0);
    await expect(field(page)).toBeFocused();
    await field(page).press('ArrowDown');
    await rows(page).first().getByRole('button').focus();
    await page.keyboard.type('c');
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue('stoc');
    await expect(rows(page).first()).toBeVisible();
    await field(page).press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/instruments\/4$/);
    expect(requests(fixture, '/api/instruments')).toHaveLength(0);
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('Enter bypasses the pending auto timer and a new online row is created before navigation', async ({ page }) => {
  const fixture = await mockHeaderSearch(page);
  try {
    await page.goto('/');
    await ready(page, 'portfolios');
    await openSearch(page);
    await freezeClock(page);
    await field(page).fill('sto');
    await field(page).press('Enter');
    await expect(rows(page).filter({ hasText: 'EMPTY' })).toHaveCount(1);
    await page.clock.runFor(2000);
    expect(requests(fixture, '/api/instruments/search/online')).toHaveLength(1);
    await rows(page).filter({ hasText: 'EMPTY' }).getByRole('gridcell').first().click();
    await expect(page).toHaveURL(/\/instruments\/3$/);
    // The URL changes before the ticker's client effect requests its chart.
    await expect.poll(() => requests(fixture, '/api/instruments/3/chart').length, {
      message: 'Wait for the chart request before comparing its order with instrument creation',
    }).toBeGreaterThan(0);
    expect(fixture.calls.filter(call => call.method === 'POST').map(call => call.path)).toEqual(['/api/instruments']);
    expect(fixture.calls.findIndex(call => call.path === '/api/instruments')).toBeLessThan(fixture.calls.findIndex(call => call.path === '/api/instruments/3/chart'));
    expect(fixture.api.ids).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('phone search opens and closes with focus restored and all controls fit at the configured width', async ({ page }, testInfo) => {
  const fixture = await mockHeaderSearch(page);
  try {
    await page.goto('/');
    await ready(page, 'portfolios');
    const phone = page.viewportSize().width <= 640;
    if (phone) {
      await expect(field(page)).not.toBeVisible();
      await expect(page.getByTestId('header-search-toggle')).toBeVisible();
    }
    await openSearch(page);
    await field(page).fill('sto');
    await expect(rows(page)).toHaveCount(2);
    await assertMetadataFits(page);
    await assertNoOverflow(page, 'expanded workspace search');
    await page.screenshot({ path: testInfo.outputPath('header-search-open.png'), fullPage: true });
    await field(page).press('Escape');
    await expect(header(page).getByRole('grid')).toHaveCount(0);
    await expect(field(page)).toBeFocused();
    if (phone) {
      await page.getByTestId('header-search-close').click();
      await expect(field(page)).not.toBeVisible();
      await expect(page.getByTestId('header-search-toggle')).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath('header-search-closed.png'), fullPage: true });
      await assertNoOverflow(page, 'collapsed workspace search');
      await openSearch(page);
      await field(page).press('Escape');
      await expect(field(page)).not.toBeVisible();
      await expect(page.getByTestId('header-search-toggle')).toBeFocused();
    }
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('Manage items uses the same three-character search while header popup IDs stay unique', async ({ page }) => {
  const fixture = await mockHeaderSearch(page);
  try {
    await page.goto('/portfolios/1/items');
    await ready(page, 'items');
    await openSearch(page);
    await field(page).fill('sto');
    await expect(rows(page)).toHaveCount(2);
    // Keep the header open without a pointer blur, as assistive technology or
    // programmatic focus can expose both mounted searches at once.
    const picker = page.getByRole('combobox', { name: 'Find stocks and ETFs' });
    await picker.evaluate(element => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, 'sto');
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(page.getByRole('listbox', { name: 'Instrument results' }).getByRole('option')).toHaveCount(2);
    const ids = await page.locator('[id]').evaluateAll(elements => elements.map(element => element.id));
    expect(new Set(ids).size).toBe(ids.length);
    await field(page).press('Escape');
    await page.getByRole('listbox').getByRole('option').filter({ hasText: 'FLAT' }).click();
    await expect(page.getByTestId('selected-instrument')).toHaveCount(1);
    await picker.press('Escape');
    await page.getByRole('button', { name: 'Add to portfolio', exact: true }).click();
    await expect(page.getByText('1 added', { exact: true })).toBeVisible();
    expect(fixture.members).toContain(4);
    expect(fixture.unexpected).toEqual([]);
    await assertNoOverflow(page, 'three-character Manage items search');
  } finally { fixture.dispose(); }
});

test('a starred title remains in the workspace when its portfolio item is removed', async ({ page }) => {
  const fixture = await mockHeaderSearch(page);
  try {
    await page.goto('/portfolios/1/items');
    await ready(page, 'items');
    const picker = page.getByRole('combobox', { name: 'Find stocks and ETFs' });
    await picker.fill('sto');
    await page.getByRole('listbox').getByRole('option').filter({ hasText: 'FLAT' }).click();
    await picker.press('Escape');
    await page.getByRole('button', { name: 'Add to portfolio', exact: true }).click();
    await expect(page.getByText('1 added', { exact: true })).toBeVisible();
    await openSearch(page);
    await field(page).fill('sto');
    await rows(page).filter({ hasText: 'FLAT' }).getByRole('button').click();
    await expect.poll(() => fixture.api.ids).toEqual([4]);
    // Item removal has an API but currently no control in Manage items. Use
    // that API from the browser; real persistence is covered by backend tests.
    expect(await page.evaluate(async () => (await fetch('/api/portfolios/1/items/4', { method: 'DELETE' })).status)).toBe(204);
    expect(fixture.members).not.toContain(4);
    await page.goto('/');
    await expect(page.getByTestId('favorite-tile')).toHaveCount(1);
    await expect(page.getByTestId('favorite-tile')).toContainText(searchLocal.name);
    expect(fixture.api.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('a workspace with favorites and zero portfolios exposes a working refresh control', async ({ page }) => {
  const fixture = await mockHeaderSearch(page, { noPortfolios: true });
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Your portfolios', exact: true })).toBeVisible();
    await openSearch(page);
    await field(page).fill('sto');
    await rows(page).filter({ hasText: 'FLAT' }).getByRole('button').click();
    await expect(page.getByTestId('favorite-tile')).toHaveCount(1);
    await field(page).press('Escape');
    if (page.viewportSize().width <= 640) await page.getByTestId('header-search-close').click();
    const refresh = page.getByRole('button', { name: 'Refresh prices (1 Yahoo request)', exact: true });
    await expect(refresh).toBeEnabled();
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/price-refresh-jobs' && request.method() === 'POST');
    await refresh.click();
    expect((await requested).postDataJSON()).toEqual({ force: true });
    await expect(page.getByTestId('favorite-tile')).toHaveCount(1);
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('keyboard navigation keeps a result beyond the first visible rows inside the popup viewport', async ({ page }) => {
  const fixture = await mockHeaderSearch(page, { longResults: true });
  try {
    await page.goto('/');
    await ready(page, 'portfolios');
    await openSearch(page);
    await field(page).fill('sto');
    await expect(rows(page)).toHaveCount(20);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    for (let i = 0; i < 16; i++) await field(page).press('ArrowDown');
    await expect.poll(() => field(page).evaluate(input => {
      const active = document.getElementById(input.getAttribute('aria-activedescendant'));
      const row = active?.closest('[role="row"]');
      const popup = row?.closest('[data-testid="header-search-results"]');
      if (!row || !popup) return false;
      const rowBox = row.getBoundingClientRect(), popupBox = popup.getBoundingClientRect();
      return row.textContent.includes('Online stock 6') && rowBox.top >= popupBox.top && rowBox.bottom <= popupBox.bottom;
    }), { message: 'ArrowDown must scroll the selected sixteenth result fully into view' }).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    for (let i = 0; i < 5; i++) await field(page).press('ArrowDown');
    await expect(rows(page).first()).toHaveAttribute('aria-selected', 'true');
    await field(page).press('ArrowUp');
    await expect(rows(page).last()).toHaveAttribute('aria-selected', 'true');
    const lastRow = await rows(page).last().boundingBox();
    const popup = await page.getByTestId('header-search-results').boundingBox();
    expect(lastRow.y).toBeGreaterThanOrEqual(popup.y);
    expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(popup.y + popup.height);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await assertNoOverflow(page, 'long header search keyboard scroll');
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('Manage items keyboard navigation scrolls merged results without scrolling the page', async ({ page }) => {
  const fixture = await mockHeaderSearch(page, { longResults: true });
  try {
    await page.goto('/portfolios/1/items');
    await ready(page, 'items');
    const picker = page.getByRole('combobox', { name: 'Find stocks and ETFs' });
    await picker.fill('sto');
    const options = page.getByRole('listbox', { name: 'Instrument results' }).getByRole('option');
    await expect(options).toHaveCount(20);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await picker.press('ArrowUp');
    const position = await picker.evaluate(element => {
      const row = document.getElementById(element.getAttribute('aria-activedescendant'));
      const popup = row.closest('.search-dropdown');
      const active = row.getBoundingClientRect(), bounds = popup.getBoundingClientRect();
      return { title: row.textContent, top: active.top >= bounds.top, bottom: active.bottom <= bounds.bottom };
    });
    expect(position.title).toContain('Online stock 10');
    expect(position.top && position.bottom).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('a late local response prepends rows while the active online result stays visible', async ({ page }) => {
  const fixture = await mockHeaderSearch(page, { longResults: true, onlineFirst: true });
  try {
    await page.goto('/');
    await ready(page, 'portfolios');
    await openSearch(page);
    await field(page).fill('sto');
    await expect(rows(page)).toHaveCount(10);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    for (let i = 0; i < 8; i++) await field(page).press('ArrowDown');
    await expect(rows(page).filter({ has: page.getByText('Online stock 8', { exact: true }) })).toHaveAttribute('aria-selected', 'true');
    fixture.releaseLocal();
    await expect(rows(page)).toHaveCount(20);
    await expect.poll(() => rows(page).filter({ has: page.getByText('Online stock 8', { exact: true }) }).evaluate(row => {
      const box = row.getBoundingClientRect(), popup = row.closest('[data-testid="header-search-results"]').getBoundingClientRect();
      return row.getAttribute('aria-selected') === 'true' && box.top >= popup.top && box.bottom <= popup.bottom;
    }), { message: 'Prepending local rows must preserve the active online row and scroll it into view' }).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});

test('desktop header and dropdown fit at intermediate widths', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The desktop project checks its narrow desktop layout.');
  const fixture = await mockHeaderSearch(page);
  try {
    for (const width of [700, 768, 800]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      await ready(page, 'portfolios');
      await openSearch(page);
      await field(page).fill('sto');
      await expect(rows(page)).toHaveCount(2);
      await assertMetadataFits(page);
      await assertNoOverflow(page, `desktop header at ${width}px`);
      await page.screenshot({ path: testInfo.outputPath(`header-${width}.png`), fullPage: true });
    }
    expect(fixture.unexpected).toEqual([]);
  } finally { fixture.dispose(); }
});
