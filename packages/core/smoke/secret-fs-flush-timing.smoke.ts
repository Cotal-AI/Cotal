/**
 * What flushing costs one secret write. Grades nothing: it prints numbers.
 *
 * 200 real writes of a 1 KB record, each as write-to-temp-then-rename, in three modes: no flush, the
 * file flushed before the rename, and the file flushed before it and the folder after it. The modes
 * take turns within each round so they share the disk's state. The scratch folder is made under the
 * current directory, because the system temp folder can be memory-backed and a flush there costs nothing.
 *
 * Run: tsx packages/core/smoke/secret-fs-flush-timing.smoke.ts
 */
import { closeSync, constants, fsyncSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { mkSecretDir, writeSecretFile } from "../src/secret-fs.js";

const WRITES = 200;
const record = `${"x".repeat(1023)}\n`;
const modes = ["no flush", "file flush", "file and folder flush"] as const;
type Mode = (typeof modes)[number];

function flush(path: string, flags: number): void {
  const fd = openSync(path, flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function write(folder: string, mode: Mode, n: number): void {
  const target = join(folder, "record.json");
  const tmp = `${target}.${n}.tmp`;
  writeSecretFile(tmp, record);
  if (mode !== "no flush") flush(tmp, constants.O_RDWR);
  renameSync(tmp, target);
  if (mode === "file and folder flush" && process.platform !== "win32") flush(folder, constants.O_RDONLY);
}

const root = mkdtempSync(join(process.cwd(), ".secret-flush-timing-"));
const samples: Record<Mode, number[]> = { "no flush": [], "file flush": [], "file and folder flush": [] };
try {
  const folders = Object.fromEntries(modes.map((mode, i) => [mode, join(root, `m${i}`)])) as Record<Mode, string>;
  for (const mode of modes) mkSecretDir(folders[mode]);
  for (const mode of modes) write(folders[mode], mode, -1);
  for (let n = 0; n < WRITES; n++) {
    for (const mode of modes) {
      const start = performance.now();
      write(folders[mode], mode, n);
      samples[mode].push(performance.now() - start);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

const at = (sorted: number[], q: number): number => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
console.log(`platform ${process.platform}`);
for (const mode of modes) {
  const sorted = samples[mode].slice().sort((a, b) => a - b);
  const total = sorted.reduce((sum, ms) => sum + ms, 0);
  console.log(`TIMING ${mode}: N=${sorted.length} total_ms=${total.toFixed(1)} median_ms=${at(sorted, 0.5).toFixed(3)} p95_ms=${at(sorted, 0.95).toFixed(3)}`);
}
