import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import { portfolioSummary, summaryPortfolios } from './fixtures/portfolio-summary.mjs';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLDialogElement', 'SVGElement', 'Element', 'Node', 'MutationObserver', 'KeyboardEvent', 'MouseEvent']) globalThis[key] = dom.window[key];
globalThis.self = dom.window;
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
HTMLElement.prototype.scrollIntoView = function () {};
HTMLDialogElement.prototype.showModal = function () { this.open = true; };
HTMLDialogElement.prototype.close = function () { this.open = false; };
const { act, cleanup, configure, fireEvent, render, screen, waitFor, within } = await import('@testing-library/react');
const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { Portfolios } = await import('../components/portfolios.tsx');
afterEach(cleanup);
configure({ asyncUtilTimeout: 5000 });

const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const cards = () => screen.getAllByTestId('portfolio-card');
const order = () => cards().map(card => Number(card.getAttribute('data-portfolio-id')));
const firstLink = () => within(cards()[0]).getByRole('link');
const response = portfolios => ({ portfolios, limit: 10 });
const initial = [summaryPortfolios[2], summaryPortfolios[0]];
const mount = () => render(React.createElement(AppRouterContext.Provider, { value: { push() {} } }, React.createElement(Portfolios)));

function mockPortfolios(t, handleOrder, readPortfolios = portfolios => json(response(portfolios))) {
  let portfolios = initial;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    if (path === '/api/portfolios' && method === 'GET') return readPortfolios(portfolios);
    if (path === '/api/portfolios/order' && method === 'PUT' && handleOrder) {
      return handleOrder(next => { portfolios = next; });
    }
    if (path === '/api/portfolios/summaries') return json(portfolioSummary());
    if (path === '/api/favorites') return json({ favorites: [] });
    if (path === '/api/portfolios/3' && method === 'PATCH') {
      portfolios = portfolios.map(p => p.id === 3 ? { ...p, name: body.name } : p);
      return json(portfolios.find(p => p.id === 3));
    }
    if (path === '/api/portfolios/1' && method === 'DELETE') {
      portfolios = portfolios.filter(p => p.id !== 1);
      return json(null, 204);
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  return calls;
}

function setCardLayout(t) {
  // JSDOM supplies no layout. Give the real keyboard sensor two adjacent cards.
  const original = HTMLElement.prototype.getBoundingClientRect;
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function () {
    const index = [...document.querySelectorAll('[data-testid="portfolio-card"]')].indexOf(this);
    return index < 0 ? original.call(this) : new dom.window.DOMRect(index * 180, 0, 170, 100);
  });
}

async function keyboardMove({ drop = true } = {}) {
  await screen.findByRole('link', { name: /Steady/ });
  const link = firstLink();
  await waitFor(() => {
    const instructions = (link.getAttribute('aria-describedby') ?? '').split(/\s+/);
    assert.ok(instructions.some(id => document.getElementById(id)?.textContent.includes('To reorder')));
  });
  link.focus();
  fireEvent.keyDown(link, { key: ' ', code: 'Space' });
  await screen.findByText('Picked up portfolio Steady. Position 1 of 2.');
  fireEvent.keyDown(document, { key: 'ArrowRight', code: 'ArrowRight' });
  await screen.findByText('Moved Steady to position 2 of 2.');
  fireEvent.keyDown(document, { key: drop ? ' ' : 'Escape', code: drop ? 'Space' : 'Escape' });
}

test('portfolio cards follow API order and keyboard reorder saves ids and keeps each card’s figures', async t => {
  setCardLayout(t);
  const pending = Promise.withResolvers();
  const calls = mockPortfolios(t, () => pending.promise);
  mount();
  await screen.findByRole('link', { name: /Steady/ });
  assert.deepEqual(order(), [3, 1]);
  assert.equal(firstLink().getAttribute('href'), '/portfolios/3');
  await keyboardMove();
  assert.deepEqual(order(), [1, 3]);
  assert.deepEqual(calls.filter(call => call.method === 'PUT'), [
    { path: '/api/portfolios/order', method: 'PUT', body: { portfolioIds: [1, 3] } },
  ]);
  fireEvent.keyDown(firstLink(), { key: ' ', code: 'Space' });
  assert.equal(screen.queryAllByText('Picked up portfolio Long-term growth & income. Position 1 of 2.').length, 0);
  const saved = [{ ...summaryPortfolios[0], name: 'Updated growth' }, summaryPortfolios[2]];
  await act(async () => pending.resolve(json(response(saved))));
  await screen.findByRole('link', { name: /Updated growth/ });
  assert.deepEqual(order(), [1, 3]);
  assert.match(cards()[0].textContent, /1\.200,00/);
  assert.match(cards()[1].textContent, /100,00/);
});

test('a failed portfolio reorder reverts the cards and exposes the error', async t => {
  setCardLayout(t);
  const pending = Promise.withResolvers();
  mockPortfolios(t, () => pending.promise);
  mount();
  await keyboardMove();
  assert.deepEqual(order(), [1, 3]);
  await act(async () => pending.resolve(json({ error: { code: 'INTERNAL_ERROR', message: 'Storage unavailable.' } }, 500)));
  assert.match((await screen.findByRole('alert')).textContent, /Could not save the new order.*Storage unavailable/);
  assert.deepEqual(order(), [3, 1]);
});

test('a stale portfolio reorder reloads the server list and displays the notice', async t => {
  setCardLayout(t);
  const calls = mockPortfolios(t, setPortfolios => {
    setPortfolios([summaryPortfolios[1], ...initial]);
    return json({ error: { code: 'PORTFOLIOS_STALE', message: 'Portfolios changed.' } }, 409);
  });
  mount();
  await keyboardMove();
  assert.equal((await screen.findByTestId('portfolios-notice')).textContent, 'Your portfolios changed elsewhere. They were reloaded.');
  assert.deepEqual(order(), [2, 3, 1]);
  assert.equal(calls.filter(call => call.method === 'GET' && call.path === '/api/portfolios').length, 2);
});

test('a stale portfolio reorder still announces the reload if all cards were removed elsewhere', async t => {
  setCardLayout(t);
  mockPortfolios(t, setPortfolios => {
    setPortfolios([]);
    return json({ error: { code: 'PORTFOLIOS_STALE', message: 'Portfolios changed.' } }, 409);
  });
  mount();
  await keyboardMove();
  assert.equal((await screen.findByTestId('portfolios-notice')).textContent, 'Your portfolios changed elsewhere. They were reloaded.');
  assert.equal(screen.queryAllByTestId('portfolio-card').length, 0);
  assert.ok(screen.getByRole('button', { name: 'Create portfolio' }));
});

test('a portfolio reload started before a drag cannot overwrite the saved order', async t => {
  setCardLayout(t);
  const stale = Promise.withResolvers();
  const started = Promise.withResolvers();
  let reads = 0;
  const saved = [summaryPortfolios[0], { ...summaryPortfolios[2], name: 'Renamed' }];
  mockPortfolios(t, setPortfolios => {
    setPortfolios(saved);
    return json(response(saved));
  }, portfolios => {
    if (++reads !== 2) return json(response(portfolios));
    started.resolve(portfolios);
    return stale.promise;
  });
  mount();
  await screen.findByRole('link', { name: /Steady/ });
  fireEvent.click(screen.getByRole('button', { name: 'Rename Steady' }));
  const rename = within(screen.getByRole('dialog', { name: 'Rename portfolio' }));
  fireEvent.change(rename.getByLabelText('Name'), { target: { value: 'Renamed' } });
  fireEvent.click(rename.getByRole('button', { name: 'Save' }));
  const olderList = await started.promise;
  await keyboardMove();
  await screen.findByRole('link', { name: /Renamed/ });
  await waitFor(() => assert.equal(reads, 3));
  await act(async () => stale.resolve(json(response(olderList))));
  assert.deepEqual(order(), [1, 3]);
});

test('Escape cancels the reorder, and Rename and Delete still operate on their own cards', async t => {
  setCardLayout(t);
  const calls = mockPortfolios(t);
  mount();
  await keyboardMove({ drop: false });
  await screen.findByText('Reordering cancelled.');
  assert.deepEqual(order(), [3, 1]);
  fireEvent.click(screen.getByRole('button', { name: 'Rename Steady' }));
  const rename = within(screen.getByRole('dialog', { name: 'Rename portfolio' }));
  fireEvent.change(rename.getByLabelText('Name'), { target: { value: 'Renamed' } });
  fireEvent.click(rename.getByRole('button', { name: 'Save' }));
  await screen.findByRole('link', { name: /Renamed/ });
  assert.deepEqual(order(), [3, 1]);
  fireEvent.click(screen.getByRole('button', { name: 'Delete Long-term growth & income' }));
  const remove = within(screen.getByRole('dialog', { name: 'Delete portfolio' }));
  fireEvent.click(remove.getByRole('button', { name: 'Delete portfolio' }));
  await waitFor(() => assert.deepEqual(order(), [3]));
  assert.equal(firstLink().getAttribute('href'), '/portfolios/3');
  assert.equal(firstLink().getAttribute('aria-disabled'), null);
  assert.equal(firstLink().getAttribute('aria-describedby'), null);
  assert.deepEqual(calls.filter(call => call.method !== 'GET'), [
    { path: '/api/portfolios/3', method: 'PATCH', body: { name: 'Renamed' } },
    { path: '/api/portfolios/1', method: 'DELETE', body: undefined },
  ]);
});
