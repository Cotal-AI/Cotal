import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

const phase = new AsyncLocalStorage<{ label: string; until: number }>();

export function rollbackWait(ms: number, label?: string): number {
  const active = phase.getStore();
  if (!active && !label) return ms;
  const remaining = active ? Math.floor(active.until - performance.now()) : ms;
  assert.ok(remaining > 0, `rollback phase not measured: ${active?.label ?? label}`);
  return Math.min(ms, remaining);
}

export async function rollbackPhase<T>(label: string, seconds: number, work: () => T | Promise<T>): Promise<T> {
  const until = performance.now() + rollbackWait(seconds * 1000, label);
  return await phase.run({ label, until }, async () => {
    const value = await work();
    rollbackWait(1);
    return value;
  });
}
