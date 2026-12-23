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

class InterruptedWorker {
  postMessage({ id }) {
    this.onmessage({ data: { id, progress: 0.6 } });
    this.onerror({ preventDefault() {} });
  }
  terminate() {}
}

for (const [mode, worker] of [['unavailable', undefined], ['interrupted', InterruptedWorker]]) {
  test('main-thread progress finishes once without regressing when a worker is ' + mode, async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    Object.defineProperty(globalThis, 'Worker', { configurable: true, value: worker });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'Worker', original);
      else Reflect.deleteProperty(globalThis, 'Worker');
    });
    const samples = [];
    const job = runSimulation(input, x => samples.push(x));
    assert.deepEqual(await job.promise, simulate(input));
    if (worker) assert.equal(samples[0], 0.6);
    checkProgress(samples);
  });
}
