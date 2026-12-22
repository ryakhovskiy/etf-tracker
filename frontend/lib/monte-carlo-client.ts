// Runs a simulation in a Web Worker, or on the main thread when Workers are unavailable (or fail to start).
import { simulate, type McInput, type McResult } from "./monte-carlo";

export type McJob = { promise: Promise<McResult>; /** Stops the work; the promise then never settles. */ cancel: () => void };

let jobId = 0;

function runOnMainThread(input: McInput): McJob {
  let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
  // A macrotask first, so the "Simulating…" state paints before the page blocks.
  const promise = new Promise<McResult>((resolve, reject) => {
    timer = setTimeout(() => {
      if (cancelled) return;
      try { resolve(simulate(input)); } catch (error) { reject(error); }
    }, 20);
  });
  return { promise, cancel: () => { cancelled = true; if (timer) clearTimeout(timer); } };
}

/** Starts a simulation. A fresh worker per job, so cancelling really stops the computation. */
export function runSimulation(input: McInput): McJob {
  if (typeof Worker === "undefined") return runOnMainThread(input);
  let worker: Worker;
  try {
    worker = new Worker(new URL("./monte-carlo-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return runOnMainThread(input);
  }
  const id = ++jobId;
  let fallback: McJob | null = null, done = false;
  const promise = new Promise<McResult>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<{ id: number; result?: McResult; error?: string }>) => {
      if (event.data.id !== id) return;
      done = true; worker.terminate();
      if (event.data.result) resolve(event.data.result); else reject(new Error(event.data.error ?? "Simulation failed"));
    };
    // A worker that cannot load (blocked, unsupported module workers) falls back to the main thread.
    worker.onerror = event => {
      if (done) return;
      done = true; event.preventDefault?.(); worker.terminate();
      fallback = runOnMainThread(input);
      fallback.promise.then(resolve, reject);
    };
    worker.postMessage({ id, input });
  });
  return { promise, cancel: () => { done = true; worker.terminate(); fallback?.cancel(); } };
}
