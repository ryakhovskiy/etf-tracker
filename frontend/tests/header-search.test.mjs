import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import { favoritesAPI } from './fixtures/favorites.mjs';
import { searchConfig, searchLocal, searchOnline, savedOnline, searchPortfolio, duplicateSearchResults } from './fixtures/header-search.mjs';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'SVGElement', 'Node', 'MutationObserver', 'KeyboardEvent', 'MouseEvent', 'sessionStorage']) globalThis[key] = dom.window[key];
globalThis.self = dom.window;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
HTMLElement.prototype.scrollIntoView = function () {};
const { render, screen, fireEvent, cleanup, within, act } = await import('@testing-library/react');
const { InstrumentPicker } = await import('../components/instrument-picker.tsx');
const { AppHeader } = await import('../components/app-header.tsx');
const { Favorites } = await import('../components/favorites.tsx');
const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { resetSearchConfig, useInstrumentSearch } = await import('../lib/instrument-search.ts');
afterEach(() => { cleanup(); window.localStorage.clear(); });

const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const flush = () => act(async () => {});
const tick = (t, milliseconds) => act(async () => { t.mock.timers.tick(milliseconds); });
const input = () => screen.getByRole('combobox');
const type = value => fireEvent.change(input(), { target: { value } });
const picker = () => React.createElement(InstrumentPicker, { initial: searchPortfolio });
const mountPicker = async () => { await act(async () => { render(picker()); }); };
function SharedSearchHarness() {
  const search = useInstrumentSearch();
  return React.createElement(React.Fragment, null,
    React.createElement('input', { 'aria-label': 'Shared search', value: search.query, onChange: e => search.setQuery(e.target.value) }),
    React.createElement('button', { onClick: () => void search.searchOnline('av') }, 'Explicit AV'),
    React.createElement('output', null, JSON.stringify(search.flat.map(result => result.row.name))));
}
function fixture(t, { local = [searchLocal], results = [searchOnline], provider = 'YAHOO', delay = 1000, intercept } = {}) {
  resetSearchConfig();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const favorites = favoritesAPI([]);
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const parsed = new URL(url, 'http://localhost/');
    const call = { path: parsed.pathname, query: parsed.searchParams, method: init.method ?? 'GET', signal: init.signal, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const overridden = intercept?.(call);
    if (overridden !== undefined) return overridden;
    if (call.path === '/api/config/search') return json({ ...searchConfig, onlineDelayMs: delay });
    if (call.path === '/api/instruments/search') return json(local);
    if (call.path === '/api/instruments/search/online') return json({ provider, results });
    if (call.path === '/api/instruments' && call.method === 'POST') return json(savedOnline);
    const favorite = favorites.handle(call.path, call.method, call.body);
    if (favorite) return json(favorite.body, favorite.status);
    throw new Error(`Unexpected request: ${call.method} ${call.path}`);
  });
  return {
    calls, favorites,
    localCalls: () => calls.filter(c => c.path === '/api/instruments/search'),
    onlineCalls: () => calls.filter(c => c.path === '/api/instruments/search/online'),
    mutations: () => calls.filter(c => ['PUT', 'POST', 'DELETE'].includes(c.method)),
  };
}
async function mountHeader({ favorites = false, includePicker = false } = {}) {
  const navigations = [];
  await act(async () => {
    render(React.createElement(AppRouterContext.Provider, { value: { push: path => navigations.push(path), prefetch() {} } },
      React.createElement(React.Fragment, null,
        React.createElement(AppHeader, { user: { name: 'QA Investor', email: 'qa@example.invalid' } }),
        favorites && React.createElement(Favorites, { updating: false }),
        includePicker && picker())));
  });
  return navigations;
}

test('shared search gates at three trimmed characters and debounces the local request for 300 ms', async t => {
  const api = fixture(t);
  await mountPicker();
  type('  st  ');
  await tick(t, 2000);
  assert.equal(api.localCalls().length, 0);
  assert.equal(api.onlineCalls().length, 0);
  assert.equal(screen.getByRole('button', { name: 'Search', exact: true }).disabled, true);
  type('  sto  ');
  await tick(t, 299);
  assert.equal(api.localCalls().length, 0);
  await tick(t, 1);
  assert.equal(api.localCalls().length, 1);
  assert.equal(api.localCalls()[0].query.get('q'), 'sto');
  assert.equal(api.localCalls()[0].query.get('portfolioId'), '1');
  assert.equal(screen.getAllByRole('option').length, 1);
  assert.equal(api.onlineCalls().length, 0);
});

test('shared search reads runtime delay and appends automatic online results without duplicate IDs, FIGIs or ISINs', async t => {
  const api = fixture(t, { delay: 1700, results: duplicateSearchResults });
  await mountPicker();
  type('sto');
  await tick(t, 300);
  assert.equal(screen.getAllByRole('option').length, 1);
  await tick(t, 1399);
  assert.equal(api.onlineCalls().length, 0);
  await tick(t, 1);
  assert.equal(api.onlineCalls().length, 1);
  assert.equal(api.onlineCalls()[0].query.get('portfolioId'), '1');
  assert.deepEqual(screen.getAllByRole('option').map(row => row.textContent.includes(searchLocal.name)), [true, false]);
  assert.equal(screen.getAllByRole('option').length, 2);
  assert.equal(api.onlineCalls().some(c => c.query.get('provider') === 'av'), false);
});

test('typing restarts the pending online timer and deleting below three cancels both searches', async t => {
  const api = fixture(t);
  await mountPicker();
  type('sto');
  await tick(t, 700);
  type('stoc');
  await tick(t, 999);
  assert.equal(api.onlineCalls().length, 0);
  await tick(t, 1);
  assert.deepEqual(api.onlineCalls().map(c => c.query.get('q')), ['stoc']);
  type('sto');
  await tick(t, 200);
  type('st');
  await tick(t, 2000);
  assert.equal(api.onlineCalls().length, 1);
  assert.equal(api.localCalls().some(c => c.query.get('q') === 'sto' && !c.signal.aborted), false);
  assert.ok(screen.queryByRole('listbox') === null);
});

test('late local and online responses cannot overwrite a newer query even if fetch ignores abort', async t => {
  const pendingLocal = Promise.withResolvers();
  const pendingOnline = Promise.withResolvers();
  const api = fixture(t, { intercept: c => c.query.get('q') !== 'old' ? undefined
    : c.path === '/api/instruments/search' ? pendingLocal.promise
      : c.path === '/api/instruments/search/online' ? pendingOnline.promise : undefined });
  await mountPicker();
  type('old');
  await tick(t, 1000);
  type('new');
  assert.equal(api.localCalls()[0].signal.aborted, true);
  assert.equal(api.onlineCalls()[0].signal.aborted, true);
  await tick(t, 1000);
  await act(async () => {
    pendingLocal.resolve(json([{ ...searchLocal, id: 99, name: 'STALE LOCAL' }]));
    pendingOnline.resolve(json({ provider: 'YAHOO', results: [{ ...searchOnline, name: 'STALE ONLINE', isin: 'DE0000000099', figi: 'STALE' }] }));
  });
  assert.doesNotMatch(document.body.textContent, /STALE/);
  assert.equal(screen.getAllByRole('option').length, 2);
});

test('Enter and Search immediately run free online search once and cancel the pending automatic call', async t => {
  const api = fixture(t);
  await mountPicker();
  type('sto');
  fireEvent.keyDown(input(), { key: 'Enter' });
  await flush();
  assert.equal(api.onlineCalls().length, 1);
  await tick(t, 2000);
  assert.equal(api.onlineCalls().length, 1);
  type('next');
  fireEvent.click(screen.getByRole('button', { name: 'Search', exact: true }));
  await flush();
  assert.equal(api.onlineCalls().length, 2);
  await tick(t, 2000);
  assert.equal(api.onlineCalls().length, 2);
});

test('an automatic fallback only offers the cost-labelled AV action; AV requires an explicit click', async t => {
  const api = fixture(t, { local: [], results: [], provider: 'OPENFIGI' });
  await mountPicker();
  type('sto');
  await tick(t, 1000);
  const av = screen.getByRole('button', { name: 'Try Alpha Vantage (1 request)' });
  await tick(t, 10000);
  assert.equal(api.onlineCalls().length, 1);
  assert.equal(api.onlineCalls().some(c => c.query.has('provider')), false);
  fireEvent.click(av);
  await flush();
  await tick(t, 2000);
  assert.deepEqual(api.onlineCalls().map(c => c.query.get('provider')), [null, 'av']);
});

test('explicit AV on the shared search cancels a still-pending automatic free request', async t => {
  const api = fixture(t);
  await act(async () => { render(React.createElement(SharedSearchHarness)); });
  fireEvent.change(screen.getByLabelText('Shared search'), { target: { value: 'sto' } });
  await tick(t, 500);
  fireEvent.click(screen.getByRole('button', { name: 'Explicit AV' }));
  await flush();
  await tick(t, 2000);
  assert.deepEqual(api.onlineCalls().map(c => c.query.get('provider')), ['av']);
});

test('zero runtime delay permits online-first arrival and later local results still remove the stored-ID duplicate', async t => {
  const api = fixture(t, { delay: 0, results: duplicateSearchResults });
  await mountPicker();
  type('sto');
  await tick(t, 0);
  assert.equal(api.onlineCalls().length, 1);
  assert.equal(api.localCalls().length, 0);
  await tick(t, 300);
  assert.equal(api.localCalls().length, 1);
  assert.equal(screen.getAllByRole('option').length, 2);
});

test('a failed runtime config read falls back to the three-character gate and one-second delay', async t => {
  const api = fixture(t, { intercept: c => c.path === '/api/config/search' ? json({ error: { code: 'INTERNAL', message: 'Unavailable.' } }, 500) : undefined });
  await mountPicker();
  type('sto');
  await tick(t, 999);
  assert.equal(api.onlineCalls().length, 0);
  await tick(t, 1);
  assert.equal(api.onlineCalls().length, 1);
  assert.equal(screen.getAllByRole('option').length, 2);
});

test('Manage items retains selection, membership protection and add-to-portfolio with a three-character search', async t => {
  const api = fixture(t, { local: [{ ...searchLocal, id: 1, inPortfolio: true }, { ...searchLocal, id: 4, name: 'Selectable stock' }], intercept: c => {
    if (c.path === '/api/portfolios/1/items') return json({ added: [4], skipped: [] });
    if (c.path === '/api/portfolios/1') return json({ ...searchPortfolio, instrumentIds: [1, 2, 4], itemCount: 3 });
  } });
  await mountPicker();
  type('sto');
  await tick(t, 300);
  const rows = screen.getAllByRole('option');
  fireEvent.click(rows[0]);
  assert.equal(screen.queryAllByTestId('selected-instrument').length, 0);
  fireEvent.click(rows[1]);
  await flush();
  assert.equal(screen.getAllByTestId('selected-instrument').length, 1);
  fireEvent.click(screen.getByRole('button', { name: 'Add to portfolio' }));
  await flush();
  assert.deepEqual(api.mutations().map(c => ({ path: c.path, body: c.body })), [{ path: '/api/portfolios/1/items', body: { instrumentIds: [4] } }]);
  assert.equal(screen.queryAllByTestId('selected-instrument').length, 0);
  assert.match(document.body.textContent, /1 added/);
});

test('header combobox arrows expose an active option, Escape closes and returns focus, Enter navigates', async t => {
  const api = fixture(t);
  const navigations = await mountHeader();
  type('sto');
  await tick(t, 300);
  const field = input();
  assert.equal(field.getAttribute('aria-expanded'), 'true');
  assert.equal(api.localCalls()[0].query.has('portfolioId'), false);
  assert.equal(field.getAttribute('aria-haspopup'), 'grid');
  const list = screen.getByRole('grid', { name: 'Search results' });
  assert.equal(field.getAttribute('aria-controls'), list.id);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  const active = document.getElementById(field.getAttribute('aria-activedescendant'));
  assert.ok(active?.closest('[role="row"]'));
  assert.match(active.textContent, /FLAT/);
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.equal(field.getAttribute('aria-expanded'), 'false');
  assert.ok(document.activeElement === field);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'Enter' });
  await flush();
  assert.deepEqual(navigations, ['/instruments/4']);
  assert.equal(api.mutations().length, 0);
});

test('header local star is optimistic, never navigates, and updates the mounted start-page favorites', async t => {
  const api = fixture(t);
  const navigations = await mountHeader({ favorites: true });
  assert.equal(screen.queryAllByTestId('favorite-tile').length, 0);
  type('sto');
  await tick(t, 300);
  const star = screen.getByRole('button', { name: `Add ${searchLocal.name} to favorites`, exact: true });
  fireEvent.click(star);
  assert.equal(star.getAttribute('aria-pressed'), 'true');
  await flush();
  assert.deepEqual(navigations, []);
  assert.deepEqual(api.favorites.ids, [4]);
  assert.equal(screen.getAllByTestId('favorite-tile').length, 1);
  assert.match(screen.getByTestId('favorite-tile').textContent, /Unchanged EUR stock/);
  fireEvent.click(screen.getByTestId('header-search-row'));
  await flush();
  assert.deepEqual(navigations, ['/instruments/4']);
});

test('header online star creates the instrument before PUT, reverts a rejected save and never navigates', async t => {
  const creation = Promise.withResolvers();
  const mutation = Promise.withResolvers();
  const api = fixture(t, { local: [], intercept: c => c.path === '/api/instruments' ? creation.promise : c.path === '/api/favorites/3' ? mutation.promise : undefined });
  const navigations = await mountHeader();
  type('sto');
  await tick(t, 1000);
  const star = screen.getByRole('button', { name: `Add ${searchOnline.name} to favorites`, exact: true });
  fireEvent.click(star);
  assert.equal(star.getAttribute('aria-pressed'), 'true');
  await flush();
  assert.deepEqual(api.mutations().map(c => c.path), ['/api/instruments']);
  await act(async () => creation.resolve(json(savedOnline)));
  assert.deepEqual(api.mutations().map(c => `${c.method} ${c.path}`), ['POST /api/instruments', 'PUT /api/favorites/3']);
  await act(async () => mutation.resolve(json({ error: { code: 'INTERNAL', message: 'Save rejected.' } }, 500)));
  assert.match(screen.getByRole('alert').textContent, /Save rejected/);
  assert.equal(screen.getByRole('button', { name: `Add ${searchOnline.name} to favorites`, exact: true }).getAttribute('aria-pressed'), 'false');
  assert.deepEqual(navigations, []);
});

test('header online row creates before navigation and a failed creation cannot navigate or star', async t => {
  let reject = false;
  const creation = Promise.withResolvers();
  const api = fixture(t, { local: [], intercept: c => c.path === '/api/instruments' ? reject
    ? json({ error: { code: 'INTERNAL', message: 'Creation rejected.' } }, 500) : creation.promise : undefined });
  const navigations = await mountHeader();
  type('sto');
  await tick(t, 1000);
  fireEvent.click(screen.getByTestId('header-search-row'));
  await flush();
  assert.deepEqual(navigations, []);
  assert.equal(api.mutations()[0].body.yahooSymbol, 'EMPTY');
  await act(async () => creation.resolve(json(savedOnline)));
  assert.deepEqual(navigations, ['/instruments/3']);
  reject = true;
  type('other');
  await tick(t, 1000);
  fireEvent.click(screen.getByTestId('header-search-row'));
  await flush();
  assert.match(screen.getByRole('alert').textContent, /Creation rejected/);
  assert.deepEqual(navigations, ['/instruments/3']);
  assert.equal(api.mutations().some(c => c.path.startsWith('/api/favorites/')), false);
});

test('header and Manage items searches coexist with unique popup and result IDs', async t => {
  fixture(t);
  await mountHeader({ includePicker: true });
  const fields = screen.getAllByRole('combobox');
  assert.equal(fields.length, 2);
  for (const field of fields) fireEvent.change(field, { target: { value: 'sto' } });
  await tick(t, 1000);
  const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
  assert.equal(ids.length, new Set(ids).size, 'Every rendered DOM ID must be unique');
  assert.equal(screen.getAllByRole('listbox').length, 1);
  assert.equal(screen.getAllByRole('grid').length, 1);
  for (const field of fields) {
    const list = document.getElementById(field.getAttribute('aria-controls'));
    const role = field.getAttribute('aria-haspopup') === 'grid' ? 'grid' : 'listbox';
    assert.equal(list?.getAttribute('role'), role);
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    const active = document.getElementById(field.getAttribute('aria-activedescendant'));
    assert.ok(list.contains(active));
    assert.equal(within(list).getAllByRole(role === 'grid' ? 'row' : 'option').length, 2);
  }
});

test('Escape from a focused header star closes the grid and returns focus to the input', async t => {
  fixture(t);
  await mountHeader();
  type('sto');
  await tick(t, 300);
  const field = input();
  const star = screen.getByRole('button', { name: `Add ${searchLocal.name} to favorites`, exact: true });
  star.focus();
  fireEvent.keyDown(star, { key: 'Escape' });
  assert.ok(screen.queryByRole('grid') === null);
  assert.equal(field.getAttribute('aria-expanded'), 'false');
  assert.ok(document.activeElement === field);
});

test('typing from a focused header star returns to the input and invalidates the old query', async t => {
  const api = fixture(t);
  await mountHeader();
  type('sto');
  await tick(t, 300);
  const field = input();
  const star = screen.getByRole('button', { name: `Add ${searchLocal.name} to favorites`, exact: true });
  star.focus();
  fireEvent.keyDown(star, { key: 'c' });
  assert.ok(document.activeElement === field);
  assert.equal(field.value, 'stoc');
  await tick(t, 1000);
  assert.deepEqual(api.onlineCalls().map(c => c.query.get('q')), ['stoc']);
});
