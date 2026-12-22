import assert from 'node:assert/strict';
import { test } from 'node:test';
import Decimal from 'decimal.js';
import {
  addMonths, cycleRegimes, cycleSpans, cyclesPatch, defaultCycles, defaultRates, draftFromCycle,
  formatForecastUnits, horizonEnd, monthCount, parseCycleDrafts, parseCycleDuration,
  parseCyclePercent, parseCycleStart, parseHorizon, project, settingsBody, settingsHorizon, visibleProjection,
} from './forecast.ts';
import { euro } from './transactions.ts';

const instrument = (instrumentId, overrides = {}) => ({
  instrumentId, ticker: `T${instrumentId}`, name: `Ticker ${instrumentId}`, units: '2.000000',
  priceEur: '120.0000', priceSource: 'QUOTE', quoteDate: '2026-12-14',
  annualDividendPerUnitEur: '12.0000', ...overrides,
});
const inputs = {
  start: '2026-12-15', items: [instrument(1)], rate: '5', savings: { 1: '30.00' },
  invested: '67.89', dividendsReceived: '11.23',
};

test('formats forecast units with German separators and half-up rounding from the exact value', () => {
  for (const [value, expected] of [
    ['0', '0,0'],
    ['0.04', '0,0'],
    ['0.05', '0,1'],
    ['0.3', '0,3'],
    ['2', '2,0'],
    ['2.248962655601659751037344398340248962656', '2,2'],
    ['999.94', '999,9'],
    ['999.9499999999999999999999999999999999999', '999,9'],
    ['999.95', '1.000'],
    ['1000', '1.000'],
    ['1000.49', '1.000'],
    ['1000.499999999999999999999999999999999999', '1.000'],
    ['1000.5', '1.001'],
    ['12345.6', '12.346'],
    ['1234567.8', '1.234.568'],
    ['123456789012345678901234567890.5', '123.456.789.012.345.678.901.234.567.891'],
  ]) {
    assert.equal(formatForecastUnits(value), expected, value);
  }
});

test('today uses existing units and no purchase; month 1 buys at the grown price', () => {
  const { rows } = project(inputs);
  assert.deepEqual(rows[0], {
    k: 0, date: '2026-12-15', prices: { 1: '120' }, units: { 1: '2' }, values: { 1: '240' },
    total: '240', invested: '67.89', dividends: '11.23',
  });

  const month1 = rows[1];
  // Price = 120 × (1 + 5/1200) = 120.5; units = 2 + 30/120.5 = 542/241.
  assert.equal(month1.prices[1], '120.5');
  assert.equal(month1.units[1], '2.248962655601659751037344398340248962656');
  // Value = 2 × 120.5 + 30; invested = 67.89 + 30.
  assert.equal(month1.values[1], '271');
  assert.equal(month1.total, '271');
  assert.equal(month1.invested, '97.89');
  // History + 2 × 120.5 × (12/120) / 12 = 11.23 + 241/120.
  assert.equal(month1.dividends, '13.23833333333333333333333333333333333333');
});

test('zero, negative and boundary rates compound over consecutive months', () => {
  // With no saving, the price is 120 × (1 + g/1200)^k and units remain 2.
  for (const [rate, expectedPrices, expectedTotals] of [
    ['0', ['120.000000', '120.000000'], ['240.000000', '240.000000']],
    ['-3', ['119.700000', '119.400750'], ['239.400000', '238.801500']],
    ['-50', ['115.000000', '110.208333'], ['230.000000', '220.416667']],
    ['50', ['125.000000', '130.208333'], ['250.000000', '260.416667']],
  ]) {
    const { rows } = project({ ...inputs, rate, savings: {}, end: '2027-02-15' });
    const months = rows.slice(1);
    assert.deepEqual(months.map(row => new Decimal(row.prices[1]).toFixed(6)), expectedPrices, rate);
    assert.deepEqual(months.map(row => new Decimal(row.total).toFixed(6)), expectedTotals, rate);
    assert.deepEqual(months.map(row => row.units[1]), ['2', '2'], rate);
    assert.deepEqual(months.map(row => row.invested), ['67.89', '67.89'], rate);
  }
});

test('savings activate unheld priced items; unpriced and inactive items never enter totals', () => {
  const { rows, items, excluded } = project({
    ...inputs, rate: '0', savings: { 2: '20', 3: '0', 4: '500', 5: '400', 6: '10' },
    items: [
      instrument(1),
      instrument(2, { units: '0', priceEur: '80', annualDividendPerUnitEur: '8' }),
      instrument(3, { units: '0' }),
      instrument(4, { priceEur: null, priceSource: null }),
      instrument(5, { units: '0', priceEur: null, priceSource: null }),
      instrument(6, { units: '0', priceEur: '40', annualDividendPerUnitEur: null }),
    ],
    end: '2027-02-15',
  });
  assert.deepEqual(items.map(item => item.instrumentId), [1, 2, 6]);
  assert.deepEqual(excluded.map(item => item.instrumentId), [4]);
  assert.deepEqual(rows[0].values, { 1: '240', 2: '0', 6: '0' });
  // Month 1: both newcomers buy 1/4 unit. Month 2: both buy another 1/4.
  assert.deepEqual(rows[1].units, { 1: '2', 2: '0.25', 6: '0.25' });
  assert.deepEqual(rows[2].units, { 1: '2', 2: '0.5', 6: '0.5' });
  assert.deepEqual(rows[2].values, { 1: '240', 2: '40', 6: '20' });
  assert.deepEqual(rows.map(row => row.total), ['240', '270', '300']);
  // Only 20 + 10 count towards the monthly savings.
  assert.deepEqual(rows.map(row => row.invested), ['67.89', '97.89', '127.89']);
  // Held item pays 2 × 12 / 12 each month; newcomer 2 first pays in month 2
  // at 0.25 × 8/12. Null D pays zero. None of the cash purchases new units.
  assert.deepEqual(rows.map(row => row.dividends), [
    '11.23', '13.23', '15.39666666666666666666666666666666666667',
  ]);
});

test('calendar rows derive from the original day and run for exactly 12 months per forecast year', () => {
  for (const [start, horizonYears, months, end] of [
    ['2026-12-15', 5, 60, '2031-12-15'],
    ['2026-12-15', 44, 528, '2070-12-15'],
    ['2026-12-15', 60, 720, '2086-12-15'],
    ['2024-02-29', 5, 60, '2029-02-28'],
    ['2024-02-29', 60, 720, '2084-02-29'],
    ['2027-04-30', 5, 60, '2032-04-30'],
    ['2027-01-31', 5, 60, '2032-01-31'],
  ]) {
    const { rows } = project({ ...inputs, start, horizonYears });
    assert.equal(horizonEnd(start, horizonYears), end);
    assert.equal(monthCount(start, end), months);
    assert.equal(rows.length, months + 1);
    assert.deepEqual([rows[0].k, rows[0].date, rows.at(-1).k, rows.at(-1).date], [0, start, months, end]);
  }
  // The legacy fixed end admitted the same monthly rows for a December 2026 basis.
  const legacyDecember = project({ ...inputs, end: '2070-12-31' });
  assert.deepEqual(project(inputs).rows, legacyDecember.rows);
  assert.deepEqual(project(inputs).tiles, legacyDecember.tiles);
  assert.deepEqual([0, 1, 2, 3].map(k => addMonths('2026-01-31', k)), [
    '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30',
  ]);
  assert.equal(addMonths('2024-01-31', 1), '2024-02-29');
  assert.deepEqual([1, 12, 13, 48].map(k => addMonths('2024-02-29', k)), [
    '2024-03-29', '2025-02-28', '2025-03-29', '2028-02-29',
  ]);
  assert.equal(project({ ...inputs, start: '2070-01-31', horizonYears: 5 }).rows.at(-1).date, '2075-01-31');
});

test('tiles show the December row of each future milestone', () => {
  const { tiles } = project({ ...inputs, rate: '0' });
  // k is the number of months since Dec 2026. Flat price gives volume 240 + 30k,
  // invested 67.89 + 30k, and dividends 11.23 + 2k + (1/4) × k(k−1)/2.
  assert.deepEqual(tiles.map(tile => [tile.year, tile.date, tile.invested, tile.volume, tile.dividends, tile.withDividends]), [
    [2031, '2031-12-15', '1867.89', '2040', '573.73', '2613.73'],
    [2041, '2041-12-15', '5467.89', '5640', '4398.73', '10038.73'],
    [2046, '2046-12-15', '7267.89', '7440', '7661.23', '15101.23'],
    [2051, '2051-12-15', '9067.89', '9240', '11823.73', '21063.73'],
    [2056, '2056-12-15', '10867.89', '11040', '16886.23', '27926.23'],
    [2061, '2061-12-15', '12667.89', '12840', '22848.73', '35688.73'],
    [2065, '2065-12-15', '14107.89', '14280', '28266.73', '42546.73'],
    [2070, '2070-12-15', '15907.89', '16080', '35849.23', '51929.23'],
  ]);
});

test('tiles retain milestones within the horizon and include its end year exactly once', () => {
  for (const [start, horizonYears, expectedYears, finalDate] of [
    [inputs.start, 5, [2031], '2031-12-15'],
    [inputs.start, 10, [2031, 2036], '2036-12-15'],
    [inputs.start, 44, [2031, 2041, 2046, 2051, 2056, 2061, 2065, 2070], '2070-12-15'],
    [inputs.start, 45, [2031, 2041, 2046, 2051, 2056, 2061, 2065, 2070, 2071], '2071-12-15'],
    [inputs.start, 60, [2031, 2041, 2046, 2051, 2056, 2061, 2065, 2070, 2075, 2080, 2085, 2086], '2086-12-15'],
    ['2046-01-31', 44, [2051, 2056, 2061, 2065, 2070, 2075, 2080, 2085, 2090], '2090-01-31'],
    ['2070-01-31', 5, [2075], '2075-01-31'],
    ['2075-07-31', 10, [2080, 2085], '2085-07-31'],
  ]) {
    const { tiles } = project({ ...inputs, start, horizonYears, rate: '0' });
    assert.deepEqual(tiles.map(tile => tile.year), expectedYears);
    assert.deepEqual(tiles.map(tile => tile.date), [
      ...expectedYears.slice(0, -1).map(year => `${year}-12-${start.slice(-2)}`), finalDate,
    ]);
  }
});

test('forecast length accepts trimmed one- or two-digit whole years from 5 through 60', () => {
  for (const [text, value] of [['5', 5], ['60', 60], [' 12 ', 12], ['05', 5]]) {
    assert.deepEqual(parseHorizon(text), { value, error: null }, text);
  }
  for (const text of ['', ' ', '4', '61', '0', '5.5', '5,5', '-5', '+5', '1e1', 'abc', '٥', '005', '1,000', '1 2']) {
    assert.deepEqual(parseHorizon(text), {
      value: null, error: 'Enter a whole number of years from 5 to 60.',
    }, text);
  }
});

test('settings serialize an integer forecast length and legacy responses default to 44 years', () => {
  const legacy = { scenario: 'REALISTIC', rates: defaultRates, savings: [] };
  assert.equal(settingsHorizon(legacy), 44);
  for (const horizonYears of [null, '5', 4, 5.5, 61]) assert.equal(settingsHorizon({ horizonYears }), 44);
  for (const horizonYears of [5, 60]) assert.equal(settingsHorizon({ horizonYears }), horizonYears);
  assert.deepEqual(settingsBody('REALISTIC', defaultRates, {}, []), { ...legacy, horizonYears: 44, model: 'SIMPLE' });
  assert.deepEqual(settingsBody('REALISTIC', defaultRates, { 1: '12,34', 2: '50' }, [1], 60), {
    ...legacy, savings: [{ instrumentId: 1, amount: '12.34' }], horizonYears: 60, model: 'SIMPLE',
  });
});

test('after 528 months the projection retains fractional units and decimal precision', () => {
  const { rows, tiles } = project({ ...inputs, rate: '12' });
  const last = rows.at(-1);
  // Independent closed forms evaluated with Python Decimal at 100 digits, compared as exact
  // 30-place strings to allow for the final digits of repeated 40-digit arithmetic.
  // x = 1.01, k = 528. P = 120x^k; U = 2 + (30/120)(1−x^−k)/(x−1).
  // V = 240x^k + 30(x^k−1)/(x−1).
  // Each dividend = xV_(j−1)/120, so sum the geometric series and add 11.23.
  const exact = value => new Decimal(value).toFixed(30);
  assert.deepEqual([
    exact(last.prices[1]), exact(last.units[1]), exact(last.total),
    exact(last.dividends), exact(tiles.at(-1).withDividends), last.invested,
  ], [
    '22954.434776157027065648840011885827',
    '26.869306300536046030677728593120',
    '616769.738956239730772518680320917322',
    '505591.760288168440066869889270105413',
    '1122361.499244408170839388569591022735',
    '15907.89',
  ]);
});

test('visible forecast totals subtract each hidden ticker’s exact history, savings and simulated dividends', () => {
  const projection = project({
    start: '2030-12-15', end: '2031-12-15', rate: '0',
    invested: '70.11', dividendsReceived: '3.03', savings: { 2: '6.00', 4: '50.00' },
    items: [
      instrument(1, { units: '3', priceEur: '12.004', annualDividendPerUnitEur: '12.004', invested: '10.11', dividendsReceived: '1.02' }),
      instrument(2, { units: '0', priceEur: '12', annualDividendPerUnitEur: '12', invested: '0.00', dividendsReceived: '0.00' }),
      instrument(3, { units: '1', priceEur: '12.004', annualDividendPerUnitEur: '0', invested: '40.00', dividendsReceived: '0.00' }),
      instrument(4, { priceEur: null, invested: '20.00', dividendsReceived: '2.01' }),
    ],
  });
  const summary = view => view.rows.slice(0, 3).map(row => [row.total, row.invested, row.dividends]);
  const tile = (invested, volume, dividends, withDividends) => [
    { year: 2031, date: '2031-12-15', invested, volume, dividends, withDividends },
  ];

  // The unpriced holding stays in the historical basis. Saving #2 first earns
  // dividends in month 2: its monthly dividend is (k - 1) × 0.50.
  const all = visibleProjection(projection, []);
  assert.deepEqual(all.rows, projection.rows);
  assert.deepEqual(all.tiles, projection.tiles);
  assert.deepEqual(summary(all), [['48.016', '70.11', '3.03'], ['54.016', '76.11', '6.031'], ['60.016', '82.11', '9.532']]);
  assert.deepEqual(all.tiles, tile('142.11', '120.016', '72.042', '192.058'));

  const withoutHeld = visibleProjection(projection, [1]);
  assert.deepEqual(withoutHeld.items.map(item => item.instrumentId), [2, 3]);
  assert.deepEqual(summary(withoutHeld), [['12.004', '60', '2.01'], ['18.004', '66', '2.01'], ['24.004', '72', '2.51']]);
  assert.deepEqual(withoutHeld.tiles, tile('132', '84.004', '35.01', '119.014'));

  const withoutSaving = visibleProjection(projection, [2]);
  assert.deepEqual(summary(withoutSaving), [['48.016', '70.11', '3.03'], ['48.016', '70.11', '6.031'], ['48.016', '70.11', '9.032']]);
  assert.deepEqual(withoutSaving.tiles, tile('70.11', '48.016', '39.042', '87.058'));

  const one = visibleProjection(projection, [2, 3]);
  assert.deepEqual(one.items.map(item => item.instrumentId), [1]);
  assert.deepEqual(summary(one), [['36.012', '30.11', '3.03'], ['36.012', '30.11', '6.031'], ['36.012', '30.11', '9.032']]);
  assert.deepEqual(one.tiles, tile('30.11', '36.012', '39.042', '75.054'));

  const none = visibleProjection(projection, [1, 2, 3]);
  assert.deepEqual(none.items, []);
  assert.deepEqual(summary(none), Array.from({ length: 3 }, () => ['0', '20', '2.01']));
  assert.deepEqual(none.tiles, tile('20', '0', '2.01', '2.01'));
  assert.deepEqual(visibleProjection(projection, []).tiles, tile('142.11', '120.016', '72.042', '192.058'));
});

test('legacy forecast items with omitted history subtract only their future saving and dividends', () => {
  const projection = project({ ...inputs, rate: '0', end: '2027-02-15' });
  assert.deepEqual(
    visibleProjection(projection, [1]).rows.map(row => [row.total, row.invested, row.dividends]),
    [['0', '67.89', '11.23'], ['0', '67.89', '11.23'], ['0', '67.89', '11.23']],
  );
});

const cycle = (kind, start, durationMonths, percent) => ({ kind, start, durationMonths, percent });
const Price = Decimal.clone({ precision: 70 });

function assertPriceNear(actual, expected) {
  assert.ok(new Price(actual).sub(expected).abs().lte('1e-30'), `expected ${expected}, got ${actual}`);
}

test('Simple keeps the legacy rows, tiles and per-item basis exactly', () => {
  const projection = project({
    ...inputs, start: '2030-12-31', end: '2031-02-28', rate: '12', invested: '70.11',
    dividendsReceived: '3.03', savings: { 1: '102.01' },
    items: [instrument(1, { priceEur: '100', invested: '70.11', dividendsReceived: '3.03' })],
  });
  // The legacy 1.01 monthly factor yields 100, 101 and 102.01.
  // Dividends use the previous units and the new price at 1% monthly yield.
  assert.deepEqual(projection.rows, [
    { k: 0, date: '2030-12-31', prices: { 1: '100' }, units: { 1: '2' }, values: { 1: '200' }, total: '200', invested: '70.11', dividends: '3.03' },
    { k: 1, date: '2031-01-31', prices: { 1: '101' }, units: { 1: '3.01' }, values: { 1: '304.01' }, total: '304.01', invested: '172.12', dividends: '5.05' },
    { k: 2, date: '2031-02-28', prices: { 1: '102.01' }, units: { 1: '4.01' }, values: { 1: '409.0601' }, total: '409.0601', invested: '274.13', dividends: '8.120501' },
  ]);
  assert.deepEqual(projection.tiles, [
    { year: 2031, date: '2031-02-28', invested: '274.13', volume: '409.0601', dividends: '8.120501', withDividends: '417.180601' },
  ]);
  assert.deepEqual(projection.bases, {
    1: { invested: '70.11', dividendsReceived: '3.03', saving: '102.01', monthlyDividends: ['0', '2.02', '3.070501'] },
  });
});

test('Advanced with an empty list or only outside events exactly matches Simple', () => {
  for (const fixture of [inputs, { ...inputs, start: '2026-12-31', horizonYears: 5, rate: '-3' }]) {
    const simple = project(fixture);
    const outside = [
      cycle('BEAR', '2026-10', 2, '50.00'),
      cycle('BULL', simple.rows.at(-1).date.slice(0, 7), 12, '100.00'),
    ];
    assert.deepEqual(project({ ...fixture, cycles: [] }), simple);
    assert.deepEqual(project({ ...fixture, cycles: outside }), simple);
  }
});

test('a full bear applies its total decline and a year of bull applies its effective annual rate', () => {
  const start = '2026-12-18';
  const schedule = defaultCycles(start);
  const { rows } = project({ ...inputs, start, end: '2031-01-18', savings: {}, cycles: schedule });
  const initialPrice = new Price('120');
  const afterBear = initialPrice.mul('0.70');
  assertPriceNear(rows[12].prices[1], afterBear);
  assertPriceNear(rows[24].prices[1], afterBear.mul('1.2172'));
  const afterPair = afterBear.mul(new Price('1.2172').pow(3));
  assertPriceNear(rows[48].prices[1], afterPair);
  assertPriceNear(rows[49].prices[1], afterPair.mul(new Price(1).add(new Price(5).div(1200))));
});

test('a five-year projection clips event steps at both ends and uses the prior row calendar month', () => {
  const start = '2026-12-31';
  const schedule = [
    cycle('BEAR', '2026-11', 2, '36.00'),
    cycle('BEAR', '2031-11', 2, '36.00'),
    cycle('BULL', '2032-01', 12, '100.00'),
  ];
  const { rows } = project({ ...inputs, start, rate: '12', horizonYears: 5, savings: {}, cycles: schedule });
  assert.equal(rows.length, 61);
  assert.deepEqual(rows.slice(0, 4).map(row => [row.date, row.prices[1]]), [
    ['2026-12-31', '120'], ['2027-01-31', '96'], ['2027-02-28', '96.96'], ['2027-03-31', '97.9296'],
  ]);
  assert.equal(rows.at(-1).date, '2031-12-31');
  assertPriceNear(rows[59].prices[1], new Price(96).mul(new Price('1.01').pow(58)));
  assertPriceNear(rows[60].prices[1], new Price(rows[59].prices[1]).mul('0.8'));
  const regimes = cycleRegimes(start, 60, schedule);
  assert.deepEqual([regimes[0], regimes[1], regimes[2], regimes[59], regimes[60]], [
    null, { index: 0, kind: 'BEAR', month: 2, of: 2 }, null, null, { index: 1, kind: 'BEAR', month: 1, of: 2 },
  ]);
  assert.deepEqual(cycleSpans(start, 60, schedule), [
    { index: 0, kind: 'BEAR', fromK: 0, toK: 1 }, { index: 1, kind: 'BEAR', fromK: 59, toK: 60 },
  ]);
});

test('a bear buys more units and pays dividends at the same yield on the lower price', () => {
  const fixture = { ...inputs, rate: '0', savings: { 1: '60' }, end: '2027-02-15' };
  const simple = project(fixture);
  const bear = project({ ...fixture, cycles: [cycle('BEAR', '2026-12', 1, '50.00')] });
  assert.equal(simple.rows[1].units[1], '2.5');
  assert.equal(bear.rows[1].units[1], '3');
  assert.deepEqual(bear.rows.map(row => row.invested), simple.rows.map(row => row.invested));
  assert.deepEqual(simple.bases[1].monthlyDividends, ['0', '2', '2.5']);
  assert.deepEqual(bear.bases[1].monthlyDividends, ['0', '1', '1.5']);
});

test('hiding a ticker keeps the visible Advanced projection, including tile and dividend totals', () => {
  const a = instrument(1, { invested: '67.89', dividendsReceived: '11.23' });
  const b = instrument(2, { invested: '110', dividendsReceived: '3.50' });
  const fixture = { ...inputs, horizonYears: 5, cycles: defaultCycles(inputs.start) };
  const standalone = project({ ...fixture, items: [a] });
  const combined = project({ ...fixture, items: [a, b], invested: '177.89', dividendsReceived: '14.73', savings: { 1: '30', 2: '25' } });
  const visible = visibleProjection(combined, [2]);
  const amounts = ({ date, prices, units, values, total, invested, dividends }) =>
    [date, prices[1], units[1], values[1], total, invested, dividends];
  assert.deepEqual(visible.items, standalone.items);
  assert.deepEqual(visible.rows.map(amounts), standalone.rows.map(amounts));
  assert.deepEqual(visible.tiles, standalone.tiles);
});

test('default events are anchored to the forecast month with eight exact pairs', () => {
  assert.deepEqual(defaultCycles('2026-12-18'), [
    cycle('BEAR', '2026-12', 12, '30.00'), cycle('BULL', '2027-12', 36, '21.72'),
    cycle('BEAR', '2031-12', 6, '22.00'), cycle('BULL', '2032-06', 24, '21.78'),
    cycle('BEAR', '2036-12', 18, '45.00'), cycle('BULL', '2038-06', 48, '25.81'),
    cycle('BEAR', '2043-12', 9, '25.00'), cycle('BULL', '2044-09', 30, '21.02'),
    cycle('BEAR', '2047-12', 12, '35.00'), cycle('BULL', '2048-12', 36, '24.77'),
    cycle('BEAR', '2052-12', 9, '27.00'), cycle('BULL', '2053-09', 30, '22.34'),
    cycle('BEAR', '2057-12', 6, '22.00'), cycle('BULL', '2058-06', 24, '21.78'),
    cycle('BEAR', '2062-12', 12, '32.00'), cycle('BULL', '2063-12', 36, '22.91'),
  ]);
  assert.equal(defaultCycles('2027-01-01')[0].start, '2027-01');
});

test('event parsers normalize valid bounds and reject invalid years, months, durations and percentages', () => {
  for (const [kind, raw, value] of [
    ['BEAR', '30', '30.00'], ['BEAR', '-30', '30.00'], ['BEAR', '−30,50', '30.50'],
    ['BEAR', '99.99', '99.99'], ['BEAR', '0,01', '0.01'], ['BULL', '100', '100.00'], ['BULL', '0.01', '0.01'],
  ]) assert.deepEqual(parseCyclePercent(kind, raw), { value, error: null });
  for (const [kind, raw] of [
    ['BEAR', '100'], ['BEAR', '0'], ['BEAR', '1,234'], ['BULL', '-1'], ['BULL', '100.01'], ['BULL', '1e1'],
  ]) assert.ok(parseCyclePercent(kind, raw).error, `${kind} ${raw}`);

  for (const n of [1, 240]) assert.deepEqual(parseCycleDuration(String(n)), { value: n, error: null });
  for (const raw of ['', '0', '241', '1e2', '12.5', '-2']) assert.ok(parseCycleDuration(raw).error, raw);
  assert.deepEqual(parseCycleStart('2000', '1'), { value: '2000-01', error: null });
  assert.deepEqual(parseCycleStart('2200', '12'), { value: '2200-12', error: null });
  for (const [year, month] of [['1999', '12'], ['2201', '1'], ['26', '12'], ['2026', '00'], ['2026', '13']]) {
    assert.ok(parseCycleStart(year, month).error, `${year}-${month}`);
  }
});

test('touching event drafts are valid, overlaps identify both events, and the limit is 40', () => {
  const bear = draftFromCycle(cycle('BEAR', '2026-12', 2, '30.00'), 0);
  const bull = draftFromCycle(cycle('BULL', '2027-02', 3, '20.00'), 1);
  assert.equal(parseCycleDrafts([bear, bull]).valid, true);
  const overlap = parseCycleDrafts([bear, { ...bull, month: '1' }]);
  assert.equal(overlap.valid, false);
  assert.match(overlap.errors[0].overlap, /Bull market 1.*Jan 2027/);
  assert.match(overlap.errors[1].overlap, /Bear market 1.*Dec 2026/);
  const drafts = Array.from({ length: 41 }, (_, i) =>
    draftFromCycle(cycle('BEAR', `${2030 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}`, 1, '30.00'), i));
  assert.equal(parseCycleDrafts(drafts.slice(0, 40)).valid, true);
  assert.equal(parseCycleDrafts(drafts).valid, false);
  assert.match(parseCycleDrafts(drafts).countError, /40/);
});

test('settings serialize omitted, reset and replacement cycle lists distinctly', () => {
  const start = '2026-12-18';
  const saved = defaultCycles(start).slice(0, 2);
  const body = cycles => settingsBody('REALISTIC', defaultRates, {}, [], 5, 'ADVANCED', cycles);
  assert.equal(body().model, 'ADVANCED');
  assert.equal(Object.hasOwn(body(cyclesPatch(null, null, start)), 'cycles'), false);
  assert.equal(Object.hasOwn(body(cyclesPatch([...saved].reverse(), saved, start)), 'cycles'), false);
  assert.deepEqual(body(cyclesPatch(null, saved, start)).cycles, null);
  assert.deepEqual(body(cyclesPatch([], saved, start)).cycles, []);
  assert.deepEqual(body([...saved].reverse()).cycles, saved);
});

test('hiding a ticker keeps the 2041 dividend total on the half-cent rounding boundary', () => {
  const holding = { units: '1', priceEur: '12', invested: '12.00', dividendsReceived: '0.00' };
  const hidden = instrument(1, { ...holding, annualDividendPerUnitEur: '1.0000' });
  const visible = instrument(2, { ...holding, annualDividendPerUnitEur: '0.0600' });
  const settings = { start: '2032-03-15', end: '2041-12-15', rate: '0', savings: {}, dividendsReceived: '0.00' };
  const view = visibleProjection(project({ ...settings, items: [hidden, visible], invested: '24.00' }), [1]);
  const standalone = project({ ...settings, items: [visible], invested: '12.00' });
  const row = view.rows[117];
  // 117 monthly payments of 0.0600 / 12 give exactly 0.585 EUR.
  assert.equal(euro(row.dividends), '0,59\u00a0€');
  assert.equal(row.dividends, '0.585');
  const tile = view.tiles.find(tile => tile.year === 2041);
  assert.deepEqual(tile, standalone.tiles.find(tile => tile.year === 2041));
  assert.deepEqual(tile, {
    year: 2041, date: '2041-12-15', invested: '12', volume: '12', dividends: '0.585', withDividends: '12.585',
  });
});

test('the 2041 dividend tile matches the standalone projection of two visible tickers', () => {
  const holding = { units: '1', priceEur: '12', invested: '12.00', dividendsReceived: '0.00' };
  const items = ['0.0000', '0.0200', '0.0400'].map((annualDividendPerUnitEur, i) =>
    instrument(i + 1, { ...holding, annualDividendPerUnitEur }));
  const settings = { start: '2032-03-15', end: '2041-12-15', rate: '0', savings: {}, dividendsReceived: '0.00' };
  const view = visibleProjection(project({ ...settings, items, invested: '36.00' }), [1]);
  const standalone = project({ ...settings, items: items.slice(1), invested: '24.00' });
  const tile = view.tiles.find(tile => tile.year === 2041);
  assert.equal(euro(tile.dividends), '0,59\u00a0€');
  assert.deepEqual(tile, standalone.tiles.find(tile => tile.year === 2041));
});
