import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chartData, parseDailyValues } from './transactions.ts';

const date = day => Date.parse(`${day}T00:00:00Z`);
const performance = {
  dates: ['2026-11-02', '2026-11-05'],
  series: [
    { instrumentId: 7, name: 'Growth', values: ['100.00', '100.00'] },
    { instrumentId: 8, name: 'Income', values: ['0.00', '30.00'] },
  ],
  totals: ['100.00', '130.00'],
  investedTotals: ['90.00', '120.00'],
  invested: '120.00',
  current: { chartPoint: true, asOfTo: '2026-11-12', value: '170.00', items: [{ instrumentId: 7, value: '125.00' }, { instrumentId: 8, value: '45.00' }] },
};
const points = (...closes) => closes.map(([day, value]) => ({ day, value }));
const daily = {
  items: [
    { instrumentId: 7, from: '2026-11-02', points: points(
      ['2026-11-04', '104.00'], ['2026-11-05', '105.00'], ['2026-11-06', '110.05'],
      ['2026-11-10', '115.05'], ['2026-11-12', '160.00'], ['2026-11-13', '163.00'],
    ) },
    { instrumentId: 8, from: '2026-11-05', points: points(['2026-11-09', '41.16'], ['2026-11-11', '43.15']) },
    { instrumentId: 9, from: '2026-11-05', points: points(['2026-11-07', '9999.99']) },
  ],
};

test('Split plots only the visible daily closes strictly between purchase and current dates', () => {
  const before = chartData(performance);
  const got = chartData(performance, { daily });
  assert.deepEqual(got.slice(0, 2), before.slice(0, 2));
  assert.deepEqual(got.at(-1), before.at(-1));
  assert.deepEqual(got.slice(2, -1), [
    { date: date('2026-11-06'), isDaily: true, isCurrent: false, i7: null, c7: 110.05, v7: '110.05', i8: null, c8: 30, v8: '30.00', total: '140.05' },
    { date: date('2026-11-09'), isDaily: true, isCurrent: false, i7: null, c7: 110.05, v7: '110.05', i8: null, c8: 41.16, v8: '41.16', total: '151.21' },
    { date: date('2026-11-10'), isDaily: true, isCurrent: false, i7: null, c7: 115.05, v7: '115.05', i8: null, c8: 41.16, v8: '41.16', total: '156.21' },
    { date: date('2026-11-11'), isDaily: true, isCurrent: false, i7: null, c7: 115.05, v7: '115.05', i8: null, c8: 43.15, v8: '43.15', total: '158.20' },
  ]);
});

test('All plots the daily totals in the market segment and keeps the invested line flat', () => {
  const got = chartData(performance, { all: true, daily });
  assert.deepEqual(got.map(p => [p.totalValue, p.currentTotal, p.invested]), [
    [100, null, 90], [130, 130, 120],
    [null, 140.05, 120], [null, 151.21, 120], [null, 156.21, 120], [null, 158.20, 120],
    [null, 170, 120],
  ]);
});

test('the filtered last purchase controls the chart start and hidden positions do not add dates or value', () => {
  const filtered = {
    ...performance, dates: ['2026-11-02'], series: [{ ...performance.series[0], values: ['100.00'] }],
    totals: ['100.00'], investedTotals: ['90.00'], invested: '90.00',
    current: { ...performance.current, value: '125.00', items: [performance.current.items[0]] },
  };
  const got = chartData(filtered, { all: true, daily });
  assert.deepEqual(got.filter(p => p.isDaily).map(p => [p.date, p.total, p.c8, p.invested]), [
    [date('2026-11-04'), '104.00', undefined, 90],
    [date('2026-11-05'), '105.00', undefined, 90],
    [date('2026-11-06'), '110.05', undefined, 90],
    [date('2026-11-10'), '115.05', undefined, 90],
  ]);
});

test('an absent or malformed daily response leaves the original chart data intact', () => {
  const malformed = [
    {},
    { items: null },
    { items: [{ instrumentId: 7, from: '2026-11-02', points: points(['2026-11-06', 'not money']) }] },
    { items: [{ instrumentId: 7, from: '2026-11-02', points: points(['2026-11-06', '100.0']) }] },
    { items: [{ instrumentId: 7, from: '2026-11-02', points: points(['2026-11-06', '100.001']) }] },
    { items: [{ instrumentId: 7, from: '2026-11-02', points: points(['2026-11-31', '100.00']) }] },
    { items: [{ instrumentId: 7, from: '2026-11-02', points: points(['2026-11-32', '100.00']) }] },
    { items: [{ instrumentId: 7, from: '2026-13-01', points: [] }] },
    { items: [{ instrumentId: 7, from: '2026-00-10', points: [] }] },
  ];
  for (const all of [false, true]) {
    const baseline = chartData(performance, { all });
    for (const raw of malformed) {
      assert.equal(parseDailyValues(raw), null);
      assert.deepEqual(chartData(performance, { all, daily: raw }), baseline);
    }
    for (const absent of [null, undefined, { items: [] }]) {
      assert.deepEqual(chartData(performance, { all, daily: absent }), baseline);
    }
  }
});

test('daily chart output reflects new values without changing its inputs or earlier output', () => {
  const raw = structuredClone(daily);
  const before = chartData(performance, { daily: raw });
  assert.deepEqual(raw, daily);
  raw.items[0].points[2].value = '111.05';
  const after = chartData(performance, { daily: raw });
  assert.equal(before.find(point => point.date === date('2026-11-06')).total, '140.05');
  assert.equal(after.find(point => point.date === date('2026-11-06')).total, '141.05');
});

test('without a current chart point, even usable daily closes leave the purchase chart unchanged', () => {
  for (const current of [null, { ...performance.current, chartPoint: false }]) {
    const p = { ...performance, current };
    for (const all of [false, true]) {
      assert.deepEqual(chartData(p, { all, daily }), chartData(p, { all }));
    }
  }
});
