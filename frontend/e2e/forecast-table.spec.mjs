import { expect, test } from '@playwright/test';
import { forecastBasis, mockAPI, themes } from './fixtures.mjs';
import { assertNoOverflow, captureBrowserErrors, ready } from './helpers.mjs';
import { renderedContrast } from './rendered-contrast.mjs';

const extraItems = ['SAP.DE', 'ASML.AS', 'VUSA.L', 'BAS.DE', 'EUNL.DE'].map((ticker, index) => ({
  ...forecastBasis.items[0], instrumentId: index + 3, ticker, name: ticker, units: '0',
  priceEur: '135.27', priceSource: 'DEFAULT', invested: '0.00', dividendsReceived: '0.00',
}));

for (const theme of themes) {
  test(`${theme} forecast keeps tint readable and headers sticky inside the scrolling table`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('holdings.theme', value), theme);
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    await page.route('**/api/portfolios/1/forecast', route => route.fulfill({ json: {
      ...forecastBasis, items: [...forecastBasis.items, ...extraItems],
    } }));
    await page.route('**/api/portfolios/1/forecast-settings', route => route.fulfill({ json: {
      scenario: 'REALISTIC',
      rates: { OPTIMISTIC: '7.00', REALISTIC: '5.00', NORMAL: '2.00', PESSIMISTIC: '-3.00' },
      savings: extraItems.map(item => ({ instrumentId: item.instrumentId, amount: '20.00' })),
    } }));
    await page.goto('/portfolios/1/forecast');
    await ready(page, 'forecast');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const region = page.getByRole('region', { name: 'Monthly projection table' });
    const label = `${theme}/${page.viewportSize().width}px`;
    await assertNoOverflow(page, label);

    await region.scrollIntoViewIfNeeded();
    const measure = scrolled => region.evaluate((viewport, scrolled) => {
      if (scrolled) {
        viewport.scrollLeft = 128;
        viewport.scrollTop = 168;
      }
      const { tHead, tBodies: [body] } = viewport.querySelector('table');
      const [group, columns] = tHead.rows;
      const date = group.cells[0].getBoundingClientRect();
      const groupBox = group.cells[1].getBoundingClientRect();
      const column = columns.cells[0].getBoundingClientRect();
      const visibleRow = [...body.rows].find(row => row.getBoundingClientRect().top >= column.bottom);
      return {
        left: viewport.scrollLeft, top: viewport.scrollTop, pageLeft: window.scrollX,
        dateX: date.left, dateY: date.top, bodyDateX: visibleRow.cells[0].getBoundingClientRect().left,
        groupX: groupBox.left, groupY: groupBox.top, columnY: column.top, gap: column.top - groupBox.bottom,
      };
    }, scrolled);
    const before = await measure(false);
    const after = await measure(true);
    expect(after.left, label).toBe(128);
    expect(after.top, label).toBe(168);
    expect(after.pageLeft, label).toBe(0);
    expect(after.dateX, label).toBeCloseTo(before.dateX, 1);
    expect(after.bodyDateX, label).toBeCloseTo(before.dateX, 1);
    expect(after.dateY, label).toBeCloseTo(before.dateY, 1);
    expect(after.groupY, label).toBeCloseTo(before.groupY, 1);
    expect(after.groupX, label).toBeCloseTo(before.groupX - after.left, 1);
    expect(Math.abs(after.gap), `${label}: sticky header rows meet, measured gap ${after.gap}px`).toBeLessThanOrEqual(1);
    await assertNoOverflow(page, label);

    const surfaces = await region.locator('table').evaluate(table => {
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      function rgba(value) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = value;
        context.fillRect(0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data];
      }
      const samples = [...table.tHead.rows, ...[...table.tBodies[0].rows].slice(0, 2)];
      return samples.map((row, index) => [...row.cells].map((cell, cellIndex) => {
        const style = getComputedStyle(cell);
        const painted = rgba(style.backgroundColor);
        const baseColor = style.getPropertyValue(index < 2 || index === 3 ? '--surface-sunken' : '--surface');
        const base = rgba(baseColor);
        const shouldTint = index === 1 || (cellIndex > 0 && cellIndex < row.cells.length - 1);
        return { alpha: painted[3], tinted: painted.join() !== base.join(), shouldTint };
      }));
    });
    for (const cells of surfaces) {
      for (const { alpha, tinted, shouldTint } of cells) {
        expect(alpha, label).toBe(255);
        expect(tinted, label).toBe(shouldTint);
      }
    }
    for (const selector of ['thead tr:first-child th[scope="colgroup"]', 'thead tr:nth-child(2) th', 'tbody tr:nth-child(3) td', 'tbody tr:nth-child(4) td']) {
      const sample = region.locator(selector).first();
      expect((await renderedContrast(sample)).ratio, `${label} ${selector}`).toBeGreaterThanOrEqual(4.5);
    }

    // Native details and inputs must remain operable from the keyboard.
    const columns = page.getByTestId('forecast-columns').locator('summary');
    await columns.press('Enter');
    const units = page.getByRole('checkbox', { name: 'Units', exact: true });
    await expect(units).toBeChecked();
    await units.press('Space');
    await expect(units).not.toBeChecked();
    await expect(region.getByRole('columnheader', { name: 'Units', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Reset columns' }).press('Enter');
    await expect(units).toBeChecked();
    await expect(region.getByRole('columnheader', { name: 'Units', exact: true })).toHaveCount(7);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}
