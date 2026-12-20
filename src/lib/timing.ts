import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request timings, reported in a Server-Timing header so the load test
 * can tell server time from network and client time.
 *   pool = waiting for a connection from this instance's pool
 *   db   = time spent in SQL, pool wait included
 *   app  = whole handler
 */
interface Timings {
  dbMs: number;
  poolMs: number;
}
const store = new AsyncLocalStorage<Timings>();

export function withTimings<T>(fn: () => Promise<T>): Promise<T> {
  return store.run({ dbMs: 0, poolMs: 0 }, fn);
}

export async function timeDb<T>(fn: () => Promise<T>): Promise<T> {
  const t = store.getStore();
  const started = performance.now();
  try {
    return await fn();
  } finally {
    if (t) t.dbMs += performance.now() - started;
  }
}

/** Records time spent waiting for a pooled connection (part of db time). */
export function addPoolWait(ms: number) {
  const t = store.getStore();
  if (t) t.poolMs += ms;
}

export function serverTiming(appMs: number): string {
  const t = store.getStore();
  return `pool;dur=${(t?.poolMs ?? 0).toFixed(1)}, db;dur=${(t?.dbMs ?? 0).toFixed(1)}, app;dur=${appMs.toFixed(1)}`;
}
