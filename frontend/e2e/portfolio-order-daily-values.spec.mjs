import { expect, test } from '@playwright/test';
import { mockAPI, portfolio, themes } from './fixtures.mjs';
import { assertDashboardChartModes, assertNoOverflow, captureBrowserErrors, ready } from './helpers.mjs';
import { summaryPortfolios } from '../tests/fixtures/portfolio-summary.mjs';

const cards = page => page.getByTestId('portfolio-card');
const cardLinks = page => cards(page).getByRole('link');
const order = page => cards(page).evaluateAll(elements => elements.map(element => Number(element.dataset.portfolioId)));
const expectOrder = (page, ids) => expect.poll(() => order(page)).toEqual(ids);
const position = box => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const getReading = page => page.getByTestId('daily-close-label');
const closes = { items: [
  { instrumentId: 1, from: '2026-11-02', points: [{ day: '2026-11-03', value: '150.50' }, { day: '2026-11-05', value: '105.00' }] },
  { instrumentId: 2, from: '2026-11-02', points: [{ day: '2026-11-04', value: '93.00' }, { day: '2026-11-05', value: '100.00' }] },
] };

async function mockOrder(page) {
  let ordered = [...summaryPortfolios];
  const saves = [];
  await page.route(/\/api\/portfolios(?:\/order)?$/, async route => {
    const request = route.request();
    if (request.method() === 'PUT' && new URL(request.url()).pathname.endsWith('/order')) {
      const { portfolioIds } = request.postDataJSON();
      saves.push(portfolioIds);
      ordered = portfolioIds.map(id => summaryPortfolios.find(p => p.id === id));
    }
    return route.fulfill({ json: { portfolios: ordered, limit: 10 } });
  });
  return saves;
}

async function dragFirstCard(page, touch = false) {
  const source = cardLinks(page).first();
  await source.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const from = position(await source.boundingBox());
  const to = position(await cardLinks(page).nth(1).boundingBox());
  if (touch) {
    const client = await page.context().newCDPSession(page);
    try {
      await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...from, id: 1 }] });
      await expect(page.getByText(/Picked up portfolio .*Position 1 of 3/)).toBeAttached();
      for (let step = 1; step <= 10; step++) {
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: from.x + (to.x - from.x) * step / 10, y: from.y + (to.y - from.y) * step / 10, id: 1 }],
        });
      }
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally { await client.detach(); }
    return;
  }
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await expect(page.getByText(/Picked up portfolio .*Position 1 of 3/)).toBeAttached();
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
}

async function swipeCard(page) {
  const source = cardLinks(page).nth(1);
  await source.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const before = await page.evaluate(() => scrollY);
  expect(before).toBeGreaterThan(0);
  const start = position(await source.boundingBox());
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
    for (let step = 1; step <= 6; step++) {
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ ...start, y: start.y + step * 20, id: 1 }],
      });
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally { await client.detach(); }
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(before - 20);
}

async function setTheme(page, theme) {
  await page.clock.setFixedTime(new Date('2026-11-13T12:00:00Z'));
  await page.addInitScript(value => localStorage.setItem('holdings.theme', value), theme);
}

for (const theme of themes) {
  test(`${theme} portfolio cards reorder by mouse and keyboard, persist, and open normally`, async ({ page }, testInfo) => {
    await setTheme(page, theme);
    const unexpected = await mockAPI(page);
    const saves = await mockOrder(page);
    const errors = captureBrowserErrors(page);
    await page.goto('/');
    await ready(page, 'portfolios');
    await expectOrder(page, [1, 2, 3]);
    await assertNoOverflow(page, `${theme} portfolio grid`);
    await dragFirstCard(page);
    await expectOrder(page, [2, 1, 3]);
    await expect.poll(() => saves).toEqual([[2, 1, 3]]);
    await expect(page).toHaveURL(/\/$/);
    await page.reload();
    await expectOrder(page, [2, 1, 3]);
    const link = cardLinks(page).first();
    await link.focus();
    await page.keyboard.press('Space');
    await expect(page.getByText('Picked up portfolio Income. Position 1 of 3.')).toBeAttached();
    await page.keyboard.press(page.viewportSize().width < 640 ? 'ArrowDown' : 'ArrowRight');
    await expect(page.getByText('Moved Income to position 2 of 3.')).toBeAttached();
    await page.keyboard.press('Space');
    await expectOrder(page, [1, 2, 3]);
    await expect.poll(() => saves).toEqual([[2, 1, 3], [1, 2, 3]]);
    const open = page.getByRole('link', { name: new RegExp(portfolio.name) });
    if (testInfo.project.use.hasTouch) await open.tap();
    else await open.click();
    await expect(page).toHaveURL(/\/portfolios\/1\/dashboard$/, { timeout: 20000 });
    await ready(page, 'dashboard');
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });

  test(`${theme} daily market values and final quote appear in both chart modes`, async ({ page }, testInfo) => {
    await setTheme(page, theme);
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    let dailyRequests = 0;
    await page.route('**/api/portfolios/1/daily-values', route => {
      dailyRequests++;
      return route.fulfill({ json: closes });
    });
    await page.goto('/portfolios/1/dashboard');
    await ready(page, 'dashboard');
    await expect(page.getByText('Market value (daily closes, quotes)')).toBeVisible();
    await assertNoOverflow(page, `${theme} chart All`);
    const plot = page.getByRole('group', { name: 'Holdings chart' });
    const chart = plot.locator('.recharts-surface').first();
    const tooltip = plot.locator('.chart-tooltip');
    const firstClose = async () => {
      await chart.focus();
      for (let i = 0; i < 3; i++) await chart.press('ArrowRight');
      await expect(getReading(page)).toHaveText('Market value at the daily close');
      await expect(tooltip).toContainText('03.11.2026');
    };
    await firstClose();
    await expect(tooltip).toContainText(/Total:\s*240,50/);
    await expect(tooltip).toContainText(/Invested:\s*200,00/);
    await expect(plot.locator('circle.current-value-dot')).toHaveCount(1);
    await assertDashboardChartModes(page, theme);
    await firstClose();
    await expect(tooltip).toContainText(/HSBC MSCI World UCITS ETF.*150,50/);
    await expect(tooltip).toContainText(/Apple Inc.:\s*90,00/);
    for (let i = 0; i < 3; i++) await chart.press('ArrowRight');
    await expect(tooltip).toContainText(/Current value · quotes as of.*12\.11\.2026/);
    await expect(getReading(page)).toHaveCount(0);
    await expect(plot.getByText('Current', { exact: true })).toBeVisible();
    await expect(plot.locator('circle.current-value-dot')).toHaveCount(2);
    const legend = page.getByRole('group', { name: 'Chart positions' });
    const apple = legend.getByRole('button', { name: 'Apple Inc.' });
    // Scroll past the fixed mobile tab bar after the chart's keyboard focus.
    await apple.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await expect.poll(() => apple.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
    if (testInfo.project.use.hasTouch) await apple.tap();
    else await apple.click();
    await expect(apple).toHaveAttribute('aria-pressed', 'false');
    await expect(plot.locator('circle.current-value-dot')).toHaveCount(1);
    expect(dailyRequests).toBe(1);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('a quick touch swipe scrolls and a native touch long press sorts narrow portfolio cards', async ({ page }) => {
  test.skip(page.viewportSize().width !== 360, 'The narrow touch project exercises this gesture.');
  const unexpected = await mockAPI(page);
  const saves = await mockOrder(page);
  await page.goto('/');
  await expectOrder(page, [1, 2, 3]);
  await swipeCard(page);
  await expectOrder(page, [1, 2, 3]);
  await expect(page).toHaveURL(/\/$/);
  expect(saves).toEqual([]);
  await dragFirstCard(page, true);
  await expectOrder(page, [2, 1, 3]);
  await expect.poll(() => saves).toEqual([[2, 1, 3]]);
  await expect(page).toHaveURL(/\/$/);
  expect(unexpected).toEqual([]);
});
