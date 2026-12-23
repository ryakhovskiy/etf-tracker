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

test('a short Monte Carlo run finishes without flashing a progress bar', async ({ page }) => {
  const unexpected = await mockAPI(page);
  await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(forecastBasis) }));
  await page.goto('/portfolios/1/forecast');
  await ready(page, 'forecast');
  await page.getByTestId('forecast-horizon').fill('5');
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await page.evaluate(() => {
    window.sawProgress = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="forecast-mc-progress"]')) window.sawProgress = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByTestId('forecast-model-MONTE_CARLO').press('Space');
  await expect(page.getByTestId('forecast-mc-return-1')).toHaveValue('6,85');
  // Run the real worker while the page clock stays below the reveal deadline.
  await page.clock.runFor(250);
  await expect(page.getByTestId('forecast-mc-status')).toHaveAttribute('data-state', 'ready');
  await page.clock.runFor(1000);
  expect(await page.evaluate(() => window.sawProgress)).toBe(false);
  expect(unexpected).toEqual([]);
});

test('a failed Monte Carlo rerun clears previous outcomes and Retry recovers', async ({ page }) => {
  const unexpected = await mockAPI(page);
  await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(forecastBasis) }));
  await page.goto('/portfolios/1/forecast');
  await ready(page, 'forecast');
  await page.getByTestId('forecast-model-MONTE_CARLO').check();
  await expect(page.getByTestId('forecast-mc-table')).toBeVisible();
  const bar = page.getByTestId('forecast-mc-progress');
  await expect(bar).toHaveCount(0);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  // Hold a rerun at 60% and fail its replacement through the worker's reply protocol.
  await page.evaluate(() => {
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      postMessage(message, ...rest) {
        if (!message?.input?.tickers) return super.postMessage(message, ...rest);
        const reply = data => this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, ...data } }));
        if (message.input.months === 72) {
          reply({ progress: 0.6 });
        } else {
          window.Worker = RealWorker;
          reply({ error: 'Test failure' });
        }
      }
    };
  });
  await page.getByTestId('forecast-horizon').fill('6');
  await expect(page.getByTestId('forecast-mc-status')).toHaveAttribute('data-state', 'running');
  await page.clock.runFor(200); // input debounce
  await page.clock.runFor(299);
  await expect(bar).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(bar).toHaveAttribute('aria-valuenow', '60');
  const status = page.getByTestId('forecast-mc-status');
  await expect(status).toHaveRole('status');
  await expect(status).toHaveText('Simulating…');
  expect(await status.evaluate(el => el.closest('[aria-busy="true"]') === null)).toBe(true);
  expect(await bar.evaluate(el => el.closest('[aria-busy="true"]') === null)).toBe(true);
  for (const selector of ['.chart-plot', '.forecast-tiles', '.forecast-table-scroll']) {
    const previous = page.getByTestId('forecast-mc').locator(selector);
    await expect(previous).toBeVisible();
    expect(await previous.evaluate(el => el.closest('[aria-busy="true"]') !== null)).toBe(true);
    await expect(previous).toHaveCSS('opacity', '0.6');
  }
  await page.getByTestId('forecast-horizon').fill('5');
  await expect(bar).toHaveAttribute('aria-valuenow', '0');
  await expect(page.getByTestId('forecast-mc-progress-value')).toHaveText('0 %');
  await page.clock.runFor(200);
  await expect(page.getByTestId('forecast-mc-error')).toContainText('Test failure');
  await page.clock.runFor(1);
  await expect(bar).toHaveCount(0);
  for (const part of ['chart', 'tiles', 'table']) await expect(page.getByTestId('forecast-mc-' + part)).toHaveCount(0);
  // Hold the real retry until the bar appears, then finish at the same clock instant.
  await page.evaluate(() => {
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      postMessage(message, ...rest) {
        if (!message?.input?.tickers) return super.postMessage(message, ...rest);
        window.Worker = RealWorker;
        window.startRetry = () => super.postMessage(message, ...rest);
      }
    };
  });
  await page.getByTestId('forecast-mc-retry').click();
  await expect(status).toHaveAttribute('data-state', 'running');
  await page.clock.runFor(200);
  await page.clock.runFor(300);
  await expect(bar).toBeVisible();
  await page.evaluate(() => window.startRetry());
  await expect(status).toHaveAttribute('data-state', 'ready');
  await expect(bar).toHaveAttribute('aria-valuenow', '100');
  await page.clock.runFor(399);
  await expect(bar).toBeVisible();
  await page.clock.runFor(1);
  await expect(bar).toHaveCount(0);
  await page.clock.resume();
  await expect(page.getByTestId('forecast-mc-tile-2031')).toBeVisible();
  await expect(page.getByTestId('forecast-mc-error')).toHaveCount(0);
  await expect(page.getByTestId('forecast-mc-results')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByTestId('forecast-mc-tiles')).toHaveCSS('opacity', '1');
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
  test(theme + ' Monte Carlo reports accessible progress through a 60-year run', async ({ page }) => {
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    const basis = {
      ...forecastBasis,
      items: Array.from({ length: 20 }, (_, i) => ({
        ...forecastBasis.items[0], instrumentId: i + 1, ticker: 'ETF' + i, name: 'Fund ' + i,
      })),
    };
    const settings = {
      model: 'MONTE_CARLO', scenario: 'REALISTIC', horizonYears: 60, cycles: null, savings: [],
      rates: { OPTIMISTIC: '7.00', REALISTIC: '5.00', NORMAL: '2.00', PESSIMISTIC: '-3.00' },
      monteCarlo: basis.items.map(({ instrumentId }) => ({ instrumentId, expectedReturn: '7.00', volatility: '18.00' })),
    };
    await page.route('**/api/portfolios/1/forecast-settings', route => route.fulfill({ json: settings }));
    await page.route('**/api/portfolios/1/forecast', route => route.fulfill({ json: basis }));
    await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: estimatesFor(basis) }));
    await page.addInitScript(value => {
      localStorage.setItem('holdings.theme', value);
      // Capture even the last paint before React removes the completed bar.
      window.progressSamples = [];
      new MutationObserver(() => {
        const bar = document.querySelector('[data-testid="forecast-mc-progress"]');
        if (!bar) return;
        const now = Number(bar.getAttribute('aria-valuenow'));
        if (window.progressSamples.at(-1)?.now === now) return;
        const text = bar.querySelector('[data-testid="forecast-mc-progress-value"]').textContent;
        const width = bar.querySelector('.forecast-mc-progress-fill').style.width;
        window.progressSamples.push({ now, text, width });
      }).observe(document, { childList: true, subtree: true, attributeFilter: ['aria-valuenow'] });
    }, theme);
    await page.goto('/portfolios/1/forecast');
    const bar = page.getByTestId('forecast-mc-progress');
    await expect(bar).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(bar).toHaveRole('progressbar');
    await expect(bar).toHaveAccessibleName('Simulation progress');
    await expect(bar).toHaveAttribute('aria-valuemin', '0');
    await expect(bar).toHaveAttribute('aria-valuemax', '100');
    const status = page.getByTestId('forecast-mc-status');
    await expect(status).toHaveRole('status');
    await expect(status).toHaveAttribute('data-state', 'running');
    expect(await status.evaluate(el => el.closest('[aria-busy="true"]') === null)).toBe(true);
    await expect(page.getByTestId('forecast-mc-chart')).toHaveCount(0);
    const fill = bar.locator('.forecast-mc-progress-fill');
    await expect(fill).toHaveCSS('animation-name', 'none');
    expect(await fill.evaluate(el => parseFloat(getComputedStyle(el).transitionDuration))).toBeLessThan(0.001);
    await assertNoOverflow(page, theme + ' progress at ' + page.viewportSize().width);
    await expect(page.getByTestId('forecast-mc-status')).toHaveAttribute('data-state', 'ready', { timeout: 30000 });
    await expect(bar).toHaveCount(0);
    const samples = await page.evaluate(() => window.progressSamples);
    expect(samples.filter(s => s.now > 0 && s.now < 100).length).toBeGreaterThan(1);
    expect(samples.at(-1).now).toBe(100);
    let previous = -1;
    for (const { now, text, width } of samples) {
      expect(now).toBeGreaterThan(previous);
      expect(text).toBe(now + ' %');
      expect(width).toBe(now + '%');
      previous = now;
    }
    expect(errors).toEqual([]);
    expect(unexpected).toEqual([]);
  });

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
