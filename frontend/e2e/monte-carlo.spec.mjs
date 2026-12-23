import { expect, test } from '@playwright/test';
import { forecastBasis, mockAPI, themes } from './fixtures.mjs';
import { assertNoOverflow, captureBrowserErrors, ready } from './helpers.mjs';
import { renderedContrast } from './rendered-contrast.mjs';
import { simulate } from '../lib/monte-carlo.ts';

function estimatesFor(basis, expectedReturn = '6.85') {
  return {
    asOf: basis.asOf,
    items: basis.items.map(({ instrumentId }) => ({
      instrumentId, expectedReturn, volatility: '17.20', rawReturn: '6.70',
      months: 120, from: '2016-10', to: '2026-10', source: 'HISTORY', warning: null,
    })),
  };
}

test('Monte Carlo saves the last valid server rate while the invalid Simple draft stays editable', async ({ page }) => {
  const unexpected = await mockAPI(page);
  const saved = {
    model: 'SIMPLE', scenario: 'REALISTIC', horizonYears: 5, cycles: null, monteCarlo: [], savings: [],
    rates: { OPTIMISTIC: '7.00', REALISTIC: '4.25', NORMAL: '2.00', PESSIMISTIC: '-3.00' },
  };
  const writes = [];
  await page.route('**/api/portfolios/1/forecast-settings', route => {
    if (route.request().method() === 'PUT') writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...saved, ...writes.at(-1) } });
  });
  await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(forecastBasis) }));
  await page.goto('/portfolios/1/forecast');
  await ready(page, 'forecast');
  const rate = page.getByTestId('forecast-rate-REALISTIC');
  const save = page.getByTestId('forecast-save');
  await rate.fill('51');
  await expect(rate).toHaveAttribute('aria-invalid', 'true');
  await expect(save).toBeDisabled();
  await page.getByTestId('forecast-model-MONTE_CARLO').check();
  await expect(rate).toBeDisabled();
  await expect(rate).toHaveAttribute('aria-invalid', 'false');
  await save.click();
  await expect(page.getByTestId('forecast-save-state')).toHaveText('Saved.');
  expect(writes).toHaveLength(1);
  expect(writes[0].model).toBe('MONTE_CARLO');
  expect(writes[0].rates).toEqual(saved.rates);
  await page.getByTestId('forecast-model-SIMPLE').check();
  await expect(rate).toHaveValue('51');
  await expect(rate).toHaveAttribute('aria-invalid', 'true');
  await expect(save).toBeDisabled();
  expect(unexpected).toEqual([]);
});

test('Monte Carlo discards stale estimates when the ticker set changes, fails and reverts', async ({ page }) => {
  const unexpected = await mockAPI(page);
  let basis = forecastBasis;
  const blocked = Promise.withResolvers();
  let nextReturn = '6.85';
  await page.route('**/api/portfolios/1/forecast', route => route.fulfill({ json: basis }));
  await page.route('**/api/portfolios/1/forecast-estimates', async route => {
    if (basis.items.length === 1) {
      await blocked.promise;
      return route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'Unavailable' } } });
    }
    return route.fulfill({ json: estimatesFor(basis, nextReturn) });
  });
  const revisit = async next => {
    await page.getByTestId('tab-items').click();
    await expect(page.getByTestId('tab-items')).toHaveAttribute('aria-current', 'page');
    basis = next;
    await page.getByTestId('tab-forecast').click();
  };
  await page.goto('/portfolios/1/forecast');
  await ready(page, 'forecast');
  await page.getByTestId('forecast-model-MONTE_CARLO').check();
  const value = page.getByTestId('forecast-mc-return-1');
  await expect(value).toHaveValue('6,85');
  await revisit({ ...forecastBasis, items: forecastBasis.items.slice(0, 1) });
  try {
    await expect(page.getByTestId('forecast-mc-estimates-loading')).toBeVisible();
    await expect(value).toHaveValue('7,00');
    await expect(page.getByTestId('forecast-mc-source-1')).toHaveText('Fallback');
  } finally {
    blocked.resolve();
  }
  await expect(page.getByTestId('forecast-mc-estimates-error')).toBeVisible();
  await expect(value).toHaveValue('7,00');
  nextReturn = '9.25';
  await revisit(forecastBasis);
  await expect(value).toHaveValue('9,25');
  await expect(page.getByTestId('forecast-mc-return-2')).toHaveValue('9,25');
  await expect(page.getByTestId('forecast-mc-estimates-error')).toHaveCount(0);
  nextReturn = '8.30';
  await revisit({ ...forecastBasis, asOf: '2026-12-01' });
  await expect(value).toHaveValue('8,30');
  expect(unexpected).toEqual([]);
});

test('a failed Monte Carlo rerun clears previous outcomes and Retry recovers', async ({ page }) => {
  const unexpected = await mockAPI(page);
  await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(forecastBasis) }));
  await page.goto('/portfolios/1/forecast');
  await ready(page, 'forecast');
  await page.getByTestId('forecast-model-MONTE_CARLO').check();
  await expect(page.getByTestId('forecast-mc-table')).toBeVisible();
  // Fail just the next simulation through the worker's normal reply protocol.
  await page.evaluate(() => {
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      postMessage(message, ...rest) {
        if (!message?.input?.tickers) return super.postMessage(message, ...rest);
        window.Worker = RealWorker;
        this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, error: 'Test failure' } }));
      }
    };
  });
  await page.getByTestId('forecast-horizon').fill('5');
  await expect(page.getByTestId('forecast-mc-error')).toContainText('Test failure');
  for (const part of ['chart', 'tiles', 'table']) await expect(page.getByTestId('forecast-mc-' + part)).toHaveCount(0);
  await page.getByTestId('forecast-mc-retry').click();
  await expect(page.getByTestId('forecast-mc-status')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('forecast-mc-tile-2031')).toBeVisible();
  await expect(page.getByTestId('forecast-mc-error')).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test('Monte Carlo reserves 100% for targets every path reaches', async ({ page }) => {
  const unexpected = await mockAPI(page);
  const basis = { ...forecastBasis, items: [{ ...forecastBasis.items[0], units: '1', priceEur: '10000.0000' }] };
  await page.route('**/api/portfolios/1/forecast', route => route.fulfill({ json: basis }));
  await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(basis) }));
  await page.goto('/portfolios/1/forecast');
  await page.getByTestId('forecast-horizon').fill('5');
  await page.getByTestId('forecast-model-MONTE_CARLO').check();
  await expect(page.getByTestId('forecast-mc-return-1')).toHaveValue('6,85');
  await expect(page.getByTestId('forecast-mc-status')).toHaveAttribute('data-state', 'ready');
  // Place each target between adjacent seeded outcomes. Count successes directly
  // so the assertion tests the probability display independently of the seed.
  const { finalTotals } = simulate({ invested: 200, months: 60, tickers: [
    { instrumentId: 1, price: 10000, units: 1, saving: 0, dividendYield: 0, mu: 0.0685, sigma: 0.172 },
  ] });
  for (const [misses, expected] of [
    [0, '100 %'], [1, '> 99,9 %'], [2, '99,9 %'], [3, '99,9 %'], [10, '99,5 %'],
    [1998, '0,1 %'], [1999, '< 0,1 %'],
  ]) {
    const target = misses ? ((finalTotals[misses - 1] + finalTotals[misses]) / 2).toFixed(2) : '0.01';
    expect(finalTotals.filter(value => value >= Number(target))).toHaveLength(2000 - misses);
    await page.getByTestId('forecast-mc-target').fill(target);
    await expect(page.getByTestId('forecast-mc-target-result').locator('strong')).toHaveText(expected);
    await expect(page.getByTestId('forecast-mc-tile-2031').locator('[data-field="target"] strong')).toHaveText(expected);
  }
  expect(unexpected).toEqual([]);
});

for (const theme of themes) {
  test(theme + ' Monte Carlo renders the fan in a worker and responds to keyboard input', async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('holdings.theme', value), theme);
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(forecastBasis) }));
    await page.goto('/portfolios/1/forecast');
    await ready(page, 'forecast');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    // A saving gives the paid-in path a nonzero bounding height in Playwright.
    await page.getByTestId('forecast-saving-1').fill('10,00');
    const byId = suffix => page.getByTestId('forecast-mc-' + suffix);
    const worker = page.waitForEvent('worker');
    await page.getByTestId('forecast-model-MONTE_CARLO').press('Space');
    await expect(byId('return-1')).toHaveValue('6,85');
    await worker;
    await byId('target').fill('240,25');
    await expect(byId('target')).toHaveValue('240,25');
    await expect(byId('status')).toHaveAttribute('data-state', 'ready');
    await expect(byId('target-result')).toContainText('240,25');
    const chart = byId('chart');
    const bands = chart.locator('path.recharts-area-area');
    const lines = chart.locator('path.recharts-line-curve:is([name="Paid in"], [name="Median"])');
    await expect(bands).toHaveCount(2);
    await expect(lines).toHaveCount(2);
    for (const plot of [bands, lines]) {
      for (const path of await plot.all()) await expect(path).toBeVisible();
    }
    const label = theme + '/' + page.viewportSize().width + 'px';
    const note = await renderedContrast(page.getByTestId('forecast-scenarios-note'));
    expect(note.ratio, label + ' scenario note').toBeGreaterThanOrEqual(4.5);
    for (const line of await lines.all()) {
      const contrast = await renderedContrast(line, 'stroke', 'path.recharts-area-area, .fan-halo path.recharts-line-curve');
      expect(contrast.ratio, label + ' ' + await line.getAttribute('name') + ' over both fills').toBeGreaterThanOrEqual(3);
    }
    await assertNoOverflow(page, label);
    const total = await lines.last().getAttribute('d');
    await byId('show').press('ArrowDown');
    await expect(byId('show')).toHaveValue('1');
    await expect(lines.last()).not.toHaveAttribute('d', total);
    if (page.viewportSize().width === 1280) {
      await chart.locator('svg.recharts-surface').first().hover();
      const tooltip = byId('tooltip');
      for (const field of ['P10', 'Median', 'P90', 'Paid in']) await expect(tooltip).toContainText(field);
    }
    await byId('columns').locator('summary').press('Enter');
    await byId('column-p10').press('Space');
    await expect(byId('table').getByRole('columnheader', { name: 'P10 €' })).toHaveCount(0);
    await assertNoOverflow(page, label + ' with columns open');
    expect(errors).toEqual([]);
    expect(unexpected).toEqual([]);
  });
}
