// Web Worker entry: runs one Monte Carlo simulation off the main thread. The maths is `simulate` in monte-carlo.ts; this file is only the message wrapper.
// Messages out: { id, progress } (a fraction 0..1, every ~2 %), then { id, result } or { id, error }.
import { simulate, type McInput } from "./monte-carlo";

type Scope = { onmessage: ((event: MessageEvent<{ id: number; input: McInput }>) => void) | null; postMessage: (message: unknown) => void };
const scope = self as unknown as Scope;

scope.onmessage = event => {
  const { id, input } = event.data;
  try {
    scope.postMessage({ id, result: simulate(input, progress => scope.postMessage({ id, progress })) });
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : "Simulation failed" });
  }
};
