// Pure Monte Carlo forecast maths: seeded PRNG streams, random bear/bull cycles, per-ticker price paths and percentile bands.
// The one place in the forecast where floats are allowed (statistics, not bookkeeping): saved settings and the basis stay exact decimals,
// callers convert to numbers on the way in and display rounded values on the way out. No DOM, no dependencies, no TS-only runtime syntax
// (no enums/namespaces), so Node's strip-types can run it and it can be bundled into a Web Worker.

/** Fixed simulation size and seed: the same inputs always give the same bands. */
export const mcPaths = 2000;
export const mcSeed = 20260101;

/** The long-run cycle target: a complete bear + bull pair compounds to exactly this much p.a. */
export const cycleTargetRate = 0.06;
export const cycleRanges = {
  /** Normal gap before each bear market, whole months (inclusive). */
  gapMonths: [0, 30],
  bearMonths: [6, 18],
  /** Total decline of a bear market, as a fraction. */
  bearDecline: [0.22, 0.45],
  bullMonths: [24, 48],
} as const;
/** Months before the forecast start at which every path's regime timeline begins, so a path may start mid-gap, mid-bear or mid-bull (only c_t from step 1 on affects prices). */
export const cycleWarmupMonths = 240;
/** The share of each ticker's variance at the 12-month horizon that comes from the shared market cycle; the rest is the ticker's own noise. */
export const CYCLE_SHARE = 0.5;
/**
 * Stationary variance V_A of the 12-month sum of the cycle term c_t, in (log)². Computed once by `annualCycleVariance(200_000)`
 * (a deterministic long simulation of paths with the random starting phase) and hard-coded; a test guards it.
 */
export const annualCycleVarianceConstant = 0.03522369572945911;

// ---- PRNG ----

const mix32 = (value: number): number => {
  let t = (value + 0x9e3779b9) | 0;
  t ^= t >>> 16; t = Math.imul(t, 0x21f0aaad);
  t ^= t >>> 15; t = Math.imul(t, 0x735a2d97);
  return (t ^ (t >>> 15)) >>> 0;
};

export type Rng = { next: () => number; normal: () => number };

/** The sfc32 state (four 32-bit words) of the stream keyed by (seed, path, id), already warmed up, written to out[at..at+3]. id 0 is the regime timeline of a path, an instrument id the noise of that ticker. */
function sfcInit(seed: number, path: number, id: number, out: Int32Array, at: number): void {
  let h = mix32(seed | 0);
  h = mix32(h ^ mix32((path + 1) | 0));
  h = mix32(h ^ mix32((id + 0x51ed27) | 0));
  let a = mix32(h) | 0, b = mix32(h + 1) | 0, c = mix32(h + 2) | 0, d = mix32(h + 3) | 0;
  for (let i = 0; i < 15; i++) {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11); c = (c + t) | 0;
  }
  out[at] = a; out[at + 1] = b; out[at + 2] = c; out[at + 3] = d;
}

/** A seeded stream keyed by (seed, path, id): sfc32 with Box–Muller normals (every pair of uniforms gives two normals). */
export function stream(seed: number, path: number, id: number): Rng {
  const state = new Int32Array(4);
  sfcInit(seed, path, id, state, 0);
  let a = state[0], b = state[1], c = state[2], d = state[3];
  const next = () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11); c = (c + t) | 0;
    // Uniform on [0, 1).
    return (t >>> 0) / 4294967296;
  };
  let spare = NaN;
  const normal = () => {
    if (spare === spare) { const value = spare; spare = NaN; return value; }
    const u1 = 1 - next(), u2 = next();
    const radius = Math.sqrt(-2 * Math.log(u1)), angle = 2 * Math.PI * u2;
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
  return { next, normal };
}

const intBetween = (rng: Rng, [low, high]: readonly [number, number] | readonly number[]) => low + Math.floor(rng.next() * (high - low + 1));
const between = (rng: Rng, [low, high]: readonly [number, number] | readonly number[]) => low + rng.next() * (high - low);

// ---- Cycles ----

const lnTarget = Math.log(1 + cycleTargetRate);

/** The bull market's growth p.a. (effective, as a fraction) that makes a bear market of `bearMonths` months and total decline `decline` plus a bull of `bullMonths` months compound to exactly 6 % p.a.: (1−d)(1+g)^(L/12) = 1.06^((n+L)/12). */
export function bullGrowth(bearMonths: number, decline: number, bullMonths: number): number {
  return Math.exp((12 / bullMonths) * (((bearMonths + bullMonths) / 12) * lnTarget - Math.log(1 - decline))) - 1;
}

/** The monthly cycle term of a bear and of a bull market, in log per month, relative to the 6 % long-run rate. */
export const bearTerm = (bearMonths: number, decline: number) => Math.log(1 - decline) / bearMonths - lnTarget / 12;
export const bullTerm = (growth: number) => Math.log(1 + growth) / 12 - lnTarget / 12;

/** One event of a path's regime timeline: `from` and `to` are growth steps (1-based, inclusive), clipped to 1..K; `months` is the event's full length. */
export type CycleEvent = { kind: "BEAR" | "BULL"; from: number; to: number; term: number; months: number };

/**
 * The shared regime timeline of one path: normal gap, bear, bull, gap, bear, … generated from `cycleWarmupMonths` months before the forecast start
 * (step 1 − warm-up) to step K, so the path starts in a random phase. Only the part from step 1 on is returned (events cut at both ends keep their partial part).
 * Every event's parameters are drawn in order before it is cut, so a shorter horizon is a prefix of a longer one.
 */
export function cycleTimeline(K: number, seed: number, path: number): CycleEvent[] {
  const rng = stream(seed, path, 0);
  const events: CycleEvent[] = [];
  const keep = (event: CycleEvent) => { if (event.to >= 1 && event.from <= K) events.push({ ...event, from: Math.max(1, event.from), to: Math.min(K, event.to) }); };
  let step = 1 - cycleWarmupMonths;
  while (step <= K) {
    step += intBetween(rng, cycleRanges.gapMonths);
    if (step > K) break;
    const bearMonths = intBetween(rng, cycleRanges.bearMonths), decline = between(rng, cycleRanges.bearDecline);
    const bullMonths = intBetween(rng, cycleRanges.bullMonths);
    const bearEnd = step + bearMonths - 1;
    keep({ kind: "BEAR", from: step, to: bearEnd, term: bearTerm(bearMonths, decline), months: bearMonths });
    step = bearEnd + 1;
    if (step > K) break;
    const bullEnd = step + bullMonths - 1;
    keep({ kind: "BULL", from: step, to: bullEnd, term: bullTerm(bullGrowth(bearMonths, decline, bullMonths)), months: bullMonths });
    step = bullEnd + 1;
  }
  return events;
}

/** The cycle term c_t for steps 0..K of a path (index 0 unused, 0 in normal gaps). */
export function cycleTerms(K: number, seed: number, path: number, into?: Float64Array): Float64Array {
  const out = into ?? new Float64Array(K + 1);
  out.fill(0, 0, K + 1);
  for (const event of cycleTimeline(K, seed, path)) out.fill(event.term, event.from, event.to + 1);
  return out;
}

/**
 * The stationary variance V_A of the 12-month sum of c_t: the sample variance of Σ c_t over steps 1..12 across `paths` independent paths
 * (random starting phase, so the paths are stationary and the mean is about 0). Deterministic; used once to compute `annualCycleVarianceConstant`.
 * The path keys start far above the simulation's own (0..1999), so this sample is independent of them.
 */
export function annualCycleVariance(paths: number, seed: number = mcSeed): number {
  const terms = new Float64Array(13);
  let sum = 0, squares = 0;
  for (let p = 0; p < paths; p++) {
    cycleTerms(12, seed, 1_000_000 + p, terms);
    let annual = 0;
    for (let k = 1; k <= 12; k++) annual += terms[k];
    sum += annual; squares += annual * annual;
  }
  const mean = sum / paths;
  return (squares - paths * mean * mean) / (paths - 1);
}

// ---- Ticker parameters ----

/**
 * Monthly drift, cycle loading and noise scale of a ticker with median return `mu` and volatility `sigma` (fractions p.a.).
 * The cycle takes `CYCLE_SHARE` of the variance at the 12-month horizon: β²·V_A = share·σ², and the ticker's own noise the rest: 12·s² = (1 − share)·σ².
 */
export function tickerModel(mu: number, sigma: number, variance: number = annualCycleVarianceConstant) {
  return { drift: Math.log(1 + mu) / 12, beta: sigma * Math.sqrt(CYCLE_SHARE / variance), noise: sigma * Math.sqrt((1 - CYCLE_SHARE) / 12) };
}

// ---- Simulation ----

/** One ticker to simulate, numbers only. `saving` is the monthly saving in EUR (0 for none), `dividendYield` the annual dividend per unit over the price (0 for none). */
export type McTicker = {
  instrumentId: number;
  price: number; units: number; saving: number; dividendYield: number;
  /** Median return and volatility as fractions p.a. (0.07, 0.18). */
  mu: number; sigma: number;
};
export type McInput = {
  tickers: McTicker[];
  /** Months to simulate: rows run 0..months. */
  months: number;
  /** What was paid in per row 0: the basis `invested` of the tickers simulated. */
  invested: number;
  paths?: number;
  seed?: number;
  /** Turn the market cycles off (tests: with a tiny σ the median then equals the plain growth at μ). */
  cycles?: boolean;
};

export const bandKeys = ["p10", "p25", "p50", "p75", "p90"] as const;
export type BandKey = typeof bandKeys[number];
/** Percentile bands of a value, one entry per row. */
export type Bands = Record<BandKey, Float64Array>;
const bandLevels: Record<BandKey, number> = { p10: 0.1, p25: 0.25, p50: 0.5, p75: 0.75, p90: 0.9 };

export type McResult = {
  months: number; paths: number;
  /** Per simulated ticker, in input order. */
  tickers: { instrumentId: number; bands: Bands }[];
  /** Percentiles of the per-path sum over the simulated tickers. */
  total: Bands;
  /** Median cumulative dividends of the per-path sum. */
  dividendsP50: Float64Array;
  /** Paid in per row: `invested` plus the monthly savings so far. */
  paidIn: Float64Array;
  /** Per row, the share of paths whose total value is below what was paid in. */
  belowPaid: Float64Array;
  /** The end totals of all paths, sorted ascending: `chanceAtLeast` reads the target probability from them. */
  finalTotals: Float64Array;
};

/** Linear-interpolated percentile of an ascending array (the "type 7" definition). */
export function percentile(sorted: ArrayLike<number>, level: number): number {
  const n = sorted.length;
  if (!n) return NaN;
  const position = (n - 1) * level, low = Math.floor(position), high = Math.min(n - 1, low + 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/** The share of end totals that reach `target` (>=). `finalTotals` ascending. */
export function chanceAtLeast(finalTotals: ArrayLike<number>, target: number): number {
  const n = finalTotals.length;
  let low = 0, high = n;
  while (low < high) { const mid = (low + high) >>> 1; if (finalTotals[mid] < target) low = mid + 1; else high = mid; }
  return n ? (n - low) / n : 0;
}

const newBands = (rows: number): Bands => ({ p10: new Float64Array(rows), p25: new Float64Array(rows), p50: new Float64Array(rows), p75: new Float64Array(rows), p90: new Float64Array(rows) });

/** Rearranges a[lo..hi] so a[n] holds the value it would have in sorted order, smaller or equal values before it, larger or equal after it (quickselect, Hoare partition). */
function nth(a: Float64Array, lo: number, hi: number, n: number): void {
  while (hi > lo) {
    const x = a[lo], y = a[(lo + hi) >> 1], z = a[hi];
    const pivot = x < y ? (y < z ? y : x < z ? z : x) : (x < z ? x : y < z ? z : y);
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (n <= j) hi = j; else if (n >= i) lo = i; else return;
  }
}

/** Puts every wanted order statistic (ascending indices `at[from..to]`) of a[lo..hi] in its sorted place, by splitting on the middle one. Cheaper than sorting for a handful of percentiles. */
function multiSelect(a: Float64Array, lo: number, hi: number, at: readonly number[], from: number, to: number): void {
  if (from > to || lo >= hi) return;
  const mid = (from + to) >> 1, n = at[mid];
  nth(a, lo, hi, n);
  multiSelect(a, lo, n - 1, at, from, mid - 1);
  multiSelect(a, n + 1, hi, at, mid + 1, to);
}

/** The order statistics `percentile` reads for the bands: floor and floor+1 of every level, ascending and unique. */
const bandIndices = (paths: number): number[] => {
  const set = new Set<number>();
  for (const key of bandKeys) { const low = Math.floor((paths - 1) * bandLevels[key]); set.add(low); set.add(Math.min(paths - 1, low + 1)); }
  return [...set].sort((a, b) => a - b);
};

/** Rows read per step of `bandSteps`: about 8 ms of work for 2,000 paths. */
const rowsPerStep = 24;

/**
 * Reads the bands of every row of a row-major matrix (row k = entries k*paths .. k*paths+paths-1); the rows are partly reordered in place.
 * A generator so that a caller can pause between batches of rows: each `yield` is the number of rows done, the return value is the bands.
 */
function* bandSteps(matrix: Float64Array, rows: number, paths: number): Generator<number, Bands, undefined> {
  const bands = newBands(rows), at = bandIndices(paths);
  for (let k = 0; k < rows; k++) {
    const row = matrix.subarray(k * paths, (k + 1) * paths);
    multiSelect(row, 0, paths - 1, at, 0, at.length - 1);
    for (const key of bandKeys) bands[key][k] = percentile(row, bandLevels[key]);
    if ((k + 1) % rowsPerStep === 0 && k + 1 < rows) yield k + 1;
  }
  return bands;
}

/** The working arrays and the current ticker's parameters of a simulation run. */
type Run = {
  paths: number; rows: number;
  terms: Float64Array; values: Float64Array; totalValues: Float64Array; totalDividends: Float64Array;
  state: Int32Array; spare: Float64Array; price: Float64Array; units: Float64Array; dividends: Float64Array;
  drift: number; beta: number; noise: number; saving: number; yieldMonth: number;
};

/** Months advanced per step of the simulation (and so per possible pause): a few ms of work for 2,000 paths. */
const monthsPerStep = 12;
/** Smallest progress change that is reported to a callback. */
export const progressStep = 0.02;

/** Advances every path of the current ticker through months k0..k1 (inclusive, consecutive: the normals come in pairs, odd months draw them). */
function advance(run: Run, k0: number, k1: number): void {
  const { paths, terms, values, totalValues, totalDividends, state, spare, price, units, dividends, drift, beta, noise, saving, yieldMonth } = run;
  for (let k = k0; k <= k1; k++) {
    const row = k * paths, odd = (k & 1) === 1;
    for (let p = 0; p < paths; p++) {
      let z: number;
      if (odd) {
        // Draw the pair: the normal now, its twin kept for the next month.
        const at = 4 * p;
        let a = state[at], b = state[at + 1], c = state[at + 2], d = state[at + 3];
        let t = (((a + b) | 0) + d) | 0;
        d = (d + 1) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11); c = (c + t) | 0;
        const u1 = 1 - (t >>> 0) / 4294967296;
        t = (((a + b) | 0) + d) | 0;
        d = (d + 1) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11); c = (c + t) | 0;
        const u2 = (t >>> 0) / 4294967296;
        state[at] = a; state[at + 1] = b; state[at + 2] = c; state[at + 3] = d;
        const radius = Math.sqrt(-2 * Math.log(u1)), angle = 2 * Math.PI * u2;
        spare[p] = radius * Math.sin(angle);
        z = radius * Math.cos(angle);
      } else z = spare[p];
      const grown = price[p] * Math.exp(drift + beta * terms[row + p] + noise * z);
      price[p] = grown;
      dividends[p] += units[p] * grown * yieldMonth;
      if (saving > 0) units[p] += saving / grown;
      const value = units[p] * grown;
      values[row + p] = value; totalValues[row + p] += value; totalDividends[row + p] += dividends[p];
    }
  }
}

/** `bandSteps` with its row counts mapped onto a progress range [from, to]. */
function* bandsWithProgress(matrix: Float64Array, rows: number, paths: number, from: number, to: number): Generator<number, Bands, undefined> {
  const steps = bandSteps(matrix, rows, paths);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    yield from + (to - from) * (step.value / rows);
  }
}

/**
 * The simulation as a sequence of small steps: each `yield` is a progress fraction (0..1, never decreasing) at a point where the caller may pause or report,
 * and the return value is the result. `simulate` runs it to the end; a caller that must keep a page responsive resumes it in time slices.
 * Pausing and reporting never change a number: the same input gives the same result however the steps are driven.
 */
export function* simulationSteps(input: McInput): Generator<number, McResult, undefined> {
  const paths = input.paths ?? mcPaths, seed = input.seed ?? mcSeed, rows = input.months + 1, K = input.months;
  // Row-major matrices (row k = entries k*paths + p) keep the hot loop on contiguous memory: for each month, every path in turn.
  const run: Run = {
    paths, rows, terms: new Float64Array(rows * paths), values: new Float64Array(rows * paths), totalValues: new Float64Array(rows * paths), totalDividends: new Float64Array(rows * paths),
    state: new Int32Array(4 * paths), spare: new Float64Array(paths), price: new Float64Array(paths), units: new Float64Array(paths), dividends: new Float64Array(paths),
    drift: 0, beta: 0, noise: 0, saving: 0, yieldMonth: 0,
  };
  const { terms, values, totalValues, totalDividends, state, price, units, dividends } = run;
  // Progress is the estimated share of the work: 3 % for the cycle timelines, 92 % shared by the tickers (85 % months, 15 % bands each), 5 % for the totals (1.5 % paid-in and dividends, 3.5 % bands).
  const setup = 0.03, tickerShare = 0.92, count = Math.max(1, input.tickers.length);
  if (input.cycles !== false) {
    const one = new Float64Array(rows);
    for (let p = 0; p < paths; p++) {
      cycleTerms(K, seed, p, one);
      for (let k = 1; k <= K; k++) terms[k * paths + p] = one[k];
      if ((p + 1) % 25 === 0) yield setup * ((p + 1) / paths);
    }
  }
  yield setup;
  const tickers: McResult["tickers"] = [];
  let done = 0;
  for (const ticker of input.tickers) {
    const model = tickerModel(ticker.mu, ticker.sigma);
    run.drift = model.drift; run.beta = model.beta; run.noise = model.noise; run.saving = ticker.saving; run.yieldMonth = ticker.dividendYield / 12;
    for (let p = 0; p < paths; p++) { sfcInit(seed, p, ticker.instrumentId, state, 4 * p); price[p] = ticker.price; units[p] = ticker.units; dividends[p] = 0; values[p] = ticker.units * ticker.price; totalValues[p] += values[p]; }
    const base = setup + tickerShare * done / count, span = tickerShare / count;
    for (let k = 1; k <= K; k += monthsPerStep) {
      const last = Math.min(K, k + monthsPerStep - 1);
      advance(run, k, last);
      yield base + span * 0.85 * (last / K);
    }
    tickers.push({ instrumentId: ticker.instrumentId, bands: yield* bandsWithProgress(values, rows, paths, base + span * 0.85, base + span) });
    done++;
    yield setup + tickerShare * done / count;
  }
  const monthlySaving = input.tickers.reduce((sum, ticker) => sum + ticker.saving, 0);
  const paidIn = new Float64Array(rows), belowPaid = new Float64Array(rows), dividendsP50 = new Float64Array(rows);
  const middle = Math.floor((paths - 1) * 0.5), middles = [middle, Math.min(paths - 1, middle + 1)];
  const final = setup + tickerShare;
  for (let k = 0; k < rows; k++) {
    paidIn[k] = input.invested + monthlySaving * k;
    let below = 0;
    for (let p = 0; p < paths; p++) if (totalValues[k * paths + p] < paidIn[k]) below++;
    belowPaid[k] = below / paths;
    const row = totalDividends.subarray(k * paths, (k + 1) * paths);
    multiSelect(row, 0, paths - 1, middles, 0, 1);
    dividendsP50[k] = percentile(row, 0.5);
    if ((k + 1) % 12 === 0) yield final + 0.015 * ((k + 1) / rows);
  }
  const finalTotals = Float64Array.from(totalValues.subarray(K * paths, (K + 1) * paths)).sort();
  yield final + 0.015;
  const total = yield* bandsWithProgress(totalValues, rows, paths, final + 0.015, final + 0.05);
  return { months: K, paths, tickers, total, dividendsP50, paidIn, belowPaid, finalTotals };
}

/**
 * Simulates every ticker over `paths` paths. The regime timeline of a path is keyed by (seed, path), each ticker's noise by (seed, path, instrumentId):
 * adding or hiding a ticker never changes another ticker's paths. The total is summed path by path, then read as percentiles.
 * Monthly log return r = ln(1+μ)/12 + β·c + s·ε, price × exp(r); savings buy units at that path's price; dividends are paid monthly at today's yield on the path's price, as `project` does.
 * `onProgress` (optional) gets the progress fraction each time it has grown by `progressStep`, and 1 when the run is complete; it never changes the result.
 */
export function simulate(input: McInput, onProgress?: (fraction: number) => void): McResult {
  const steps = simulationSteps(input);
  let reported = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) {
      // The last step is a little short of the end; a finished run always reports 1.
      if (onProgress && reported < 1) onProgress(1);
      return step.value;
    }
    if (onProgress && step.value - reported >= progressStep) { reported = step.value; onProgress(step.value); }
  }
}

// ---- Parameter helpers (percent strings from/to the settings) ----

/** The simulation's fractions from percent strings ("6.85" → 0.0685). Floats on purpose: this is statistics. */
export const percentToFraction = (percent: string): number => Number(percent) / 100;
