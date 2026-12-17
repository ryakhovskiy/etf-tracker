import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'HTMLElement', 'SVGElement', 'Node', 'MutationObserver', 'HTMLDialogElement', 'sessionStorage']) globalThis[key] = dom.window[key];
globalThis.self = dom.window;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
HTMLDialogElement.prototype.showModal = function () { this.open = true; };
HTMLDialogElement.prototype.close = function () { this.open = false; };
const { render, screen, fireEvent, waitFor, cleanup, within, act } = await import('@testing-library/react');
const { Dashboard, hiddenLineCount } = await import('../components/dashboard.tsx');
const { PortfolioUpdatesProvider } = await import('../components/portfolio-updates.tsx');
afterEach(() => { cleanup(); sessionStorage.clear(); window.localStorage.clear(); });

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const failure = message => json({ error: { code: 'INTERNAL_ERROR', message } }, 500);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

// Legend order is deliberately not alphabetical.
const SERIES = [
  { instrumentId: 1, ticker: 'VWCE', name: 'World ETF' },
  { instrumentId: 2, ticker: 'AAPL', name: 'Apple' },
  { instrumentId: 3, ticker: 'SAP', name: 'SAP SE' },
  { instrumentId: 4, ticker: 'TSLA', name: 'Tesla' },
];
const performanceFor = ids => {
  const series = SERIES.filter(item => ids === null || ids.includes(item.instrumentId)).map(item => ({ ...item, values: ['100.00', '110.00'] }));
  const sum = series.length * 100;
  return { dates: ['2026-10-01', '2026-11-01'], series, totals: [`${sum}.00`, `${series.length * 110}.00`], investedTotals: [`${sum}.00`, `${sum}.00`], invested: `${sum}.00`, atPurchase: { value: `${series.length * 110}.00`, performance: `${series.length * 10}.00`, performancePct: '10.00' }, current: null };
};
const idsOf = url => { const raw = new URL(url, 'http://localhost').searchParams.get('instrumentIds'); return raw === null ? null : raw === '' ? [] : raw.split(',').map(Number); };

/** A small in-memory portfolio: 11 transactions of one line per position, newest first, paginated by lines like the backend. */
function portfolio() {
  const transactions = new Map();
  for (let tx = 1; tx <= 11; tx++) transactions.set(tx, SERIES.map(item => ({ id: tx * 10 + item.instrumentId, transactionId: tx, date: `2026-10-${String(tx).padStart(2, '0')}`, instrumentId: item.instrumentId, ticker: item.ticker, name: item.name, quantity: '1.000000', price: '10.0000', amount: '10.00', source: 'MANUAL', performance: null })));
  return {
    transactions,
    page(url) {
      const params = new URL(url, 'http://localhost').searchParams;
      const ids = idsOf(url), size = Number(params.get('pageSize')), page = Number(params.get('page'));
      const order = [...transactions.keys()].sort((a, b) => b - a);
      const matching = order.map(tx => transactions.get(tx).filter(line => ids === null || ids.includes(line.instrumentId)));
      const lines = matching.flat();
      const shown = lines.slice((page - 1) * size, page * size);
      const groups = {};
      for (const line of shown) groups[line.transactionId] = { pricedLines: 0, totalLines: matching[order.indexOf(line.transactionId)].length, allLines: transactions.get(line.transactionId).length };
      return { lines: shown, total: lines.length, page, groups };
    },
  };
}

/** Routes the Dashboard's requests. `override(url, init)` may return a response (or promise) to replace the default. */
function mountDashboard(t, { override = () => undefined, data = portfolio() } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    const overridden = override(url, init);
    if (overridden !== undefined) return overridden;
    if (init.method === 'DELETE') { data.transactions.delete(Number(url.split('/').pop())); return new Response(null, { status: 204 }); }
    if (url.includes('/performance')) return json(performanceFor(idsOf(url)));
    if (url.includes('/transactions?')) return json(data.page(url));
    if (url.includes('/estimate')) return json({ requestsNeeded: 0, fresh: [], noSymbol: [], budget: { userRemaining: 10, globalRemaining: 25, nextSlotAt: '2026-11-06T13:32:00Z' } });
    if (url.endsWith('/portfolios/1')) return json({ itemCount: SERIES.length });
    throw Error(`Unexpected request ${url}`);
  });
  const tableCalls = () => calls.filter(call => call.url.includes('/transactions?')).map(call => call.url.split('/transactions?')[1]);
  return { calls, tableCalls, data, view: render(React.createElement(PortfolioUpdatesProvider, { activeTab: 'dashboard' }, React.createElement(Dashboard, { id: '1' }))) };
}

const legend = () => screen.getByRole('group', { name: 'Chart positions' });
const legendButton = name => within(legend()).getByRole('button', { name, exact: true });
const toggle = name => fireEvent.click(legendButton(name));
const tickers = () => screen.queryByTestId('transaction-filter-tickers');
const label = () => screen.getByTestId('transaction-pagination-label').textContent;
const shownTickers = () => [...new Set(screen.queryAllByTestId('transaction-line').map(line => line.querySelector('[data-field="Ticker"] dd').textContent))];
const groupIds = () => screen.queryAllByTestId('transaction-group').map(group => group.getAttribute('aria-label'));
const ready = async () => { await screen.findByRole('heading', { name: 'Transactions' }); await waitFor(() => assert.ok(screen.queryAllByTestId('transaction-group').length > 0)); };
const useTenRows = async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '10' } }); await waitFor(() => assert.equal(label(), 'Page 1 of 5')); };

test('the table requests only the selected positions, resets to page 1 and names them in legend order', async t => {
  const { tableCalls } = mountDashboard(t);
  await ready();
  assert.ok(tickers() === null, 'no text while every position is shown');
  assert.ok(!tableCalls().some(query => query.includes('instrumentIds')), 'unfiltered requests carry no parameter');
  await useTenRows();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => assert.equal(label(), 'Page 2 of 5'));

  toggle('World ETF');
  await waitFor(() => assert.equal(label(), 'Page 1 of 4'));
  assert.equal(tableCalls().at(-1), 'pageSize=10&page=1&instrumentIds=2,3,4');
  assert.equal(tickers().textContent, 'Showing: AAPL, SAP, TSLA');
  assert.deepEqual(shownTickers().sort(), ['AAPL', 'SAP', 'TSLA']);

  toggle('SAP SE');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: AAPL, TSLA'));
  await waitFor(() => assert.equal(label(), 'Page 1 of 3'));
  assert.deepEqual(shownTickers().sort(), ['AAPL', 'TSLA']);
  toggle('World ETF');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: VWCE, AAPL, TSLA'));
  assert.equal(tickers().getAttribute('data-testid'), 'transaction-filter-tickers');
});

test('the text lists the selected positions in legend order between the page size and the field chooser', async t => {
  mountDashboard(t);
  await ready();
  await useTenRows();
  toggle('Tesla');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: VWCE, AAPL, SAP'));
  const toolbar = tickers().parentElement;
  assert.ok(toolbar.classList.contains('table-toolbar'));
  const order = [...toolbar.children].map(child => child.classList.contains('page-size') ? 'size' : child.getAttribute('data-testid') === 'transaction-filter-tickers' ? 'text' : child.classList.contains('table-columns') ? 'fields' : '?');
  assert.deepEqual(order, ['size', 'text', 'fields']);
});

test('Show all restores the full table and removes the text', async t => {
  const { tableCalls } = mountDashboard(t);
  await ready();
  toggle('Apple');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: VWCE, SAP, TSLA'));
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  await waitFor(() => assert.ok(tickers() === null));
  await waitFor(() => assert.equal(shownTickers().length, 4));
  assert.ok(!tableCalls().at(-1).includes('instrumentIds'));
});

test('returning to an earlier selection never brings back its old page, and each change makes one table request', async t => {
  const { tableCalls } = mountDashboard(t);
  await ready();
  await useTenRows();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => assert.equal(label(), 'Page 2 of 5'));
  const before = tableCalls().length;

  toggle('World ETF');
  await waitFor(() => assert.equal(label(), 'Page 1 of 4'));
  assert.equal(tableCalls().length - before, 1, 'one request for the filter change');
  assert.equal(tableCalls().at(-1), 'pageSize=10&page=1&instrumentIds=2,3,4');

  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  await waitFor(() => assert.equal(label(), 'Page 1 of 5'));
  assert.equal(tableCalls().length - before, 2, 'one request for Show all');
  assert.equal(tableCalls().at(-1), 'pageSize=10&page=1');
});

test('with nothing selected the table shows the empty state, "No positions selected" and page 1 of 1, without a request', async t => {
  const { tableCalls } = mountDashboard(t);
  await ready();
  await useTenRows();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => assert.equal(label(), 'Page 2 of 5'));
  for (const name of ['World ETF', 'Apple', 'SAP SE']) toggle(name);
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: TSLA'));
  const before = tableCalls().length;
  toggle('Tesla');
  await waitFor(() => assert.equal(tickers().textContent, 'No positions selected'));
  assert.equal(screen.getByTestId('transaction-empty-selection').textContent, 'No positions selected. Use the legend to show a position.');
  assert.equal(screen.queryAllByTestId('transaction-group').length, 0);
  assert.equal(label(), 'Page 1 of 1');
  assert.equal(screen.getByRole('button', { name: 'Previous' }).disabled, true);
  assert.equal(screen.getByRole('button', { name: 'Next' }).disabled, true);
  await act(async () => {});
  assert.equal(tableCalls().length, before, 'an empty selection needs no table request');

  toggle('Apple');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: AAPL'));
  await waitFor(() => assert.deepEqual(shownTickers(), ['AAPL']));
  assert.ok(screen.queryByTestId('transaction-empty-selection') === null);
  assert.equal(label(), 'Page 1 of 2');
});

test('a failed selection falls back to the applied one, the table follows, and the late candidate response is ignored', async t => {
  const lateCandidate = deferred();
  let failCandidate = false;
  const data = portfolio();
  const { tableCalls } = mountDashboard(t, {
    data,
    override: url => {
      if (failCandidate && url.includes('/performance?instrumentIds=3,4')) return failure('Try again.');
      if (failCandidate && url.includes('/transactions?') && idsOf(url)?.join() === '3,4') return lateCandidate.promise.then(() => json(data.page(url)));
    },
  });
  await ready();
  toggle('World ETF');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: AAPL, SAP, TSLA'));
  await waitFor(() => assert.deepEqual(shownTickers().sort(), ['AAPL', 'SAP', 'TSLA']));
  await waitFor(() => assert.ok(screen.queryByText('Updating chart and totals…') === null));

  failCandidate = true;
  toggle('Apple');
  await waitFor(() => assert.ok(tableCalls().some(query => query.endsWith('instrumentIds=3,4'))));
  const alert = await screen.findByRole('alert');
  assert.match(alert.textContent, /Could not update the chart selection\. Try again\./);
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: AAPL, SAP, TSLA'));
  assert.equal(legendButton('Apple').getAttribute('aria-pressed'), 'true');
  await waitFor(() => assert.equal(tableCalls().at(-1), 'pageSize=50&page=1&instrumentIds=2,3,4'));

  await act(async () => { lateCandidate.resolve(); });
  assert.equal(tickers().textContent, 'Showing: AAPL, SAP, TSLA');
  assert.deepEqual(shownTickers().sort(), ['AAPL', 'SAP', 'TSLA'], 'the abandoned selection does not replace the table');
});

test('an older table response never replaces a newer one', async t => {
  const first = deferred(), second = deferred();
  const data = portfolio();
  mountDashboard(t, {
    data,
    override: url => {
      if (url.includes('/transactions?') && idsOf(url)?.join() === '2,3,4') return first.promise.then(() => json(data.page(url)));
      if (url.includes('/transactions?') && idsOf(url)?.join() === '3,4') return second.promise.then(() => json(data.page(url)));
    },
  });
  await ready();
  toggle('World ETF');
  toggle('Apple');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: SAP, TSLA'));
  await act(async () => { second.resolve(); });
  await waitFor(() => assert.deepEqual(shownTickers().sort(), ['SAP', 'TSLA']));
  await act(async () => { first.resolve(); });
  assert.deepEqual(shownTickers().sort(), ['SAP', 'TSLA']);
});

test('deleting while filtered names the hidden lines, using the whole-transaction count and not the rows on the page', async t => {
  mountDashboard(t);
  await ready();
  await useTenRows();
  const dialog = () => screen.getByRole('dialog', { name: 'Delete transaction' });
  const warning = () => within(dialog()).queryByTestId('transaction-delete-hidden-warning');
  const open = id => fireEvent.click(screen.getByRole('button', { name: `Delete transaction ${id}` }));
  const cancel = () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));

  // Unfiltered: the page ends inside transaction 8, whose other lines are on the next page. Nothing is hidden.
  assert.deepEqual(groupIds().slice(-1), ['Transaction 9']);
  assert.equal(screen.getAllByTestId('transaction-group').at(-1).querySelectorAll('[data-testid="transaction-line"]').length, 2);
  open(9);
  assert.match(dialog().textContent, /Delete the entire transaction from/);
  assert.ok(warning() === null, 'no warning when nothing is hidden, even when the transaction spans pages');
  cancel();

  // Filtered to three of four positions: a split transaction shows one of its three matching lines; exactly one line is hidden.
  toggle('Tesla');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: VWCE, AAPL, SAP'));
  await waitFor(() => assert.equal(label(), 'Page 1 of 4'));
  const last = groupIds().at(-1).replace('Transaction ', '');
  assert.equal(screen.getAllByTestId('transaction-group').at(-1).querySelectorAll('[data-testid="transaction-line"]').length, 1, 'the page ends inside a transaction');
  open(last);
  assert.equal(warning().textContent, 'This also deletes 1 line for positions not shown.');
  cancel();

  // Filtered to one position: three lines are hidden, plural.
  toggle('Apple'); toggle('SAP SE');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: VWCE'));
  await waitFor(() => assert.deepEqual(shownTickers(), ['VWCE']));
  await waitFor(() => assert.equal(label(), 'Page 1 of 2'));
  open(11);
  assert.equal(warning().textContent, 'This also deletes 3 lines for positions not shown.');
  assert.match(dialog().textContent, /All its lines will be removed\./);
});

test('deleting the last transaction of a filtered page steps back one page and reloads with the same selection', async t => {
  const { calls, tableCalls, data } = mountDashboard(t);
  await ready();
  await useTenRows();
  toggle('Apple'); toggle('SAP SE'); toggle('Tesla');
  await waitFor(() => assert.equal(tickers().textContent, 'Showing: VWCE'));
  await waitFor(() => assert.equal(label(), 'Page 1 of 2'));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => assert.equal(label(), 'Page 2 of 2'));
  assert.deepEqual(groupIds(), ['Transaction 1']);

  fireEvent.click(screen.getByRole('button', { name: 'Delete transaction 1' }));
  const dialog = screen.getByRole('dialog', { name: 'Delete transaction' });
  assert.equal(within(dialog).getByTestId('transaction-delete-hidden-warning').textContent, 'This also deletes 3 lines for positions not shown.');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete transaction' }));
  const baseBefore = calls.filter(call => call.url.endsWith('/performance')).length, tableBefore = tableCalls().length;
  await waitFor(() => assert.ok(calls.some(call => call.method === 'DELETE' && call.url.endsWith('/transactions/1'))));
  await waitFor(() => assert.equal(label(), 'Page 1 of 1'));
  assert.equal(tableCalls().at(-1), 'pageSize=10&page=1&instrumentIds=1');
  await act(async () => {});
  assert.equal(tableCalls().length - tableBefore, 1, 'one table reload after the delete');
  assert.equal(calls.filter(call => call.url.endsWith('/performance')).length - baseBefore, 1, 'one figures reload after the delete');
  assert.ok(!data.transactions.has(1));
  assert.equal(tickers().textContent, 'Showing: VWCE');
});

test('a failing performance request keeps its error when the table request succeeds afterwards', async t => {
  const performance = deferred(), table = deferred();
  const data = portfolio();
  mountDashboard(t, {
    data,
    override: url => {
      if (url.endsWith('/performance')) return performance.promise;
      if (url.includes('/transactions?')) return table.promise;
    },
  });
  await act(async () => { performance.resolve(failure('Performance is down.')); });
  assert.match((await screen.findByRole('alert')).textContent, /Performance is down\./);
  await act(async () => { table.resolve(json(data.page('/transactions?pageSize=50&page=1'))); });
  assert.match(screen.getByRole('alert').textContent, /Performance is down\./);
  assert.ok(screen.getByText('Loading dashboard…'));
});

test('a failing table request keeps its error when the performance request succeeds afterwards', async t => {
  const performance = deferred(), table = deferred();
  mountDashboard(t, {
    override: url => {
      if (url.endsWith('/performance')) return performance.promise;
      if (url.includes('/transactions?')) return table.promise;
    },
  });
  await act(async () => { table.resolve(failure('Transactions are down.')); });
  assert.match((await screen.findByRole('alert')).textContent, /Transactions are down\./);
  await act(async () => { performance.resolve(json(performanceFor(null))); });
  assert.match(screen.getByRole('alert').textContent, /Transactions are down\./);
  assert.ok(screen.getByText('Loading dashboard…'));
});

test('hiddenLineCount compares whole-transaction and matching line counts only', () => {
  assert.equal(hiddenLineCount({ allLines: 5, totalLines: 2 }), 3);
  assert.equal(hiddenLineCount({ allLines: 5, totalLines: 5 }), 0);
  assert.equal(hiddenLineCount({ allLines: 1, totalLines: 1 }), 0);
  assert.equal(hiddenLineCount(undefined), 0);
  assert.equal(hiddenLineCount({ totalLines: 2 }), 0, 'a response without allLines never warns');
});

test('the column chooser stays right-aligned in the toolbar so its right-anchored panel never opens off-screen on phones', () => {
  // jsdom has no layout; the measured check (panel inside 360/375 px) lives in the e2e suite. This guards the rule that fixes it.
  const css = readFileSync(new URL('../app/styles/components/primitives.css', import.meta.url), 'utf8');
  assert.match(css, /\.column-options\s*\{[^}]*position:\s*absolute;[^}]*right:\s*0/s, 'the panel is anchored to the right edge of the chooser');
  assert.match(css, /\.table-toolbar\s*>\s*\.table-columns\s*\{[^}]*margin-left:\s*auto/s, 'the chooser must keep to the right when it wraps onto its own line');
});
