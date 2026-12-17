import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'HTMLElement', 'SVGElement', 'Node', 'MutationObserver', 'HTMLDialogElement', 'sessionStorage']) globalThis[key] = dom.window[key];
globalThis.self = dom.window;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
const { render, screen, fireEvent, waitFor, cleanup, within, act } = await import('@testing-library/react');
const { Dashboard } = await import('../components/dashboard.tsx');
afterEach(() => { cleanup(); sessionStorage.clear(); window.localStorage.clear(); });

const series = [
  { instrumentId: 7, ticker: 'ZZZ', name: 'Zeta Holdings', values: ['120.00'] },
  { instrumentId: 2, ticker: 'AAPL', name: 'Apple Inc.', values: ['10.00'] },
  { instrumentId: 9, ticker: 'MSFT', name: 'Microsoft Corporation', values: ['10.00'] },
];
const performance = ids => ({ dates: ['2026-01-01'], series: series.filter(item => ids === null || ids.includes(item.instrumentId)),
  totals: ['140.00'], investedTotals: ['140.00'], invested: '140.00', atPurchase: { value: '140.00', performance: '0.00', performancePct: '0.00' }, current: null });
const lines = [
  ...Array.from({ length: 12 }, (_, index) => ({ id: index + 10, transactionId: index + 10, instrumentId: 7, ticker: 'ZZZ', name: 'Zeta Holdings' })),
  { id: 2, transactionId: 2, instrumentId: 2, ticker: 'AAPL', name: 'Apple Inc.' },
  { id: 1, transactionId: 1, instrumentId: 9, ticker: 'MSFT', name: 'Microsoft Corporation' },
].map(line => ({ ...line, date: '2026-01-01', quantity: '1.000000', price: '10.0000', amount: '10.00', source: 'MANUAL', performance: null }));
const json = body => new Response(JSON.stringify(body));
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const idsOf = url => url.searchParams.has('instrumentIds') ? url.searchParams.get('instrumentIds').split(',').filter(Boolean).map(Number) : null;

function mount(t, override = () => undefined) {
  const calls = [];
  const pageFor = url => {
    const ids = idsOf(url), page = Number(url.searchParams.get('page')), size = Number(url.searchParams.get('pageSize'));
    const matching = lines.filter(line => ids === null || ids.includes(line.instrumentId));
    const shown = matching.slice((page - 1) * size, page * size);
    return { page, total: matching.length, lines: shown,
      groups: Object.fromEntries(shown.map(line => [line.transactionId, { totalLines: 1, allLines: 1, pricedLines: 0 }])) };
  };
  t.mock.method(globalThis, 'fetch', async path => {
    const url = new URL(path, 'http://localhost');
    calls.push(url);
    const response = override(url, pageFor);
    if (response !== undefined) return response;
    if (url.pathname.endsWith('/performance')) return json(performance(idsOf(url)));
    if (url.pathname.endsWith('/transactions')) return json(pageFor(url));
    if (url.pathname.endsWith('/portfolios/1')) return json({ itemCount: 3 });
    if (url.pathname.endsWith('/estimate')) return json({ requestsNeeded: 0, fresh: [], noSymbol: [], budget: { userRemaining: 10, globalRemaining: 25, nextSlotAt: '' } });
    throw Error(`Unexpected request ${path}`);
  });
  render(React.createElement(Dashboard, { id: '1' }));
  return calls;
}

const caption = () => screen.getByTestId('transaction-filter-tickers').textContent;
const pageLabel = () => screen.getByTestId('transaction-pagination-label').textContent;
const toggle = name => fireEvent.click(within(screen.getByRole('group', { name: 'Chart positions' })).getByRole('button', { name, exact: true }));
const shownTickers = () => screen.queryAllByTestId('transaction-line').map(line => line.querySelector('[data-field="Ticker"] dd').textContent);
const ready = async () => {
  await screen.findByRole('heading', { name: 'Transactions' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '10' } });
  await waitFor(() => assert.equal(shownTickers().length, 10));
};

test('QA caption includes a selected position absent from the current page; paging never refetches chart data', async t => {
  const calls = mount(t);
  await ready();
  toggle('Microsoft Corporation');
  await waitFor(() => assert.equal(caption(), 'Showing: ZZZ, AAPL'));
  await waitFor(() => assert.ok(screen.queryByText('Updating chart and totals…') === null));
  assert.deepEqual([...new Set(shownTickers())], ['ZZZ'], 'Apple is selected but has no line on page 1');
  const performanceCalls = calls.filter(url => url.pathname.endsWith('/performance')).length;
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  await waitFor(() => assert.equal(pageLabel(), 'Page 2 of 2'));
  await waitFor(() => assert.deepEqual(shownTickers(), ['ZZZ', 'ZZZ', 'AAPL']));
  assert.equal(caption(), 'Showing: ZZZ, AAPL');
  assert.equal(calls.filter(url => url.pathname.endsWith('/performance')).length, performanceCalls);
});

test('QA an empty selection rejects a late table response from the previous filter', async t => {
  const late = defer();
  let delayed = false;
  mount(t, (url, pageFor) => url.pathname.endsWith('/transactions') && url.searchParams.get('instrumentIds') === '7,2'
    ? (delayed = true, late.promise.then(() => json(pageFor(url)))) : undefined);
  await ready();
  toggle('Microsoft Corporation');
  await waitFor(() => assert.ok(delayed));
  toggle('Zeta Holdings'); toggle('Apple Inc.');
  await waitFor(() => assert.equal(caption(), 'No positions selected'));
  await act(async () => { late.resolve(); });
  assert.equal(screen.getByTestId('transaction-empty-selection').textContent, 'No positions selected. Use the legend to show a position.');
  assert.equal(shownTickers().length, 0);
  assert.equal(pageLabel(), 'Page 1 of 1');
});

test('QA reverting a failed selection resets a previously paged applied filter to page 1', async t => {
  const failed = defer();
  const calls = mount(t, url => url.pathname.endsWith('/performance') && url.searchParams.get('instrumentIds') === '7'
    ? failed.promise : undefined);
  await ready();
  toggle('Microsoft Corporation');
  await waitFor(() => assert.equal(caption(), 'Showing: ZZZ, AAPL'));
  await waitFor(() => assert.ok(screen.queryByText('Updating chart and totals…') === null));
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  await waitFor(() => assert.equal(pageLabel(), 'Page 2 of 2'));
  toggle('Apple Inc.');
  await waitFor(() => assert.equal(caption(), 'Showing: ZZZ'));
  await act(async () => { failed.resolve(new Response(JSON.stringify({ error: { code: 'QA_DOWN', message: 'Please retry.' } }), { status: 503 })); });
  await waitFor(() => assert.equal(caption(), 'Showing: ZZZ, AAPL'));
  await waitFor(() => assert.equal(pageLabel(), 'Page 1 of 2'));
  await waitFor(() => assert.equal(calls.filter(url => url.pathname.endsWith('/transactions')).at(-1).searchParams.get('page'), '1'));
  assert.deepEqual(shownTickers(), Array(10).fill('ZZZ'));
  assert.match(screen.getByRole('alert').textContent, /Could not update the chart selection\. Please retry\./);
});
