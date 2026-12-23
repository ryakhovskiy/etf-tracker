// Runs a simulation in a Web Worker, or on the main thread (in time slices that yield, so the page stays responsive) when Workers are unavailable or fail to start.
import { progressStep, simulationSteps, type McInput, type McResult } from "./monte-carlo";

export type McJob = { promise: Promise<McResult>; /** Stops the work; the promise then never settles and no more progress is reported. */ cancel: () => void };
/** Gets the progress fraction (0..1): at most every ~2 %, never going backwards (also not across a worker-to-main-thread fallback), and 1 when a run completes. */
export type McProgress = (fraction: number) => void;

let jobId = 0;
/** How long the main-thread fallback works before it lets the page breathe. */
const sliceMs = 12;

/** Wraps a callback so it only ever sees increasing values: a fallback that restarts the same job from 0 stays silent until it passes what the worker had reported. */
function monotonic(onProgress?: McProgress): { emit: McProgress; finish: () => void } {
  let highest = -1;
  const emit: McProgress = fraction => { if (onProgress && fraction > highest) { highest = fraction; onProgress(fraction); } };
  return { emit, finish: () => emit(1) };
}

function runOnMainThread(input: McInput, onProgress?: McProgress): McJob {
  let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
  const steps = simulationSteps(input);
  let reported = 0;
  const promise = new Promise<McResult>((resolve, reject) => {
    const slice = () => {
      if (cancelled) return;
      const started = Date.now();
      try {
        for (;;) {
          const step = steps.next();
          // A callback may cancel the job: check right after every one, so a cancelled run reports nothing more and never resolves.
          if (step.done) {
            onProgress?.(1);
            if (!cancelled) resolve(step.value);
            return;
          }
          if (onProgress && step.value - reported >= progressStep) {
            reported = step.value;
            onProgress(step.value);
            if (cancelled) return;
          }
          if (Date.now() - started >= sliceMs) break;
        }
      } catch (error) { reject(error); return; }
      timer = setTimeout(slice, 0);
    };
    // A macrotask first, so the "Simulating…" state paints before any work.
    timer = setTimeout(slice, 20);
  });
  return { promise, cancel: () => { cancelled = true; if (timer) clearTimeout(timer); } };
}

/** Starts a simulation. A fresh worker per job, so cancelling really stops the computation. */
export function runSimulation(input: McInput, callback?: McProgress): McJob {
  const { emit: onProgress, finish } = monotonic(callback);
  if (typeof Worker === "undefined") return runOnMainThread(input, onProgress);
  let worker: Worker;
  try {
    worker = new Worker(new URL("./monte-carlo-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return runOnMainThread(input, onProgress);
  }
  const id = ++jobId;
  let fallback: McJob | null = null, done = false, cancelled = false;
  const promise = new Promise<McResult>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<{ id: number; progress?: number; result?: McResult; error?: string }>) => {
      if (event.data.id !== id || done) return;
      if (event.data.progress !== undefined) { onProgress(event.data.progress); return; }
      done = true; worker.terminate();
      if (event.data.result) { finish(); if (!cancelled) resolve(event.data.result); } else if (!cancelled) reject(new Error(event.data.error ?? "Simulation failed"));
    };
    // A worker that cannot load (blocked, unsupported module workers) falls back to the main thread.
    worker.onerror = event => {
      if (done) return;
      done = true; event.preventDefault?.(); worker.terminate();
      fallback = runOnMainThread(input, onProgress);
      fallback.promise.then(resolve, reject);
    };
    worker.postMessage({ id, input });
  });
  return { promise, cancel: () => { cancelled = true; done = true; worker.terminate(); fallback?.cancel(); } };
}
