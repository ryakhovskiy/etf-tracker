import { expect, test } from '@playwright/test';
import { forecastBasis, mockAPI, themes } from './fixtures.mjs';
import { assertNoOverflow, captureBrowserErrors, ready } from './helpers.mjs';

for (const theme of themes) {
  test(theme + ' Monte Carlo renders the fan in a worker and responds to keyboard input', async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('holdings.theme', value), theme);
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    await page.route('**/api/portfolios/1/forecast-estimates', route => route.fulfill({ json: {
      asOf: forecastBasis.asOf,
      items: forecastBasis.items.map(({ instrumentId }) => ({
        instrumentId, expectedReturn: '6.85', volatility: '17.20', rawReturn: '6.70',
        months: 120, from: '2016-10', to: '2026-10', source: 'HISTORY', warning: null,
      })),
    } }));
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
    const lines = chart.locator('path.recharts-line-curve');
    await expect(bands).toHaveCount(2);
    await expect(lines).toHaveCount(2);
    for (const plot of [bands, lines]) {
      for (const path of await plot.all()) await expect(path).toBeVisible();
    }
    const label = theme + '/' + page.viewportSize().width + 'px';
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
