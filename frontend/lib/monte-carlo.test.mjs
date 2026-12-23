import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultRates, monteCarloPatch, parseMcDrafts, parseMcReturn, parseMcVolatility,
  project, settingsBody, settingsMonteCarlo,
} from './forecast.ts';
import {
  annualCycleVariance, annualCycleVarianceConstant, bearTerm, bullGrowth, bullTerm,
  chanceAtLeast, cycleTerms, cycleTimeline, cycleWarmupMonths, mcSeed, simulate, stream, tickerModel,
} from './monte-carlo.ts';

const a = { instrumentId: 1, price: 100, units: 1, saving: 0, dividendYield: 0, mu: 0.07, sigma: 0.18 };
const b = { ...a, instrumentId: 32, sigma: 0.4, saving: 10, dividendYield: 0.03 };
const input = { tickers: [a, b], invested: 200, months: 60 };
const projection = {
  start: '2026-12-15', invested: '100', dividendsReceived: '0', savings: {}, rate: '7',
  items: [{ instrumentId: 1, ticker: 'A', name: 'Alpha', units: '1', priceEur: '100', annualDividendPerUnitEur: '0' }],
};
function close(actual, expected, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) <= tolerance, actual + ' differs from ' + expected + ' by more than ' + tolerance);
}
function variance(values) {
  const mean = values.reduce((x, y) => x + y, 0) / values.length;
  return values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (values.length - 1);
}

test('complete pairs compound to 6% effective annually and add zero excess log return', () => {
  close(bullGrowth(18, 0.45, 48), 0.258, 0.001);
  for (const [bear, decline, bull] of [[6, 0.22, 24], [18, 0.45, 48], [13, 0.37, 39]]) {
    const growth = bullGrowth(bear, decline, bull);
    close((1 - decline) * (1 + growth) ** (bull / 12), 1.06 ** ((bear + bull) / 12));
    close(bear * bearTerm(bear, decline) + bull * bullTerm(growth), 0);
  }
});

test('the 240-month burn-in leaves partial events and gaps at the start and preserves horizon prefixes', () => {
  assert.equal(cycleWarmupMonths, 240);
  const starts = new Set();
  for (let path = 0; path < 100; path++) {
    const events = cycleTimeline(240, mcSeed, path);
    const first = events[0];
    if (first.from > 1) starts.add('gap');
    else if (first.to < first.months) starts.add(first.kind);
    const terms = cycleTerms(240, mcSeed, path);
    assert.deepEqual(cycleTerms(17, mcSeed, path), terms.slice(0, 18));
    for (const [i, event] of events.entries()) {
      const { from, to, kind, months, term } = event;
      assert.ok(from >= 1 && from <= to && to <= 240 && to - from + 1 <= months);
      assert.equal(terms[from], term);
      assert.equal(terms[to], term);
      if (kind === 'BEAR') {
        assert.ok(months >= 6 && months <= 18);
        const drop = 1 - Math.exp(months * (term + Math.log(1.06) / 12));
        assert.ok(drop >= 0.22 && drop <= 0.45);
        const gap = from - (events[i - 1]?.to ?? 0) - 1;
        assert.ok(gap >= 0 && gap <= 30);
      } else {
        assert.ok(months >= 24 && months <= 48);
        if (!i) continue;
        const bear = events[i - 1];
        assert.equal(bear.kind, 'BEAR');
        assert.equal(bear.to + 1, from);
        close(bear.months * bear.term + months * term, 0);
      }
    }
  }
  assert.deepEqual(starts, new Set(['gap', 'BEAR', 'BULL']));
});

test('stationary annual variance matches the long simulation and half of risk comes from cycles without a beta cap', () => {
  close(annualCycleVariance(200_000), annualCycleVarianceConstant);
  const sums = Array.from({ length: 2000 }, (_, p) => cycleTerms(12, mcSeed, p).reduce((x, y) => x + y));
  for (const sigma of [0.01, 0.18, 1]) {
    const { beta, noise } = tickerModel(0.07, sigma);
    assert.ok(beta > 0 && noise > 0);
    close(beta ** 2 * annualCycleVarianceConstant / sigma ** 2, 0.5);
    close(12 * noise ** 2 / sigma ** 2, 0.5);
    close(beta ** 2 * variance(sums) / sigma ** 2, 0.5, 0.06);
    const run = simulate({ ...input, months: 12, tickers: [{ ...a, sigma }] });
    assert.equal(run.paths, 2000);
    const logs = run.finalTotals.map(value => Math.log(value / 100));
    close(Math.sqrt(variance(logs)) / sigma, 1, 0.06);
    if (sigma === 0.18) close(run.total.p50[12] / 100, 1.07, 0.04);
  }
});

test('the 20-year median tracks effective growth and stays close to Simple at the same quoted rate', () => {
  const run = simulate({ ...input, months: 240, tickers: [a] });
  const simple = project({ ...projection, horizonYears: 20 });
  const median = run.total.p50[240];
  close(median / (100 * 1.07 ** 20), 1, 0.05);
  // Simple earns 7% / 12 monthly, slightly more than 7% effective each year.
  close(median / Number(simple.rows[240].total), 1, 0.09);
});

test('near-zero noise without cycles follows Simple purchases and dividends at the same effective rate', () => {
  const simple = project({ ...projection, rate: '6', horizonYears: 5, savings: { 1: '10' },
    items: [{ ...projection.items[0], annualDividendPerUnitEur: '3' }] });
  const ticker = { ...a, saving: 10, dividendYield: 0.03, mu: 1.005 ** 12 - 1, sigma: 1e-10 };
  const run = simulate({ tickers: [ticker], invested: 100, months: 60, cycles: false });
  for (const { k, total, invested, dividends } of simple.rows) {
    close(run.total.p50[k], Number(total), 1e-6);
    close(run.dividendsP50[k], Number(dividends), 1e-6);
    assert.equal(run.paidIn[k], Number(invested));
  }
});

test('bands repeat exactly and ticker streams survive reordering, hiding and adding another ticker', () => {
  const run = simulate(input);
  assert.deepEqual(simulate(input), run);
  const reversed = simulate({ ...input, tickers: [b, a] });
  assert.deepEqual(reversed.total, run.total);
  assert.deepEqual(reversed.tickers.toReversed(), run.tickers);
  for (const [i, ticker] of input.tickers.entries()) {
    const alone = simulate({ ...input, tickers: [ticker], invested: 100 });
    assert.deepEqual(alone.tickers[0], run.tickers[i]);
    assert.deepEqual(alone.total, run.tickers[i].bands);
  }
  assert.notDeepEqual(simulate({ ...input, seed: 42 }).total.p50, run.total.p50);
});

test('visible totals, bands and loss probabilities use paired paths including monthly purchases', () => {
  const run = simulate({ ...input, paths: 101 });
  // Independent scalar recurrence in value space: grow first, then add this month's saving.
  const totals = Array.from({ length: 61 }, () => []);
  for (let p = 0; p < 101; p++) {
    const cycle = cycleTerms(60, mcSeed, p);
    const noises = input.tickers.map(t => stream(mcSeed, p, t.instrumentId));
    const values = [100, 100];
    totals[0].push(200);
    for (let k = 1; k <= 60; k++) {
      for (const [i, t] of input.tickers.entries()) {
        const shock = cycle[k] / Math.sqrt(2 * annualCycleVarianceConstant) + noises[i].normal() / Math.sqrt(24);
        values[i] = values[i] * (1 + t.mu) ** (1 / 12) * Math.exp(t.sigma * shock) + t.saving;
      }
      totals[k].push(values[0] + values[1]);
    }
  }
  for (const [k, row] of totals.entries()) {
    row.sort((x, y) => x - y);
    for (const rank of [10, 25, 50, 75, 90]) close(run.total['p' + rank][k], row[rank], 1e-8);
    assert.equal(run.paidIn[k], 200 + 10 * k);
    assert.equal(run.belowPaid[k], row.filter(x => x < 200 + 10 * k).length / 101);
  }
  assert.ok(Math.abs(run.total.p50[60] - run.tickers[0].bands.p50[60] - run.tickers[1].bands.p50[60]) > 0.01);
  assert.equal(chanceAtLeast(run.finalTotals, 800), totals[60].filter(x => x >= 800).length / 101);
  assert.equal(chanceAtLeast([5, 10, 10, 20], 10), 0.75);
  assert.equal(chanceAtLeast([5, 10], 11), 0);
  assert.equal(chanceAtLeast([5, 10], 5), 1);
});

test('a 101st override blocks saving with a count error until one is reset', () => {
  const ids = Array.from({ length: 101 }, (_, i) => i + 1);
  const drafts = Object.fromEntries(ids.map(id => [id, { expectedReturn: '5', volatility: null }]));
  const over = parseMcDrafts(drafts, ids);
  assert.equal(over.valid, false);
  assert.match(over.countError, /100/);
  drafts[1].expectedReturn = null;
  const atLimit = parseMcDrafts(drafts, ids);
  assert.equal(atLimit.valid, true);
  assert.equal(atLimit.countError, null);
  assert.equal(atLimit.overrides.length, 100);
});

test('override validation and replacement distinguish unchanged, cleared and partially edited settings', () => {
  for (const [parse, low, high, below, above] of [
    [parseMcReturn, '-20', '30', '-20.01', '30,01'], [parseMcVolatility, '1', '100', '0.99', '100,01'],
  ]) {
    for (const value of [low, high]) assert.equal(parse(value).value, value + '.00');
    for (const value of ['', below, above, '1e1', '1.000', '1,2.3', 'NaN']) assert.ok(parse(value).error, value);
  }
  const saved = [{ instrumentId: 1, expectedReturn: '-2.50', volatility: null }, { instrumentId: 2, expectedReturn: null, volatility: '17.35' }];
  const drafts = { 1: { expectedReturn: '−2,5', volatility: null }, 2: { expectedReturn: null, volatility: '17.35' } };
  const parsed = parseMcDrafts(drafts, [2, 1]);
  assert.ok(parsed.valid);
  assert.deepEqual(parsed.overrides, saved);
  assert.deepEqual(settingsMonteCarlo({}), []);
  assert.deepEqual(settingsMonteCarlo({ monteCarlo: saved.toReversed() }), saved);
  const body = overrides => settingsBody('NORMAL', defaultRates, {}, [1, 2], 10, 'MONTE_CARLO', undefined, monteCarloPatch(overrides, saved));
  assert.ok(!('monteCarlo' in body(saved.toReversed())));
  assert.deepEqual(body([]).monteCarlo, []);
  assert.deepEqual(body(parseMcDrafts(drafts, [2]).overrides).monteCarlo, saved.slice(1));
  assert.ok(!parseMcDrafts({ 1: { expectedReturn: '', volatility: '0' } }, [1]).valid);
});
