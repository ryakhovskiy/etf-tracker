import Decimal from 'decimal.js';
import { mockAPI, portfolio } from './fixtures.mjs';

// ID, ticker and alphabetic orders deliberately differ. The ticker caption must
// follow the legend, including positions absent from the current table page.
export const filterPositions = [
  { instrumentId: 5, ticker: 'ZZZ', name: 'Zeta Holdings' },
  { instrumentId: 2, ticker: 'AAPL', name: 'Apple Inc.' },
  { instrumentId: 9, ticker: 'MSFT', name: 'Microsoft Corporation' },
  { instrumentId: 1, ticker: 'VWCE.DE', name: 'Vanguard FTSE All World UCITS ETF' },
  { instrumentId: 7, ticker: 'EUNL.DE', name: 'iShares Core MSCI World UCITS ETF' },
];

const sum = values => values.reduce((total, value) => total.add(value), new Decimal(0));
const pct = (change, amount) => new Decimal(amount).isZero() ? null : new Decimal(change).div(amount).mul(100).toFixed(2);

function makeLine(position, index, transactionId) {
  return {
    id: transactionId * 10 + index, transactionId, instrumentId: position.instrumentId,
    date: `2026-09-0${transactionId / 10}`, ticker: position.ticker, name: position.name,
    amount: '100.00', price: '10.0000', quantity: '10.000000', source: 'MANUAL',
    performance: index === 4 ? null : {
      currentPrice: String(11 + index), quoteDate: '2026-11-12',
      change: String((index + 1) * 10), changePct: String((index + 1) * 10),
      priceChange: String(index + 1), priceChangePct: String((index + 1) * 10),
    },
  };
}

export function transactionPage(lines, url) {
  const selected = url.searchParams.has('instrumentIds')
    ? new Set(url.searchParams.get('instrumentIds').split(',').filter(Boolean).map(Number)) : null;
  const matching = selected ? lines.filter(line => selected.has(line.instrumentId)) : lines;
  const page = Number(url.searchParams.get('page') ?? 1);
  const size = Number(url.searchParams.get('pageSize') ?? 50);
  const visible = matching.slice((page - 1) * size, page * size);
  const groups = {};
  for (const id of new Set(visible.map(line => line.transactionId))) {
    const shownGroup = matching.filter(line => line.transactionId === id);
    const priced = shownGroup.filter(line => line.performance);
    const change = sum(priced.map(line => line.performance.change)).toFixed(2);
    groups[id] = {
      allLines: lines.filter(line => line.transactionId === id).length,
      totalLines: shownGroup.length, pricedLines: priced.length,
      ...(priced.length ? { change, changePct: pct(change, sum(priced.map(line => line.amount))) } : {}),
    };
  }
  return { page, total: matching.length, lines: visible, groups };
}

export function filterPerformance(positions, lines, url) {
  const selected = url.searchParams.has('instrumentIds')
    ? new Set(url.searchParams.get('instrumentIds').split(',').filter(Boolean).map(Number)) : null;
  const series = positions.filter(position => !selected || selected.has(position.instrumentId)).map(position => ({
    ...position, values: [sum(lines.filter(line => line.instrumentId === position.instrumentId).map(line => line.amount)).toFixed(2)],
  }));
  if (!series.length) return {
    dates: [], series: [], totals: [], investedTotals: [], invested: '0.00',
    atPurchase: { value: '0.00', performance: '0.00', performancePct: null }, current: null,
  };
  const invested = sum(series.map(position => position.values[0])).toFixed(2);
  const items = series.map(position => {
    const index = positions.findIndex(item => item.instrumentId === position.instrumentId);
    const units = sum(lines.filter(line => line.instrumentId === position.instrumentId).map(line => line.quantity));
    const priceEur = String(11 + index);
    return { instrumentId: position.instrumentId, units: units.toFixed(6), priceEur,
      value: units.mul(priceEur).toFixed(2), source: 'QUOTE', quoteDate: '2026-11-12', fxRate: null, fxRateDate: null };
  });
  const value = sum(items.map(item => item.value)).toFixed(2);
  const change = new Decimal(value).sub(invested).toFixed(2);
  return {
    dates: ['2026-09-09'], series, totals: [invested], investedTotals: [invested], invested,
    atPurchase: { value: invested, performance: '0.00', performancePct: '0.00' },
    current: { value, performance: change, performancePct: pct(change, invested),
      asOfFrom: '2026-11-12', asOfTo: '2026-11-12', lastFetchedAt: '2026-11-12T15:00:00Z',
      partial: false, chartPoint: true, items },
  };
}

export async function mockTransactionFilter(page) {
  const unexpected = await mockAPI(page);
  const positions = structuredClone(filterPositions);
  const fixture = {
    unexpected, positions, calls: [], deleted: [], held: [], hold: () => false, failures: new Set(),
    // 8 mixed transactions plus a newest transaction containing only ZZZ/MSFT.
    // 42 lines unfiltered, 18 lines for ZZZ/MSFT. The 10-row page splits groups.
    lines: [
      ...[0, 2].map(index => makeLine(positions[index], index, 90)),
      ...Array.from({ length: 8 }, (_, i) => positions.map((position, index) => makeLine(position, index, 80 - i * 10))).flat(),
    ],
  };
  await page.addInitScript(() => localStorage.setItem('holdings.theme', 'light'));
  await page.clock.setFixedTime(new Date('2026-12-06T11:00:00Z'));
  await page.route(/\/api\/portfolios\/1(?:\?|$)/, route => route.fulfill({ json: { ...portfolio, itemCount: 5 } }));
  for (const endpoint of ['performance', 'transactions']) {
    await page.route(new RegExp(`/api/portfolios/1/${endpoint}(?:\\?|$)`), async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      const url = new URL(route.request().url());
      const call = { endpoint, query: Object.fromEntries(url.searchParams), url: url.href };
      fixture.calls.push(call);
      const json = endpoint === 'performance' ? filterPerformance(positions, fixture.lines, url) : transactionPage(fixture.lines, url);
      const failure = fixture.failures.has(`${endpoint}:${url.searchParams.get('instrumentIds') ?? 'all'}`);
      const respond = () => route.fulfill(failure
        ? { status: 503, json: { error: { code: 'QA_UNAVAILABLE', message: `${endpoint} temporarily unavailable` } } }
        : { json });
      if (fixture.hold(call)) await new Promise(resolve => fixture.held.push({ ...call, release: async () => { await respond(); resolve(); } }));
      else await respond();
    });
  }
  await page.route(/\/api\/portfolios\/1\/transactions\/\d+$/, route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const id = Number(new URL(route.request().url()).pathname.split('/').at(-1));
    fixture.deleted.push(id);
    fixture.lines = fixture.lines.filter(line => line.transactionId !== id);
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/portfolios/1/items', route => route.request().method() === 'GET'
    ? route.fulfill({ json: positions.map((position, index) => ({ ...position, type: 'STOCK', isin: `US000000000${index}`, payDelayDays: 30 })) }) : route.fallback());
  await page.route('**/api/portfolios/1/saving-plan', route => route.fulfill({ json: positions.map(position => ({
    ...position, type: 'STOCK', yahooSymbol: position.ticker, defaultAmount: '100.00', defaultPrice: '10.0000', priceSource: 'Last purchase',
  })) }));
  return fixture;
}
