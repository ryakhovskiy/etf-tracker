import { expect, test } from '@playwright/test';
import { mockAPI, performance, portfolio, themes } from './fixtures.mjs';
import { assertNoOverflow, captureBrowserErrors, ready } from './helpers.mjs';
import { summaryPortfolios } from '../tests/fixtures/portfolio-summary.mjs';

const cards = page => page.getByTestId('portfolio-card');
const cardLinks = page => cards(page).getByRole('link');
const order = page => cards(page).evaluateAll(elements => elements.map(element => Number(element.dataset.portfolioId)));
const expectOrder = (page, ids) => expect.poll(() => order(page)).toEqual(ids);
const position = box => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const getReading = page => page.getByTestId('daily-close-label');
const purchaseCloses = [
  ['99.00', '104.00', '112.00'],
  ['102.00', '96.00', '91.00'],
];
const interveningCloses = [
  [{ day: '2026-11-03', value: '150.50' }, { day: '2026-11-05', value: '105.00' }],
  [{ day: '2026-11-04', value: '93.00' }, { day: '2026-11-05', value: '100.00' }],
];
const closes = { items: performance.series.map((series, index) => ({
  instrumentId: series.instrumentId,
  from: performance.dates[0],
  points: [
    ...performance.dates.map((day, i) => ({ day, value: purchaseCloses[index][i] })),
    ...interveningCloses[index],
  ],
  purchases: performance.dates.map((day, i) => ({ day, value: series.values[i] })),
})) };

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
    await expect(page.locator('.portfolio-card.is-lifted')).toBeVisible();
    // dnd-kit attaches the keyboard sensor in the next task after announcing pickup.
    await page.evaluate(() => new Promise(resolve => setTimeout(() => requestAnimationFrame(resolve), 0)));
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

  test(`${theme} Daily prices switches both chart modes between closes with marks and purchase prices`, async ({ page }) => {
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
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const toggle = page.getByRole('checkbox', { name: 'Daily prices' });
    const plot = page.getByRole('group', { name: 'Holdings chart' });
    const chart = plot.locator('.recharts-surface').first();
    const tooltip = plot.locator('.chart-tooltip');
    const marks = plot.locator('circle.purchase-mark');
    const mode = page.getByRole('group', { name: 'Chart mode' });
    const selectMode = async name => {
      const button = mode.getByRole('button', { name, exact: true });
      await button.press('Enter');
      await expect(button).toHaveAttribute('aria-pressed', 'true');
    };
    const quoteDots = plot.locator('circle.current-value-dot');
    const purchaseDay = async () => {
      await chart.focus();
      // Start from the first chart point regardless of the previous tooltip selection.
      for (let i = 0; i < 9; i++) await chart.press('ArrowLeft');
      for (let i = 0; i < 2; i++) await chart.press('ArrowRight');
      await expect(tooltip).toContainText('02.11.2026');
    };

    await expect(toggle).toBeChecked();
    await expect(page.getByTestId('legend-purchase-mark')).toHaveText('Purchase price');
    await expect(mode.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(marks).toHaveCount(3);
    await expect(marks.last()).toBeVisible();
    await expect(quoteDots).toHaveCount(1);
    await assertNoOverflow(page, `${theme} All with daily prices`);
    await purchaseDay();
    await expect(getReading(page)).toHaveText('Market value at the daily close');
    await expect(tooltip).toContainText(/Total:\s*203,00/);
    await expect(tooltip).toContainText(/Invested:\s*200,00/);
    await expect(tooltip.getByTestId('daily-purchase-total')).toContainText('200,00');

    await selectMode('Split');
    await expect(marks).toHaveCount(6);
    await expect(quoteDots).toHaveCount(2);
    await assertNoOverflow(page, `${theme} Split with daily prices`);
    const legend = page.getByRole('group', { name: 'Chart positions' });
    const markStyles = await marks.evaluateAll(elements => elements.map(mark => {
      const style = getComputedStyle(mark);
      return { stroke: style.stroke, fill: style.fill };
    }));
    const legendColors = await legend.locator('button i').evaluateAll(elements => elements.map(swatch => getComputedStyle(swatch).backgroundColor));
    expect(new Set(markStyles.map(style => style.stroke))).toEqual(new Set(legendColors));
    expect(markStyles.every(style => style.stroke !== style.fill)).toBe(true);
    await purchaseDay();
    await expect(tooltip).toContainText(/HSBC MSCI World UCITS ETF.*112,00/);
    await expect(tooltip).toContainText(/Apple Inc.:\s*91,00/);
    await expect(tooltip.getByTestId('daily-purchase-value')).toHaveText([
      /bought at purchase price 110,00/, /bought at purchase price 90,00/,
    ]);
    await chart.press('ArrowRight');
    await expect(tooltip).toContainText('03.11.2026');
    await expect(tooltip).toContainText(/HSBC MSCI World UCITS ETF.*150,50/);
    await expect(tooltip).toContainText(/Apple Inc.:\s*91,00/);
    for (let i = 0; i < 3; i++) await chart.press('ArrowRight');
    await expect(tooltip).toContainText(/Current value · quotes as of.*12\.11\.2026/);
    await expect(getReading(page)).toHaveCount(0);
    await expect(plot.getByText('Current', { exact: true })).toBeVisible();

    const apple = legend.getByRole('button', { name: 'Apple Inc.' });
    await apple.press('Enter');
    await expect(apple).toHaveAttribute('aria-pressed', 'false');
    await expect(quoteDots).toHaveCount(1);
    await expect(marks).toHaveCount(3);
    expect(dailyRequests).toBe(1);
    await apple.press('Enter');
    await expect(quoteDots).toHaveCount(2);

    await toggle.press('Space');
    await expect(toggle).not.toBeChecked();
    await expect(marks).toHaveCount(0);
    await expect(page.getByTestId('legend-purchase-mark')).toHaveCount(0);
    await expect(quoteDots).toHaveCount(2);
    await assertNoOverflow(page, `${theme} Split with purchase prices`);
    await purchaseDay();
    await expect(getReading(page)).toHaveCount(0);
    await expect(tooltip).toContainText(/HSBC MSCI World UCITS ETF.*110,00/);
    await expect(tooltip).toContainText(/Apple Inc.:\s*90,00/);

    await selectMode('All');
    await expect(marks).toHaveCount(0);
    await expect(quoteDots).toHaveCount(1);
    await assertNoOverflow(page, `${theme} All with purchase prices`);
    await purchaseDay();
    await expect(tooltip).toContainText(/Total:\s*200,00/);
    await expect(tooltip).toContainText(/Invested:\s*200,00/);
    await expect(tooltip.getByTestId('daily-purchase-total')).toHaveCount(0);
    await page.reload();
    await ready(page, 'dashboard');
    await expect(toggle).not.toBeChecked();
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
