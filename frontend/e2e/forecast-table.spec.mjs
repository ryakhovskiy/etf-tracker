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

  test(`${theme} forecast horizon updates the chart and paginated end date without page overflow`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('holdings.theme', value), theme);
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    await page.goto('/portfolios/1/forecast');
    await ready(page, 'forecast');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    const forecast = page.getByTestId('forecast');
    const input = forecast.getByRole('textbox', { name: 'Forecast length in years, from 5 to 60' });
    const period = forecast.getByLabel('Visible chart period');
    const monthly = forecast.getByRole('region', { name: 'Monthly projection', exact: true });
    const lastDate = monthly.getByTestId('forecast-row').last().getByRole('rowheader');
    const next = monthly.getByRole('button', { name: 'Next', exact: true });
    const save = forecast.getByRole('button', { name: 'Save', exact: true });
    const label = `${theme}/${page.viewportSize().width}px`;
    await expect(input).toHaveAttribute('inputmode', 'numeric');
    await monthly.getByLabel('Rows per page').selectOption('250');
    async function checkHorizon(years, end, pageCount) {
      await expect(input).toHaveValue(String(years));
      await expect(input).toHaveAccessibleDescription(`Until ${end}`);
      await expect(period).toHaveText(`13.11.2026 – ${end}`);
      await expect(forecast.getByRole('list', { name: 'Projection by year' }).getByRole('heading').last()).toHaveText(end.slice(-4));
      await expect(monthly.getByText(`Page 1 of ${pageCount}`, { exact: true })).toBeVisible();
      await assertNoOverflow(page, `${label}/${years} years`);
    }

    await checkHorizon(44, '13.11.2070', 3);
    await expect(save).toBeDisabled();
    await input.fill('60');
    await checkHorizon(60, '13.11.2086', 3);
    await expect(save).toBeEnabled();
    await next.click();
    await next.click();
    await expect(lastDate).toHaveText('13.11.2086');
    await expect(next).toBeDisabled();

    await input.press('Home');
    await input.press('Shift+End');
    await input.press('5');
    await expect(input).toBeFocused();
    await checkHorizon(5, '13.11.2031', 1);
    await expect(lastDate).toHaveText('13.11.2031');
    await expect(next).toBeDisabled();

    await input.fill('61');
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(input).toHaveAccessibleDescription('Enter a whole number of years from 5 to 60.');
    await expect(forecast.getByTestId('forecast-horizon-message')).toBeVisible();
    await expect(monthly).toHaveCount(0);
    await expect(save).toBeDisabled();
    await assertNoOverflow(page, `${label}/invalid length`);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });

  test(`${theme} Advanced forecast fits and shades the active event months`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('holdings.theme', value), theme);
    const unexpected = await mockAPI(page);
    const errors = captureBrowserErrors(page);
    await page.route('**/api/portfolios/1/forecast-settings', route => route.fulfill({ json: {
      scenario: 'REALISTIC',
      rates: { OPTIMISTIC: '7.00', REALISTIC: '5.00', NORMAL: '2.00', PESSIMISTIC: '-3.00' },
      savings: [], horizonYears: 5, model: 'SIMPLE', cycles: null,
    } }));
    await page.goto('/portfolios/1/forecast');
    await ready(page, 'forecast');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const label = `${theme}/${page.viewportSize().width}px`;
    const simple = page.getByRole('radio', { name: 'Simple', exact: true });
    const advanced = page.getByRole('radio', { name: 'Advanced', exact: true });
    const plot = page.getByRole('group', { name: 'Forecast chart', exact: true });
    const areas = plot.locator('.forecast-cycle-area');
    const bear = plot.locator('.forecast-cycle-area.is-bear .recharts-reference-area-rect');
    const bull = plot.locator('.forecast-cycle-area.is-bull .recharts-reference-area-rect');
    await expect(simple).toBeChecked();
    await expect(areas).toHaveCount(0);
    await simple.press('ArrowRight');
    await expect(advanced).toBeChecked();
    await expect(advanced).toBeFocused();
    await expect(page.getByTestId('forecast-cycle-count')).toHaveText('8 bear markets · 8 bull markets');
    await expect(page.getByTestId('forecast-cycle-legend')).toContainText('Shaded periods');
    await expect(areas).toHaveCount(2);
    await expect(bear).toBeVisible();
    await expect(bull).toBeVisible();
    await assertNoOverflow(page, `${label}/Advanced defaults`);

    const paint = loc => loc.evaluate(area => {
      const style = getComputedStyle(area);
      const { width, height } = area.getBoundingClientRect();
      return { fill: style.fill, opacity: Number(style.fillOpacity), width, height };
    });
    const bearPaint = await paint(bear);
    const bullPaint = await paint(bull);
    for (const area of [bearPaint, bullPaint]) {
      expect(area.width, label).toBeGreaterThan(10);
      expect(area.height, label).toBeGreaterThan(100);
      expect(area.fill, label).not.toBe('none');
      expect(area.opacity, label).toBeGreaterThan(0);
    }
    expect(bearPaint.fill, label).not.toBe(bullPaint.fill);

    const bearStripe = plot.locator('.forecast-cycle-stripe[data-kind="BEAR"]');
    const bullStripe = plot.locator('.forecast-cycle-stripe[data-kind="BULL"]');
    const swatches = page.getByTestId('forecast-cycle-legend');
    await expect(bearStripe).toHaveCSS('stroke-dasharray', 'none');
    await expect(bullStripe).not.toHaveCSS('stroke-dasharray', 'none');
    for (const [stripe, swatch, pattern] of [
      [bearStripe, swatches.locator('.is-bear i'), 'solid'],
      [bullStripe, swatches.locator('.is-bull i'), 'dashed'],
    ]) {
      await expect(stripe).toBeVisible();
      await expect(stripe).toHaveCSS('stroke-opacity', '1');
      expect((await renderedContrast(stripe, 'stroke')).ratio, label).toBeGreaterThanOrEqual(3);
      await expect(swatch).toHaveCSS('border-top-style', pattern);
      await expect(swatch).toHaveCSS('border-top-color', await stripe.evaluate(path => getComputedStyle(path).stroke));
    }

    await plot.scrollIntoViewIfNeeded();
    const box = await bear.boundingBox();
    const elapsed = Date.parse('2027-02-13') - Date.parse(forecastBasis.asOf);
    const length = Date.parse('2027-11-13') - Date.parse(forecastBasis.asOf);
    await page.mouse.move(box.x + box.width * elapsed / length, box.y + box.height / 2);
    await expect(page.getByTestId('forecast-tooltip-regime')).toHaveText('Bear market, month 3 of 12');
    await assertNoOverflow(page, `${label}/Advanced tooltip`);

    const percent = page.getByRole('textbox', { name: 'Bear market 1 total decline in percent' });
    await expect(percent).toHaveValue('−30,00');
    await percent.fill('31.25');
    await expect(percent).toBeFocused();
    await expect(percent).toHaveAttribute('aria-invalid', 'false');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    const add = page.getByRole('button', { name: 'Add bull market', exact: true });
    await add.click();
    await expect(percent).toHaveValue('−31,25');
    await expect(page.getByTestId('forecast-cycle-count')).toHaveText('8 bear markets · 9 bull markets');
    await expect(page.getByTestId('forecast-cycle-16-outside')).toHaveText('outside the forecast');
    await assertNoOverflow(page, `${label}/Advanced edited`);
    await advanced.press('ArrowLeft');
    await expect(simple).toBeChecked();
    await expect(areas).toHaveCount(0);
    await expect(page.getByTestId('forecast-cycles')).toHaveCount(0);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}
