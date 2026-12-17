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
const { act, cleanup, fireEvent, render, screen, within } = await import('@testing-library/react');
const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
const { RouterContext } = await import('next/dist/shared/lib/router-context.shared-runtime.js');
const { Forecast } = await import('../components/forecast.tsx');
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
const tile = year => screen.getByRole('heading', { name: String(year), exact: true }).closest('li');
const tileValues = year => [...tile(year).querySelectorAll('dd')].map(text);

function fetchForecast(t, { data = basis, settings = defaults, put } = {}) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/api/portfolios/8/forecast')) return json(data);
    if (url.endsWith('/api/portfolios/8/forecast-settings')) {
      if (init.method === 'PUT') {
        assert.ok(put, 'unexpected forecast settings write');
        return put(JSON.parse(init.body));
      }
      return json(settings);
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
  const list = within(screen.getByRole('list', { name: 'Projection by year' }));
  assert.deepEqual(list.getAllByRole('heading').map(text), ['2051', '2056', '2061', '2065', '2070']);
  assert.equal(screen.queryByText(/Dividend figures may be incomplete/) === null, true);
});

test('the chart starts at Max regardless of dashboard storage and legend toggles leave table and tiles intact', async t => {
  window.localStorage.setItem(chartPeriodStorageKey, '3');
  fetchForecast(t, { data: { ...basis, items: [item, { ...unheld, units: '1' }] } });
  mountForecast();
  await ready();
  const chart = within(screen.getByTestId('forecast-chart'));
  const period = chart.getByRole('combobox', { name: 'Chart time period' });
  const span = () => text(chart.getByLabelText('Visible chart period'));
  assert.equal(period.value, 'max');
  assert.equal(span(), '15.12.2026 – 31.12.2070');
  const baseline = totals();
  const year = tileValues(2031);
  const alpha = chart.getByRole('button', { name: 'Alpha' });
  assert.equal(alpha.getAttribute('aria-pressed'), 'true');
  fireEvent.click(alpha);
  assert.equal(alpha.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(totals(), baseline);
  assert.deepEqual(tileValues(2031), year);
  fireEvent.click(chart.getByRole('button', { name: 'Zoom in' }));
  assert.equal(period.value, 'custom');
  const zoomed = span();
  fireEvent.click(chart.getByRole('button', { name: 'Pan left' }));
  assert.notEqual(span(), zoomed);
  fireEvent.change(period, { target: { value: '6' } });
  assert.equal(period.value, '6');
  assert.equal(window.localStorage.getItem(chartPeriodStorageKey), '3');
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
