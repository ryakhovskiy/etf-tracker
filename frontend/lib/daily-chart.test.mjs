import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chartData, parseDailyValues } from './transactions.ts';

const date = day => Date.parse(`${day}T00:00:00Z`);
const first = '2026-11-02';
const second = '2026-11-05';
const quote = '2026-11-12';
const performance = {
  dates: [first, second],
  series: [
    { instrumentId: 7, name: 'Growth', values: ['100.00', '108.00'] },
    { instrumentId: 8, name: 'Income', values: ['0.00', '30.00'] },
    { instrumentId: 9, name: 'Reserve', values: ['20.00', '20.00'] },
  ],
  totals: ['120.00', '158.00'],
  investedTotals: ['110.00', '145.00'],
  invested: '145.00',
  current: { chartPoint: true, asOfTo: quote, value: '190.00', items: [{ instrumentId: 7, value: '125.00' }, { instrumentId: 8, value: '45.00' }, { instrumentId: 9, value: '20.00' }] },
};
const points = (...rows) => rows.map(([day, value]) => ({ day, value }));
const daily = {
  items: [
    { instrumentId: 7, from: first, points: points(
      ['2026-11-03', '104.00'], [second, '105.00'], ['2026-11-06', '110.05'],
      ['2026-11-10', '115.05'], [quote, '160.00'], ['2026-11-13', '163.00'],
    ), purchases: points([first, '100.00'], [second, '108.00']) },
    { instrumentId: 8, from: second, points: points(
      [second, '32.00'], ['2026-11-09', '41.16'], ['2026-11-11', '43.15'],
    ), purchases: points([second, '30.00']) },
    { instrumentId: 9, from: first, points: points([second, '23.00']), purchases: points([first, '20.00']) },
    { instrumentId: 10, from: '2026-11-07', points: points(['2026-11-07', '9999.99']), purchases: [] },
  ],
};

// These points match chartData at 783ec87, including the join to the dashed quote segment.
const legacySplit = [
  { date: date(first), isCurrent: false, i7: 100, c7: null, i8: 0, c8: null, i9: 20, c9: null, total: '120.00' },
  { date: date(second), isCurrent: false, i7: 108, c7: 108, i8: 30, c8: 30, i9: 20, c9: 20, total: '158.00' },
  { date: date(quote), isCurrent: true, i7: null, c7: 125, i8: null, c8: 45, i9: null, c9: 20, total: '190.00' },
];
const legacyAll = [
  { ...legacySplit[0], totalValue: 120, currentTotal: null, invested: 110 },
  { ...legacySplit[1], totalValue: 158, currentTotal: 158, invested: 145 },
  { ...legacySplit[2], totalValue: null, currentTotal: 190, invested: 145 },
];

test('Daily prices off reproduces the 783ec87 chart in both modes', () => {
  for (const [all, expected] of [[false, legacySplit], [true, legacyAll]]) {
    assert.deepEqual(chartData(performance, { all, daily: null }), expected);
    const withoutQuote = expected.slice(0, -1).map(point => ({
      ...point, c7: null, c8: null, c9: null, ...(all ? { currentTotal: null } : {}),
    }));
    assert.deepEqual(chartData({ ...performance, current: null }, { all }), withoutQuote);
  }
});

test('Split plots daily closes across purchases, with purchase prices at the top of each band', () => {
  const got = chartData(performance, { daily });
  assert.deepEqual(got.slice(0, -1).map(p => [p.date, p.v7, p.v8, p.v9, p.total, p.m7, p.m8, p.m9]), [
    [date(first), '100.00', '0.00', '20.00', '120.00', 100, null, 120],
    [date('2026-11-03'), '104.00', '0.00', '20.00', '124.00', null, null, null],
    [date(second), '105.00', '32.00', '23.00', '160.00', 108, 135, null],
    [date('2026-11-06'), '110.05', '32.00', '23.00', '165.05', null, null, null],
    [date('2026-11-09'), '110.05', '41.16', '23.00', '174.21', null, null, null],
    [date('2026-11-10'), '115.05', '41.16', '23.00', '179.21', null, null, null],
    [date('2026-11-11'), '115.05', '43.15', '23.00', '181.20', null, null, null],
  ]);
  assert.equal(got[2].p7, '108.00');
  assert.equal(got[2].p8, '30.00');
  assert.deepEqual([got.at(-2).c7, got.at(-2).c8, got.at(-2).c9], [115.05, 43.15, 23]);
  assert.deepEqual(got.at(-1), legacySplit.at(-1));
});

test('All marks the total using purchase prices for positions bought that day and daily closes for the others', () => {
  const got = chartData(performance, { all: true, daily });
  assert.deepEqual(got.map(p => [p.totalValue, p.currentTotal, p.mTotal, p.pTotal, p.invested]), [
    [120, null, 120, '120.00', 110],
    [124, null, null, undefined, 110],
    [160, null, 161, '161.00', 145],
    [165.05, null, null, undefined, 145],
    [174.21, null, null, undefined, 145],
    [179.21, null, null, undefined, 145],
    [181.20, 181.20, null, undefined, 145],
    [null, 190, undefined, undefined, 145],
  ]);
  assert.deepEqual(got.at(-1), legacyAll.at(-1));
});

test('Only visible positions contribute dates, close values, purchase marks and invested amounts', () => {
  const filtered = {
    ...performance, dates: [second], series: [{ ...performance.series[1], values: ['30.00'] }],
    totals: ['30.00'], investedTotals: ['35.00'], invested: '35.00',
    current: { ...performance.current, value: '45.00', items: [performance.current.items[1]] },
  };
  const got = chartData(filtered, { all: true, daily });
  assert.deepEqual(got.map(p => [p.date, p.total, p.v7, p.pTotal, p.invested]), [
    [date(second), '32.00', undefined, '30.00', 35],
    [date('2026-11-09'), '41.16', undefined, undefined, 35],
    [date('2026-11-11'), '43.15', undefined, undefined, 35],
    [date(quote), '45.00', undefined, undefined, 35],
  ]);
});

test('Missing and malformed responses fall back to the purchase-price chart', () => {
  const item = daily.items[0];
  const malformed = [
    null, undefined, {}, { items: null }, { ...daily, warning: 42 },
    { items: [{ instrumentId: 7, from: first, points: item.points }] },
    ...[null, points(['2026-11-31', '100.00']), points([first, '100.0']), points([first, 100])]
      .flatMap(bad => [{ items: [{ ...item, points: bad }] }, { items: [{ ...item, purchases: bad }] }]),
    { items: [{ ...item, from: '2026-00-10' }] },
  ];
  for (const raw of malformed) {
    const parsed = parseDailyValues(raw);
    assert.equal(parsed, null);
    assert.deepEqual(chartData(performance, { daily: parsed }), legacySplit);
    assert.deepEqual(chartData(performance, { all: true, daily: parsed }), legacyAll);
  }
});

test('Daily chart reflects new values without changing its inputs or earlier output', () => {
  const raw = structuredClone(daily);
  const inputPerformance = structuredClone(performance);
  const before = chartData(inputPerformance, { daily: parseDailyValues(raw) });
  assert.deepEqual(raw, daily);
  assert.deepEqual(inputPerformance, performance);
  raw.items[0].points[2].value = '111.05';
  const after = chartData(inputPerformance, { daily: parseDailyValues(raw) });
  assert.equal(before.find(point => point.date === date('2026-11-06')).total, '165.05');
  assert.equal(after.find(point => point.date === date('2026-11-06')).total, '166.05');
});

test('Without a current chart point, the daily series ends at the last close in both modes', () => {
  for (const current of [null, { ...performance.current, chartPoint: false }]) {
    const input = { ...performance, current };
    for (const all of [false, true]) {
      const got = chartData(input, { all, daily });
      assert.equal(got.at(-1).date, date('2026-11-13'));
      assert.equal(got.at(-1).total, '229.15');
      assert.ok(got.every(point => point.isDaily && !point.isCurrent));
    }
  }
});

const today = '2026-11-12';
const yesterday = '2026-11-11';
const withNewPosition = {
  dates: [first, today],
  series: [
    { instrumentId: 7, name: 'Growth', values: ['100.00', '100.00'] },
    { instrumentId: 8, name: 'Income', values: ['0.00', '30.00'] },
  ],
  totals: ['100.00', '130.00'],
  investedTotals: ['90.00', '120.00'],
  invested: '120.00',
  current: null,
};
const closesThroughYesterday = {
  items: [
    { instrumentId: 7, from: first, points: points([first, '101.00'], [yesterday, '111.00']), purchases: points([first, '100.00']) },
    { instrumentId: 8, from: today, points: [], purchases: points([today, '30.00']) },
  ],
};

test('A position first bought today leaves the daily chart ending at yesterday’s close', () => {
  for (const all of [false, true]) {
    const got = chartData(withNewPosition, { all, daily: closesThroughYesterday });
    assert.deepEqual(got.map(p => [p.date, p.isDaily, p.isCurrent, p.v8, p.total]), [
      [date(first), true, false, '0.00', '101.00'],
      [date(yesterday), true, false, '0.00', '111.00'],
    ]);
  }
});

test('A portfolio first bought today uses purchase prices until a daily point is available', () => {
  const firstPurchaseToday = {
    dates: [today], series: [{ ...withNewPosition.series[1], values: ['30.00'] }],
    totals: ['30.00'], investedTotals: ['30.00'], invested: '30.00', current: null,
  };
  for (const all of [false, true]) {
    const expected = chartData(firstPurchaseToday, { all });
    for (const daily of [{ items: [closesThroughYesterday.items[1]] }, { items: [] }]) {
      const got = chartData(firstPurchaseToday, { all, daily });
      assert.deepEqual(got, expected);
      assert.deepEqual(got.map(p => [p.date, Boolean(p.isDaily), p.total]), [[date(today), false, '30.00']]);
    }
  }
});

test('A quote can show the new position without adding a daily row for its purchase', () => {
  const asOfTo = '2026-11-13';
  const current = {
    chartPoint: true, asOfTo, value: '150.00',
    items: [{ instrumentId: 7, value: '115.00' }, { instrumentId: 8, value: '35.00' }],
  };
  for (const all of [false, true]) {
    const got = chartData({ ...withNewPosition, current }, { all, daily: closesThroughYesterday });
    assert.deepEqual(got.map(p => [p.date, Boolean(p.isDaily), p.isCurrent, p.total, p.c8]), [
      [date(first), true, false, '101.00', null],
      [date(yesterday), true, false, '111.00', 0],
      [date(asOfTo), false, true, '150.00', 35],
    ]);
    assert.equal(got.at(-1).p8, undefined);
    assert.equal(got.at(-1).pTotal, undefined);
  }
});
