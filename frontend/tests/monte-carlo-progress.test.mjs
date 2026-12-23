import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSimulation } from '../lib/monte-carlo-client.ts';
import { simulate, simulationSteps } from '../lib/monte-carlo.ts';

const input = {
  invested: 230, months: 121,
  tickers: [
    { instrumentId: 7, price: 100, units: 2, saving: 15, dividendYield: 0.02, mu: 0.07, sigma: 0.18 },
    { instrumentId: 18, price: 30, units: 1, saving: 0, dividendYield: 0, mu: -0.02, sigma: 0.3 },
  ],
};

function checkProgress(samples) {
  assert.ok(samples.some(x => x > 0 && x < 1), 'expected intermediate progress');
  assert.ok(samples.every((x, i) => x >= 0 && x <= 1 && (!i || x >= samples[i - 1])), String(samples));
  assert.equal(samples.at(-1), 1);
  assert.equal(samples.filter(x => x === 1).length, 1);
}

test('progress reports and pauses leave all seeded simulation outputs identical', () => {
  for (const options of [input, { ...input, cycles: false, months: 60, paths: 101 }, { ...input, months: 720, paths: 251 }]) {
    const expected = simulate(options);
    const samples = [];
    assert.deepEqual(simulate(options, x => samples.push(x)), expected);
    checkProgress(samples);
    const steps = simulationSteps(options);
    let previous = 0;
    for (;;) {
      const step = steps.next();
      if (step.done) {
        assert.deepEqual(step.value, expected);
        break;
      }
      assert.ok(step.value >= previous && step.value <= 1);
      previous = step.value;
    }
  }
});

test('a 60-year fallback can pause repeatedly during both ticker and portfolio percentiles', () => {
  const steps = [...simulationSteps({ ...input, months: 720, tickers: [input.tickers[0]] })];
  // Sample the late portion of each stage, avoiding wall-time limits on slower CI hosts.
  // With one ticker its bands finish at 95%, followed by portfolio totals and bands.
  for (const [label, start, end] of [['ticker', 0.85, 0.95], ['portfolio', 0.98, 1]]) {
    const pauses = new Set(steps.filter(x => x > start && x < end));
    assert.ok(pauses.size >= 5, label + ' band pauses: ' + pauses.size);
  }
});

class InterruptedWorker {
  postMessage({ id }) {
    this.onmessage({ data: { id, progress: 0.6 } });
    this.onerror({ preventDefault() {} });
  }
  terminate() {}
}

function useWorker(t, worker) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: worker });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
}

class ResultWorker {
  postMessage({ id, input }) {
    setTimeout(() => this.onmessage({ data: { id, result: simulate(input) } }), 0);
  }
  terminate() {}
}

for (const [mode, worker, atEnd] of [
  ['first fallback', undefined, false],
  ['final fallback', undefined, true],
  ['worker result', ResultWorker, true],
]) {
  test('cancelling in the ' + mode + ' callback prevents further progress and settlement', async t => {
    useWorker(t, worker);
    // Hold Date.now steady within the timer. The short job could finish in one slice.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const samples = [];
    let state = 'pending';
    const job = runSimulation({ ...input, months: 60, paths: 101 }, fraction => {
      samples.push(fraction);
      if (!atEnd || fraction === 1) job.cancel();
    });
    job.promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    t.mock.timers.tick(1000);
    await Promise.resolve();
    if (atEnd) assert.equal(samples.at(-1), 1);
    else {
      assert.equal(samples.length, 1, String(samples));
      assert.ok(samples[0] > 0 && samples[0] < 1);
    }
    assert.equal(state, 'pending');
  });
}

for (const [mode, worker] of [['unavailable', undefined], ['interrupted', InterruptedWorker]]) {
  test('main-thread progress finishes once without regressing when a worker is ' + mode, async t => {
    useWorker(t, worker);
    const samples = [];
    const job = runSimulation(input, x => samples.push(x));
    assert.deepEqual(await job.promise, simulate(input));
    if (worker) assert.equal(samples[0], 0.6);
    checkProgress(samples);
  });
}
