import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'HTMLElement', 'SVGElement', 'Node', 'MutationObserver']) {
  globalThis[key] = dom.window[key];
}
globalThis.self = dom.window;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import('@testing-library/react');
const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
const { RouterContext } = await import('next/dist/shared/lib/router-context.shared-runtime.js');
const { Forecast } = await import('../components/forecast.tsx');
const { PortfolioUpdatesProvider } = await import('../components/portfolio-updates.tsx');
const { PortfolioWorkspace } = await import('../components/portfolio-workspace.tsx');
const { chartPeriodStorageKey } = await import('../lib/chart-range.ts');

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const defaults = {
  scenario: 'REALISTIC',
  rates: { OPTIMISTIC: '7.00', REALISTIC: '5.00', NORMAL: '2.00', PESSIMISTIC: '-3.00' },
  savings: [],
};
const item = {
  instrumentId: 1, ticker: 'ALP', name: 'Alpha', units: '2.000000', priceEur: '120.0000',
  priceSource: 'QUOTE', quoteDate: '2026-12-14', annualDividendPerUnitEur: '12.0000',
};
const unheld = {
  ...item, instrumentId: 2, ticker: 'BET', name: 'Beta', units: '0',
  priceEur: '80.0000', priceSource: 'DEFAULT', annualDividendPerUnitEur: '0.0000',
};
const missing = {
  ...item, instrumentId: 3, ticker: 'GAM', name: 'Gamma',
  priceEur: null, priceSource: null, quoteDate: null, annualDividendPerUnitEur: null,
};
const basis = {
  asOf: '2026-12-15', invested: '67.89', dividendsReceived: '11.23',
  dividendsIncomplete: false, items: [item],
};
const portfolio = { id: 8, name: 'Growth', instrumentIds: [1], itemCount: 1, itemLimit: 30, createdAt: '2025-01-01' };
const router = { push() {}, prefetch() {}, pathname: '/portfolios/8/forecast', asPath: '/portfolios/8/forecast' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const text = node => node.textContent.replace(/\s+/gu, ' ').trim();
const edit = (name, value) => fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
const table = () => within(screen.getByRole('table'));
const totals = () => table().getAllByRole('row').slice(2, 4)
  .map(row => text(within(row).getAllByRole('cell').at(-1)));
const headerRows = () => [...screen.getByRole('table').tHead.rows].map(row => [...row.cells].map(text));
const tile = year => screen.getByRole('heading', { name: String(year), exact: true }).closest('li');
const tileValues = year => [...tile(year).querySelectorAll('dd')].map(text);
const horizonLabel = 'Forecast length in years, from 5 to 60';
const visiblePeriod = () => text(screen.getByLabelText('Visible chart period'));
const lastRowDate = () => text(within(screen.getAllByTestId('forecast-row').at(-1)).getByRole('rowheader'));
const tileHeadings = () => within(screen.getByRole('list', { name: 'Projection by year' })).getAllByRole('heading').map(text);

function fetchForecast(t, { data = basis, settings = defaults, put } = {}) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/api/portfolios/8/forecast')) return json(typeof data === 'function' ? data() : data);
    if (url.endsWith('/api/portfolios/8/forecast-settings')) {
      if (init.method === 'PUT') {
        assert.ok(put, 'unexpected forecast settings write');
        return put(JSON.parse(init.body));
      }
      return json(typeof settings === 'function' ? settings() : settings);
    }
    // The full workspace keeps other panels mounted. Only Forecast uses data in this fixture.
    return json({ error: { code: 'UNEXPECTED_ENDPOINT', message: 'Unexpected fixture request' } }, 404);
  });
}

function mountForecast() {
  return render(React.createElement(AppRouterContext.Provider, { value: router }, React.createElement(Forecast, { id: '8' })));
}

async function ready() {
  return screen.findByRole('heading', { name: 'Projection', exact: true });
}

test('portfolio navigation puts Forecast after Manage items and activates its route', async t => {
  fetchForecast(t);
  render(React.createElement(AppRouterContext.Provider, { value: router },
    React.createElement(RouterContext.Provider, { value: router },
      React.createElement(PathnameContext.Provider, { value: '/portfolios/8/forecast' },
        React.createElement(PortfolioWorkspace, { portfolio })))));
  const nav = within(screen.getByRole('navigation', { name: 'Portfolio' }));
  const links = nav.getAllByRole('link');
  assert.deepEqual(links.slice(-2).map(link => link.getAttribute('aria-label')), ['Manage items', 'Forecast']);
  const link = nav.getByRole('link', { name: 'Forecast' });
  assert.equal(link.getAttribute('href'), '/portfolios/8/forecast');
  assert.equal(link.getAttribute('aria-current'), 'page');
  await ready();
});

test('default Realistic scenario and rates are visible and scenario changes update table and tiles', async t => {
  fetchForecast(t, { settings: { ...defaults, savings: [{ instrumentId: 1, amount: '30.00' }] } });
  mountForecast();
  await ready();

  assert.equal(screen.getByRole('radio', { name: 'Realistic' }).checked, true);
  for (const [label, rate] of [['Optimistic', '7,00'], ['Realistic', '5,00'], ['Normal', '2,00'], ['Pessimistic', '-3,00']]) {
    assert.equal(screen.getByRole('textbox', { name: new RegExp(`^${label} growth rate`) }).value, rate);
  }
  const headers = table().getAllByRole('row').slice(0, 2).map(row => [...row.cells].map(text));
  assert.deepEqual(headers, [['Date', 'ALP', 'Total €'], ['Price €', 'Units', 'Value €']]);
  // Row 0 is 2 × 120. Month 1 value = 2 × 120 × (1 + g/1200) + 30.
  assert.deepEqual(totals(), ['240,00 €', '271,00 €']);
  // For Dec 2031, k=60. V=240x^k+30(x^k−1)/(x−1), x=1+g/1200.
  // Invested = 67.89 + 60 × 30; dividends = 11.23 + (x/120) × sum(V_0…V_59).
  assert.deepEqual(tileValues(2031), ['1.867,89 €', '2.348,19 €', '630,18 €', '2.978,36 €']);
  fireEvent.click(screen.getByRole('radio', { name: 'Pessimistic' }));
  assert.deepEqual(totals(), ['240,00 €', '269,40 €']);
  assert.deepEqual(tileValues(2031), ['1.867,89 €', '1.879,98 €', '543,31 €', '2.423,29 €']);
  assert.doesNotMatch(text(screen.getByRole('table')), /dividends/i);
});

test('the Forecast table formats Units for existing holdings and projected purchases', async t => {
  fetchForecast(t, {
    data: { ...basis, items: [item, { ...unheld, units: '999.950000' }] },
    settings: { ...defaults, savings: [{ instrumentId: 1, amount: '30.00' }] },
  });
  mountForecast();
  await ready();

  const [, columnHeaders, today, month1] = table().getAllByRole('row');
  const unitColumns = within(columnHeaders).getAllByRole('columnheader')
    .map((header, index) => header.textContent === 'Units' ? index : -1)
    .filter(index => index !== -1);
  const displayedUnits = row => {
    const cells = within(row).getAllByRole('cell');
    return unitColumns.map(index => cells[index].textContent);
  };
  assert.deepEqual(displayedUnits(today), ['2,0', '1.000']);
  assert.deepEqual(displayedUnits(month1), ['2,2', '1.000']);
});

test('validates drafts and saves the selected scenario and normalized amounts as a full replacement', async t => {
  const writes = [];
  fetchForecast(t, {
    data: { ...basis, items: [item, unheld] },
    put: body => { writes.push(body); return json(body); },
  });
  mountForecast();
  await ready();
  const save = screen.getByRole('button', { name: 'Save' });
  const alphaLabel = /ALP Alpha/;
  const normalLabel = /^Normal growth rate/;
  assert.equal(save.disabled, true);

  edit(alphaLabel, '0,99');
  assert.match(screen.getByRole('alert').textContent, /1,00.*5\.000,00/);
  assert.equal(screen.getByRole('textbox', { name: alphaLabel }).getAttribute('aria-invalid'), 'true');
  assert.equal(save.disabled, true);
  fireEvent.click(save);
  assert.equal(writes.length, 0);

  edit(alphaLabel, '123,45');
  edit(normalLabel, '50,01');
  assert.match(screen.getByRole('alert').textContent, /-50 to 50/);
  assert.equal(save.disabled, true);
  edit(normalLabel, '0,001');
  assert.match(screen.getByRole('alert').textContent, /up to 2 decimals/);
  assert.equal(save.disabled, true);

  edit(normalLabel, '-2,5');
  edit(/BET Beta/, '0');
  fireEvent.click(screen.getByRole('radio', { name: 'Normal' }));
  assert.equal(screen.queryAllByRole('alert').length, 0);
  assert.equal(save.disabled, false);
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.deepEqual(writes, [{
    scenario: 'NORMAL', rates: { ...defaults.rates, NORMAL: '-2.50' },
    savings: [{ instrumentId: 1, amount: '123.45' }],
    horizonYears: 44, model: 'SIMPLE',
  }]);
  assert.equal(save.disabled, true);
});

test('unpriced items are disabled and listed, and their saved amounts do not affect projections', async t => {
  fetchForecast(t, {
    data: { ...basis, items: [item, unheld, missing] },
    settings: { ...defaults, savings: [{ instrumentId: 3, amount: '5000.00' }] },
  });
  mountForecast();
  await ready();
  assert.equal(screen.getByRole('textbox', { name: /GAM Gamma/ }).disabled, true);
  assert.equal(screen.getByRole('textbox', { name: /BET Beta/ }).disabled, false);
  assert.equal(text(screen.getByText('No price for GAM: excluded')), 'No price for GAM: excluded');
  assert.equal(screen.getByRole('link', { name: 'Sync dividends' }).getAttribute('href'), '/portfolios/8/dividends');
  assert.match(text(screen.getByText(/Dividend figures may be incomplete/)), /Dividend figures may be incomplete/);
  assert.deepEqual([...table().getAllByRole('row')[0].cells].map(text), ['Date', 'ALP', 'Total €']);
  assert.deepEqual(totals(), ['240,00 €', '241,00 €']);
  assert.equal(tileValues(2031)[0], '67,89 €');
});

test('the FX warning flag exposes the dividend notice even with a known dividend basis', async t => {
  fetchForecast(t, { data: { ...basis, dividendsIncomplete: true } });
  mountForecast();
  await ready();
  assert.match(text(screen.getByText(/Dividend figures may be incomplete/)), /Dividend figures may be incomplete/);
});

test('tiles show only future years and complete dividend data needs no notice', async t => {
  fetchForecast(t, { data: { ...basis, asOf: '2046-03-15' } });
  mountForecast();
  await ready();
  assert.deepEqual(tileHeadings(), ['2051', '2056', '2061', '2065', '2070', '2075', '2080', '2085', '2090']);
  assert.equal(screen.queryByText(/Dividend figures may be incomplete/) === null, true);
});

test('the chart starts at Max regardless of dashboard storage and retains independent range controls', async t => {
  window.localStorage.setItem(chartPeriodStorageKey, '3');
  fetchForecast(t, { data: { ...basis, items: [item, { ...unheld, units: '1' }] } });
  mountForecast();
  await ready();
  const chart = within(screen.getByTestId('forecast-chart'));
  const period = chart.getByRole('combobox', { name: 'Chart time period' });
  const span = () => text(chart.getByLabelText('Visible chart period'));
  assert.equal(period.value, 'max');
  assert.equal(screen.getByRole('textbox', { name: horizonLabel }).value, '44');
  assert.equal(span(), '15.12.2026 – 15.12.2070');
  fireEvent.click(chart.getByRole('button', { name: 'Zoom in' }));
  assert.equal(period.value, 'custom');
  const zoomed = span();
  fireEvent.click(chart.getByRole('button', { name: 'Pan left' }));
  assert.notEqual(span(), zoomed);
  edit(horizonLabel, '5');
  assert.equal(period.value, 'custom');
  assert.equal(span(), '15.12.2026 – 15.12.2031');
  assert.equal(chart.getByRole('button', { name: 'Pan right' }).disabled, true);
  fireEvent.change(period, { target: { value: '6' } });
  assert.equal(period.value, '6');
  assert.equal(span(), '15.06.2031 – 15.12.2031');
  assert.equal(window.localStorage.getItem(chartPeriodStorageKey), '3');
});

test('a saved forecast length controls the live chart, milestones and paginated end date, and persists on Save', async t => {
  let saved = { ...defaults, horizonYears: 10 };
  const writes = [];
  fetchForecast(t, {
    settings: () => saved,
    put: body => { writes.push(body); saved = body; return json(body); },
  });
  const view = mountForecast();
  await ready();
  const field = screen.getByRole('textbox', { name: horizonLabel });
  const save = screen.getByRole('button', { name: 'Save' });
  const status = screen.getByTestId('forecast-save-state');
  const monthly = within(screen.getByRole('region', { name: 'Monthly projection', exact: true }));
  const next = monthly.getByRole('button', { name: 'Next', exact: true });
  fireEvent.change(monthly.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '250' } });
  assert.equal(field.value, '10');
  assert.equal(field.getAttribute('inputmode'), 'numeric');
  assert.equal(text(document.getElementById(field.getAttribute('aria-describedby'))), 'Until 15.12.2036');
  assert.equal(visiblePeriod(), '15.12.2026 – 15.12.2036');
  assert.deepEqual(tileHeadings(), ['2031', '2036']);
  assert.equal(lastRowDate(), '15.12.2036');
  assert.equal(save.disabled, true);

  edit(horizonLabel, ' 10 ');
  assert.equal(save.disabled, true);
  edit(horizonLabel, '60');
  assert.equal(visiblePeriod(), '15.12.2026 – 15.12.2086');
  assert.deepEqual(tileHeadings().slice(-5), ['2070', '2075', '2080', '2085', '2086']);
  assert.ok(monthly.getByText('Page 1 of 3'));
  fireEvent.click(next);
  fireEvent.click(next);
  assert.ok(monthly.getByText('Page 3 of 3'));
  assert.equal(next.disabled, true);
  assert.equal(lastRowDate(), '15.12.2086');

  edit(horizonLabel, '05');
  assert.equal(visiblePeriod(), '15.12.2026 – 15.12.2031');
  assert.deepEqual(tileHeadings(), ['2031']);
  assert.ok(monthly.getByText('Page 1 of 1'));
  assert.equal(next.disabled, true);
  assert.equal(lastRowDate(), '15.12.2031');

  edit(horizonLabel, '60');
  assert.ok(monthly.getByText('Page 1 of 3'));
  assert.equal(monthly.getByRole('button', { name: 'Previous', exact: true }).disabled, true);
  assert.equal(next.disabled, false);

  edit(horizonLabel, '05');
  assert.equal(status.dataset.state, 'unsaved');
  assert.equal(text(status), 'Unsaved changes');
  assert.equal(save.disabled, false);
  assert.deepEqual(writes, []);

  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.deepEqual(writes, [{ ...defaults, horizonYears: 5, model: 'SIMPLE' }]);
  assert.equal(save.disabled, true);
  view.unmount();
  mountForecast();
  await ready();
  assert.equal(screen.getByRole('textbox', { name: horizonLabel }).value, '5');
  assert.equal(visiblePeriod(), '15.12.2026 – 15.12.2031');
  assert.equal(screen.getByRole('button', { name: 'Save' }).disabled, true);
});

test('invalid forecast length links its error, blocks Save, and replaces the chart, tiles and table', async t => {
  fetchForecast(t);
  mountForecast();
  await ready();
  const field = screen.getByRole('textbox', { name: horizonLabel });
  const save = screen.getByRole('button', { name: 'Save' });
  for (const invalid of ['', '4', '61', '5.5']) {
    edit(horizonLabel, invalid);
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    const error = document.getElementById(field.getAttribute('aria-describedby'));
    assert.equal(error.getAttribute('role'), 'alert');
    assert.equal(text(error), 'Enter a whole number of years from 5 to 60.');
    assert.equal(text(screen.getByTestId('forecast-horizon-message')), 'Enter a valid forecast length (5 to 60 years) to see the projection.');
    assert.equal(text(screen.getByTestId('forecast-save-state')), 'Fix the highlighted fields to save.');
    assert.equal(screen.queryAllByTestId('forecast-chart').length, 0);
    assert.equal(screen.queryAllByRole('list', { name: 'Projection by year' }).length, 0);
    assert.equal(screen.queryAllByRole('table').length, 0);
    assert.equal(save.disabled, true);
    fireEvent.click(save);
  }
  edit(horizonLabel, '44');
  assert.equal(field.getAttribute('aria-invalid'), 'false');
  assert.equal(text(document.getElementById(field.getAttribute('aria-describedby'))), 'Until 15.12.2070');
  assert.equal(screen.queryAllByRole('alert').length, 0);
  assert.equal(save.disabled, true);
  assert.ok(screen.getByRole('table'));
});

test('the legend updates the ticker groups, row totals and all four tile figures and restores them on reselect', async t => {
  fetchForecast(t, {
    data: { ...basis, items: [
      { ...item, invested: '60.00', dividendsReceived: '11.23' },
      { ...unheld, units: '1', invested: '7.89', dividendsReceived: '0.00' },
    ] },
    settings: { ...defaults, rates: { ...defaults.rates, REALISTIC: '0.00' }, savings: [{ instrumentId: 1, amount: '30.00' }], horizonYears: 5 },
  });
  mountForecast();
  await ready();
  const legend = within(screen.getByRole('group', { name: 'Chart tickers' }));
  const alpha = legend.getByRole('button', { name: 'Alpha' });
  const beta = legend.getByRole('button', { name: 'Beta' });
  assert.ok(screen.getByText('Toggle tickers to update the chart, tiles and table.'));
  assert.equal(alpha.getAttribute('aria-pressed'), 'true');
  const allHeaders = [['Date', 'ALP', 'BET', 'Total €'], ['Price €', 'Units', 'Value €', 'Price €', 'Units', 'Value €']];
  const allTotals = ['320,00 €', '350,00 €'];
  const allTiles = ['1.867,89 €', '2.120,00 €', '573,73 €', '2.693,73 €'];
  assert.deepEqual(headerRows(), allHeaders);
  assert.deepEqual(totals(), allTotals);
  assert.deepEqual(tileValues(2031), allTiles);

  fireEvent.click(alpha);
  assert.equal(alpha.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(headerRows(), [['Date', 'BET', 'Total €'], ['Price €', 'Units', 'Value €']]);
  assert.deepEqual(totals(), ['80,00 €', '80,00 €']);
  assert.deepEqual(tileValues(2031), ['7,89 €', '80,00 €', '0,00 €', '80,00 €']);
  const firstRow = screen.getAllByTestId('forecast-row')[0];
  assert.deepEqual(within(firstRow).getAllByRole('cell').map(text), ['80,00 €', '1,0', '80,00 €', '80,00 €']);

  fireEvent.click(beta);
  assert.equal(text(screen.getByTestId('forecast-no-tickers')), 'No tickers selected. Use the legend to show a ticker.');
  assert.equal(text(screen.getByTestId('forecast-no-tickers-table')), 'No tickers selected. Use the legend to show a ticker.');
  assert.equal(screen.queryAllByRole('table').length, 0);
  assert.equal(screen.queryAllByRole('list', { name: 'Projection by year' }).length, 0);

  fireEvent.click(alpha);
  assert.deepEqual(headerRows(), [['Date', 'ALP', 'Total €'], ['Price €', 'Units', 'Value €']]);
  assert.deepEqual(totals(), ['240,00 €', '270,00 €']);
  fireEvent.click(beta);
  assert.deepEqual(headerRows(), allHeaders);
  assert.deepEqual(totals(), allTotals);
  assert.deepEqual(tileValues(2031), allTiles);
});

test('column controls apply across ticker groups, keep one data column and reset the original table', async t => {
  fetchForecast(t, {
    data: { ...basis, items: [item, { ...unheld, units: '1' }] },
    settings: { ...defaults, horizonYears: 60 },
  });
  mountForecast();
  await ready();
  const control = screen.getByTestId('forecast-columns');
  control.querySelector('summary').click();
  assert.equal(control.open, true);
  const checkbox = (key, name) => {
    const input = within(control).getByRole('checkbox', { name, exact: true });
    assert.equal(input.dataset.testid, `forecast-column-${key}`);
    return input;
  };
  const price = checkbox('price', 'Price €');
  const units = checkbox('units', 'Units');
  const value = checkbox('value', 'Value €');
  const total = checkbox('total', 'Total €');
  const firstRow = () => [...screen.getAllByTestId('forecast-row')[0].cells].map(text);
  const spans = () => {
    const element = screen.getByRole('table');
    return {
      headers: [...element.tHead.rows[0].cells].map(cell => cell.colSpan),
      columns: [...element.querySelectorAll('colgroup')].map(group => group.span),
    };
  };
  for (const input of [price, units, value, total]) assert.equal(input.checked, true);
  const original = firstRow();
  assert.deepEqual(spans(), { headers: [1, 3, 3, 1], columns: [1, 3, 3, 1] });

  fireEvent.click(units);
  assert.deepEqual(headerRows(), [['Date', 'ALP', 'BET', 'Total €'], ['Price €', 'Value €', 'Price €', 'Value €']]);
  assert.deepEqual(spans(), { headers: [1, 2, 2, 1], columns: [1, 2, 2, 1] });
  assert.deepEqual(firstRow(), [original[0], '120,00 €', '240,00 €', '80,00 €', '80,00 €', '320,00 €']);

  fireEvent.click(total);
  assert.deepEqual(headerRows(), [['Date', 'ALP', 'BET'], ['Price €', 'Value €', 'Price €', 'Value €']]);
  assert.deepEqual(firstRow(), [original[0], '120,00 €', '240,00 €', '80,00 €', '80,00 €']);
  fireEvent.click(price);
  assert.deepEqual(spans(), { headers: [1, 1, 1], columns: [1, 1, 1] });
  assert.deepEqual(headerRows(), [['Date', 'ALP', 'BET'], ['Value €', 'Value €']]);
  assert.deepEqual(firstRow(), [original[0], '240,00 €', '80,00 €']);
  assert.equal(value.disabled, true);
  value.click();
  assert.equal(value.checked, true);

  fireEvent.click(total);
  assert.equal(value.disabled, false);
  fireEvent.click(value);
  assert.equal(total.disabled, true);
  assert.deepEqual(headerRows(), [['Date', 'Total €']]);
  assert.deepEqual(spans(), { headers: [1, 1], columns: [1, 1] });
  assert.deepEqual(firstRow(), [original[0], '320,00 €']);
  fireEvent.click(within(control).getByRole('button', { name: 'Reset columns' }));
  for (const input of [price, units, value, total]) assert.equal(input.checked, true);
  assert.deepEqual(spans(), { headers: [1, 3, 3, 1], columns: [1, 3, 3, 1] });
  assert.deepEqual(firstRow(), original);
});

test('ticker tint markers span only each group’s headers and body cells', async t => {
  fetchForecast(t, { data: { ...basis, items: [item, { ...unheld, units: '1' }] } });
  mountForecast();
  await ready();
  const [groups, columns] = screen.getByRole('table').tHead.rows;
  const tint = cell => [...cell.classList].find(name => /^forecast-s\d+$/u.test(name)) ?? null;
  const [date, alpha, beta, total] = [...groups.cells].map(tint);
  assert.equal(date, null);
  assert.equal(total, null);
  assert.ok(alpha && beta && alpha !== beta);
  assert.deepEqual([...columns.cells].map(tint), [alpha, alpha, alpha, beta, beta, beta]);
  const firstRows = screen.getAllByTestId('forecast-row').slice(0, 2);
  for (const row of firstRows) {
    assert.deepEqual([...row.cells].map(tint), [null, alpha, alpha, alpha, beta, beta, beta, null]);
  }
});

test('edits made during a settings save remain in the draft when the previous save completes', async t => {
  let resolveSave;
  const response = new Promise(resolve => { resolveSave = resolve; });
  fetchForecast(t, { put: body => response.then(() => json(body)) });
  mountForecast();
  await ready();
  const alphaLabel = /ALP Alpha/;
  edit(alphaLabel, '100');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const saving = screen.getByRole('textbox', { name: alphaLabel });
  assert.equal(saving.disabled, false);
  edit(alphaLabel, '200');
  await act(async () => resolveSave());
  assert.equal(saving.value, '200');
  assert.equal(screen.getByRole('button', { name: 'Save' }).disabled, false);
});

test('editing a draft during Save cannot start a second PUT before the first finishes', async t => {
  let resolveSave;
  const response = new Promise(resolve => { resolveSave = resolve; });
  const writes = [];
  fetchForecast(t, {
    put: body => {
      writes.push(body);
      return response.then(() => json(body));
    },
  });
  mountForecast();
  await ready();
  edit(/ALP Alpha/, '100');
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  edit(/ALP Alpha/, '200');
  fireEvent.click(save);
  const writesWhileSaving = writes.length;
  await act(async () => resolveSave());
  assert.equal(writesWhileSaving, 1, 'overlapping writes can replace newer settings with older settings');
  assert.equal(save.disabled, false);
});

test('a later successful basis response leaves a settings load error visible', async t => {
  let resolveBasis;
  const pendingBasis = new Promise(resolve => { resolveBasis = resolve; });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/forecast-settings')) {
      return json({ error: { code: 'INTERNAL_ERROR', message: 'Forecast settings are unavailable.' } }, 500);
    }
    return pendingBasis;
  });
  mountForecast();
  await screen.findByRole('alert');
  await act(async () => resolveBasis(json(basis)));
  assert.match(screen.queryByRole('alert')?.textContent ?? '', /Forecast settings are unavailable/);
});

test('switching from Simple changes the live forecast and saves Advanced without copying the defaults', async t => {
  let saved = { ...defaults, horizonYears: 5, model: 'SIMPLE', cycles: null };
  const writes = [];
  fetchForecast(t, {
    settings: () => saved,
    put: body => { writes.push(body); saved = { ...saved, ...body }; return json(saved); },
  });
  const mounted = mountForecast();
  await ready();
  const simple = screen.getByRole('radio', { name: 'Simple', exact: true });
  const advanced = screen.getByRole('radio', { name: 'Advanced', exact: true });
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  assert.equal(simple.checked, true);
  assert.ok(!screen.queryByTestId('forecast-cycles'));
  assert.ok(!screen.queryByTestId('forecast-cycle-legend'));
  assert.equal(save.disabled, true);
  const simpleTotals = totals();
  assert.deepEqual(simpleTotals, ['240,00 €', '241,00 €']);

  fireEvent.click(advanced);
  assert.equal(advanced.checked, true);
  assert.equal(text(screen.getByTestId('forecast-cycle-count')), '8 bear markets · 8 bull markets');
  assert.match(text(screen.getByTestId('forecast-cycle-legend')), /Shaded periods are market events/);
  assert.deepEqual(totals(), ['240,00 €', '232,97 €']);
  assert.equal(text(screen.getByTestId('forecast-cycle-2-outside')), 'outside the forecast');
  assert.deepEqual(writes, []);
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.deepEqual(writes, [{ ...defaults, horizonYears: 5, model: 'ADVANCED' }]);

  mounted.unmount();
  mountForecast();
  await ready();
  assert.equal(screen.getByRole('radio', { name: 'Advanced', exact: true }).checked, true);
  assert.deepEqual(totals(), ['240,00 €', '232,97 €']);
  assert.equal(screen.getByRole('button', { name: 'Save', exact: true }).disabled, true);
});

test('the Advanced event editor adds, edits, validates, removes and resets absolute months', async t => {
  let saved = { ...defaults, savings: [{ instrumentId: 2, amount: '50.00' }], horizonYears: 5, model: 'ADVANCED', cycles: [] };
  const writes = [];
  fetchForecast(t, {
    data: { ...basis, items: [item, unheld] },
    settings: () => saved,
    put: body => { writes.push(body); saved = { ...saved, ...body }; return json(saved); },
  });
  mountForecast();
  await ready();
  const count = screen.getByTestId('forecast-cycle-count');
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  const change = (field, value) => fireEvent.change(field, { target: { value } });
  const invested = () => tileValues(2031)[0];
  assert.equal(invested(), '3.067,89 €');
  assert.match(text(count), /0 bear markets.*0 bull markets/);
  fireEvent.click(screen.getByRole('button', { name: 'Add bear market' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add bull market' }));
  assert.equal(text(count), '1 bear market · 1 bull market');
  assert.equal(screen.getByLabelText('Bear market 1 start month').value, '12');
  assert.equal(screen.getByLabelText('Bear market 1 start year').value, '2026');
  assert.equal(screen.getByLabelText('Bear market 1 total decline in percent').value, '−30,00');
  const bullMonth = screen.getByLabelText('Bull market 1 start month');
  const bullYear = screen.getByLabelText('Bull market 1 start year');
  assert.equal(bullMonth.value, '12');
  assert.equal(bullYear.value, '2027');
  assert.equal(screen.getByLabelText('Bull market 1 growth in percent per year').value, '20,00');
  assert.equal(text(screen.getByTestId('forecast-cycle-1-end')), 'ends Nov 2030');
  assert.equal(save.disabled, false);

  const duration = screen.getByLabelText(/Bear market 1 duration/);
  const percent = screen.getByLabelText('Bear market 1 total decline in percent');
  for (const [field, invalid, valid, message] of [
    [duration, '241', '12', /1 to 240/],
    [bullYear, '1999', '2027', /2000 to 2200/],
    [percent, '100', '−35,25', /99,99/],
  ]) {
    change(field, invalid);
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    assert.match(text(document.getElementById(field.getAttribute('aria-describedby'))), message);
    assert.equal(save.disabled, true);
    assert.equal(invested(), '3.067,89 €');
    assert.ok(table().getByRole('columnheader', { name: 'BET', exact: true }));
    fireEvent.click(save);
    assert.deepEqual(writes, []);
    change(field, valid);
    assert.equal(field.getAttribute('aria-invalid'), 'false');
  }
  change(bullMonth, '11');
  assert.match(text(screen.getByTestId('forecast-cycle-0-overlap')), /Bull market 1/);
  assert.match(text(screen.getByTestId('forecast-cycle-1-overlap')), /Bear market 1/);
  assert.equal(save.disabled, true);
  assert.equal(invested(), '3.067,89 €');
  change(bullMonth, '12');
  assert.equal(save.disabled, false);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Bull market 1' }));
  assert.equal(text(count), '1 bear market · 0 bull markets');
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.deepEqual(writes[0].cycles, [{ kind: 'BEAR', start: '2026-12', durationMonths: 12, percent: '35.25' }]);

  fireEvent.click(screen.getByRole('button', { name: 'Reset to default schedule' }));
  assert.equal(text(count), '8 bear markets · 8 bull markets');
  assert.equal(save.disabled, false);
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.equal(writes[1].cycles, null);
  assert.equal(save.disabled, true);
});

test('editing one untouched event writes the complete schedule as absolute calendar months', async t => {
  const writes = [];
  fetchForecast(t, {
    settings: { ...defaults, horizonYears: 5, model: 'ADVANCED', cycles: null },
    put: body => { writes.push(body); return json(body); },
  });
  mountForecast();
  await ready();
  const percent = screen.getByRole('textbox', { name: 'Bear market 1 total decline in percent' });
  fireEvent.change(percent, { target: { value: '31' } });
  fireEvent.blur(percent);
  assert.equal(percent.value, '−31,00');
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
  await screen.findByText('Saved.');
  assert.equal(writes[0].cycles.length, 16);
  assert.deepEqual(writes[0].cycles[0], { kind: 'BEAR', start: '2026-12', durationMonths: 12, percent: '31.00' });
  assert.deepEqual(writes[0].cycles.at(-1), { kind: 'BULL', start: '2063-12', durationMonths: 36, percent: '22.91' });
});

test('a reverted default schedule follows a new forecast month without rewriting an active edit', async t => {
  let asOf = '2026-12-15';
  fetchForecast(t, {
    data: () => ({ ...basis, asOf }),
    settings: { ...defaults, horizonYears: 5, model: 'ADVANCED', cycles: null },
  });
  const tree = activeTab => React.createElement(PortfolioUpdatesProvider, { activeTab },
    React.createElement(AppRouterContext.Provider, { value: router }, React.createElement(Forecast, { id: '8' })));
  const mounted = render(tree('forecast'));
  await ready();
  const percent = screen.getByLabelText('Bear market 1 total decline in percent');
  act(() => percent.focus());
  fireEvent.change(percent, { target: { value: '31' } });
  fireEvent.change(percent, { target: { value: '30' } });
  assert.equal(percent.value, '30');
  fireEvent.change(percent, { target: { value: '30,5' } });
  assert.equal(percent.value, '30,5');
  fireEvent.change(percent, { target: { value: '30' } });
  act(() => percent.blur());
  assert.equal(screen.getByLabelText('Bear market 1 total decline in percent').value, '−30,00');
  assert.equal(screen.getByRole('button', { name: 'Save', exact: true }).disabled, true);
  assert.equal(text(screen.getByTestId('forecast-save-state')), '');

  asOf = '2027-01-15';
  mounted.rerender(tree('dashboard'));
  mounted.rerender(tree('forecast'));
  await waitFor(() => assert.equal(screen.getByLabelText('Bear market 1 start month').value, '1'));
  assert.equal(screen.getByLabelText('Bear market 1 start year').value, '2027');
});

test('invalid event fields keep the live projection of a savings-only portfolio', async t => {
  fetchForecast(t, {
    data: { ...basis, items: [unheld], invested: '0.00', dividendsReceived: '0.00' },
    settings: {
      ...defaults, horizonYears: 5, model: 'ADVANCED', savings: [{ instrumentId: 2, amount: '50.00' }],
      cycles: [{ kind: 'BEAR', start: '2050-01', durationMonths: 12, percent: '30.00' }],
    },
  });
  mountForecast();
  await ready();
  const before = tileValues(2031);
  const tableBefore = totals();
  assert.equal(before[0], '3.000,00 €');
  edit('Bear market 1 total decline in percent', '');
  assert.ok(screen.getByTestId('forecast-chart'));
  assert.ok(!screen.queryByTestId('forecast-empty'));
  assert.deepEqual(tileValues(2031), before);
  assert.deepEqual(totals(), tableBefore);
  assert.equal(screen.getByRole('button', { name: 'Save', exact: true }).disabled, true);
});

test('leaving an event row normalizes its percent and moves it into chronological order', async t => {
  const writes = [];
  fetchForecast(t, {
    settings: {
      ...defaults, horizonYears: 5, model: 'ADVANCED',
      cycles: [
        { kind: 'BEAR', start: '2026-12', durationMonths: 12, percent: '30.00' },
        { kind: 'BULL', start: '2028-01', durationMonths: 12, percent: '20.00' },
      ],
    },
    put: body => { writes.push(body); return json(body); },
  });
  mountForecast();
  await ready();
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  const orderedKinds = () => within(screen.getByRole('list', { name: 'Market events' }))
    .getAllByRole('listitem').map(row => row.getAttribute('data-kind'));
  edit('Bear market 1 start year', '2031');
  const bear = screen.getByRole('textbox', { name: 'Bear market 1 total decline in percent' });
  fireEvent.change(bear, { target: { value: '-31.5' } });
  assert.equal(bear.value, '-31.5');
  assert.deepEqual(orderedKinds(), ['BEAR', 'BULL']);
  fireEvent.blur(bear, { relatedTarget: save });
  assert.deepEqual(orderedKinds(), ['BULL', 'BEAR']);
  assert.equal(screen.getByTestId('forecast-cycle-1-percent').value, '−31,50');

  const bull = screen.getByRole('textbox', { name: 'Bull market 1 growth in percent per year' });
  fireEvent.change(bull, { target: { value: '21.555' } });
  fireEvent.blur(bull, { relatedTarget: save });
  assert.equal(bull.value, '21.555');
  assert.equal(save.disabled, true);
  fireEvent.change(bull, { target: { value: '21.7' } });
  fireEvent.blur(bull, { relatedTarget: save });
  assert.equal(bull.value, '21,70');
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.deepEqual(writes[0].cycles, [
    { kind: 'BULL', start: '2028-01', durationMonths: 12, percent: '21.70' },
    { kind: 'BEAR', start: '2031-12', durationMonths: 12, percent: '31.50' },
  ]);
});

test('a save that leaves cycles alone adopts an event list changed elsewhere', async t => {
  const elsewhere = [{ kind: 'BULL', start: '2030-01', durationMonths: 18, percent: '21.70' }];
  const writes = [];
  fetchForecast(t, {
    settings: { ...defaults, horizonYears: 5, model: 'ADVANCED', cycles: null },
    put: body => { writes.push(body); return json({ ...body, cycles: elsewhere }); },
  });
  mountForecast();
  await ready();
  edit(/^Normal growth rate/, '2,5');
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.equal(writes[0].rates.NORMAL, '2.50');
  assert.equal(Object.hasOwn(writes[0], 'cycles'), false);
  assert.equal(text(screen.getByTestId('forecast-cycle-count')), '0 bear markets · 1 bull market');
  assert.equal(screen.getByLabelText('Bull market 1 start year').value, '2030');
  assert.equal(save.disabled, true);
});

test('a save response leaves cycle edits made while the request was pending in the draft', async t => {
  const initial = [{ kind: 'BEAR', start: '2026-12', durationMonths: 12, percent: '30.00' }];
  const elsewhere = [{ kind: 'BULL', start: '2030-01', durationMonths: 18, percent: '21.70' }];
  const writes = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  fetchForecast(t, {
    settings: { ...defaults, horizonYears: 5, model: 'ADVANCED', cycles: initial },
    put: body => {
      writes.push(body);
      return writes.length === 1 ? pending.then(() => json({ ...body, cycles: elsewhere })) : json(body);
    },
  });
  mountForecast();
  await ready();
  edit(horizonLabel, '6');
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  fireEvent.click(save);
  const percent = screen.getByLabelText('Bear market 1 total decline in percent');
  fireEvent.change(percent, { target: { value: '38' } });
  await act(async () => release());
  assert.equal(Object.hasOwn(writes[0], 'cycles'), false);
  assert.equal(percent.value, '38');
  assert.equal(save.disabled, false);
  fireEvent.click(save);
  await screen.findByText('Saved.');
  assert.deepEqual(writes[1].cycles, [{ ...initial[0], percent: '38.00' }]);
});

test('the Advanced add controls stop at 40 events and re-enable on removal', async t => {
  const cycles = Array.from({ length: 40 }, (_, i) => ({
    kind: 'BEAR', start: `${2030 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}`,
    durationMonths: 1, percent: '30.00',
  }));
  fetchForecast(t, { settings: { ...defaults, horizonYears: 5, model: 'ADVANCED', cycles } });
  mountForecast();
  await ready();
  const bear = screen.getByRole('button', { name: 'Add bear market' });
  const bull = screen.getByRole('button', { name: 'Add bull market' });
  const count = screen.getByTestId('forecast-cycle-count');
  assert.equal(text(count), '40 bear markets · 0 bull markets');
  assert.equal(bear.disabled, true);
  assert.equal(bull.disabled, true);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Bear market 40' }));
  assert.equal(bear.disabled, false);
  assert.equal(bull.disabled, false);
  fireEvent.click(bull);
  assert.equal(text(count), '39 bear markets · 1 bull market');
  assert.equal(bull.disabled, true);
});
