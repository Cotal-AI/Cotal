/**
 * The rig the damaged-update-record suites share: a private cell, a real `cotal daemon serve` child held
 * by its handle, and typed reads of `cotal daemon status --json`.
 *
 * A cell holds its own Cotal home, user home, temp directory and working directory under one temp root,
 * drops every `COTAL_` name the cell does not set, turns telemetry and the registry check off, and puts a stub
 * `npm` that always fails first on PATH, so nothing reaches the network even if a check runs.
 *
 * One cell serves every arm of a suite, one arm after another. Each arm stops its daemon and removes the
 * records it planted before the next starts. Nothing a child prints is kept or shown: stdout is read for
 * the ready line only, stderr is discarded, and the suites print closed labels.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { daemonPaths } from "../daemon/endpoint.js";

const COTAL = join(fileURLToPath(new URL("../..", import.meta.url)), "bin", "dist", "cotal.js");
const SERVE_READY_MS = 60_000;
/** The updater ticks every 30 s from when it starts. The reads land after the first, second and third tick, so
 *  a record that moves the next attempt on each tick shows as an advance, and a tick that is late shows in
 *  a later read instead of passing for no advance. */
const READ_AT_MS = [40_000, 75_000, 105_000] as const;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const yn = (value: boolean): "yes" | "no" => (value ? "yes" : "no");

export interface Cell {
  readonly root: string;
  readonly cotalHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly children: Set<ChildProcess>;
}

/** Set `values` in `env`, replacing a name that differs only in case: Windows spells `Path` and a second
 *  `PATH` entry would make process creation fail. */
function withNames(env: NodeJS.ProcessEnv, values: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of Object.entries(values)) {
    for (const key of Object.keys(out)) if (key.toLowerCase() === name.toLowerCase()) delete out[key];
    out[name] = value;
  }
  return out;
}

const valueOf = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

export function openCell(): Cell {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "native-records-"));
  const make = (name: string): string => {
    const dir = join(root, name);
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  const cotalHome = make("cotal-home"), user = make("user"), temp = make("tmp"), cwd = make("cwd"), bin = make("bin");
  if (process.platform === "win32") writeFileSync(join(bin, "npm.cmd"), "@exit /b 1\r\n");
  else writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const env = withNames(base, {
    PATH: `${bin}${delimiter}${valueOf(base, "PATH") ?? ""}`,
    COTAL_HOME: cotalHome, HOME: user, USERPROFILE: user, TMPDIR: temp, TEMP: temp, TMP: temp,
    COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1", NO_COLOR: "1",
  });
  return { root, cotalHome, cwd, env, children: new Set() };
}

/** Write a record the way the product does, private to this user, so a read refuses it for its content and not its mode. */
export const plant = (cell: Cell, name: string, text: string): void => writeSecretFileAtomic(join(cell.cotalHome, name), text);

/** A planted record is gone or no longer holds what was planted: the daemon acted on it, which only a tick that ran can do.
 *  Compared in memory and never printed. */
export const touched = (cell: Cell, files: Record<string, string>): boolean =>
  Object.entries(files).some(([name, text]) => {
    try { return readFileSync(join(cell.cotalHome, name), "utf8") !== text; } catch { return true; }
  });

/** Remove the records an arm planted, so the next arm starts from the same home. */
export const unplant = (cell: Cell, ...names: string[]): void => {
  for (const name of names) rmSync(join(cell.cotalHome, name), { force: true });
};

/** A valid attempt record whose next check is ten minutes out, so no arm starts an update and only a record
 *  that rewrites it moves it. */
export const seedAttempt = (cell: Cell): void =>
  plant(cell, "update-attempt.json", `${JSON.stringify({ failures: 0, result: "not checked", next: Date.now() + 600_000 })}\n`);

const exited = (child: ChildProcess): Promise<void> =>
  child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once("exit", () => resolve()));

/** Stop a child and wait for it to be gone, so the temp root can be removed. */
export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    if (!await Promise.race([exited(child).then(() => true), sleep(10_000).then(() => false)])) child.kill("SIGKILL");
  }
  await exited(child);
}

export type StartState = "ready" | "exited" | "silent";

export async function startServe(cell: Cell, extra: readonly string[]): Promise<{ child: ChildProcess; state: StartState }> {
  const child = spawn(process.execPath, [COTAL, "daemon", "serve", ...extra], { cwd: cell.cwd, env: cell.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  cell.children.add(child);
  child.once("exit", () => cell.children.delete(child));
  child.stderr!.resume();
  let seen = "";
  const state = await new Promise<StartState>((resolve) => {
    const timer = setTimeout(() => resolve("silent"), SERVE_READY_MS);
    const done = (value: StartState): void => { clearTimeout(timer); resolve(value); };
    child.stdout!.on("data", (chunk: Buffer) => {
      seen = (seen + chunk.toString("utf8")).slice(-4096);
      if (seen.includes("daemon ready at ")) done("ready");
    });
    child.once("exit", () => done("exited"));
    child.once("error", () => done("exited"));
  });
  return { child, state };
}

export interface UpdateRead {
  readonly automatic: boolean;
  /** Milliseconds since the epoch, absent when status reports no next attempt. */
  readonly nextAttempt: number | undefined;
  readonly lastResult: string;
}

/** One `cotal daemon status --json`, reduced to the typed fields of its update block, or undefined when it did not answer in that shape. */
export async function readUpdate(cell: Cell, extra: readonly string[]): Promise<UpdateRead | undefined> {
  const child = spawn(process.execPath, [COTAL, "daemon", "status", "--json", ...extra], { cwd: cell.cwd, env: cell.env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  cell.children.add(child);
  let out = "";
  child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  await new Promise<void>((resolve) => { child.once("close", () => resolve()); child.once("error", () => resolve()); });
  clearTimeout(timer);
  cell.children.delete(child);
  let doc: unknown;
  try { doc = JSON.parse(out.trim().split(/\r?\n/).pop() ?? ""); } catch { return undefined; }
  const update = (doc as { result?: { update?: Record<string, unknown> } } | null)?.result?.update;
  if (!update || typeof update.automatic !== "boolean" || typeof update.lastResult !== "string") return undefined;
  const next = typeof update.nextAttempt === "string" ? Date.parse(update.nextAttempt) : undefined;
  if (typeof update.nextAttempt === "string" && (next === undefined || Number.isNaN(next))) return undefined;
  return { automatic: update.automatic, nextAttempt: next, lastResult: update.lastResult };
}

export interface Observation {
  readonly start: StartState;
  readonly reads: readonly UpdateRead[];
}
export type Read = Observation;

/** A ready daemon and every read answered. */
export const complete = (o: Observation): boolean => o.start === "ready" && o.reads.length === READ_AT_MS.length;
const nexts = (o: Read): number[] => o.reads.flatMap((r) => (r.nextAttempt === undefined ? [] : [r.nextAttempt]));
/** The next attempt moved later between two reads: something rewrote it on a tick. */
export const slides = (o: Read): boolean => nexts(o).some((value, i, all) => i > 0 && value > all[i - 1]!);
/** Status reports no next attempt at any read, which is how it shows a pause. */
export const absent = (o: Read): boolean => nexts(o).length === 0;
/** Status reports a next attempt at every read. */
export const hasNext = (o: Read): boolean => nexts(o).length === o.reads.length;

/** Hold a real `cotal daemon serve`, optionally change the home once it is ready, wait out two ticks, read status twice, and stop it. */
export async function observeArm(cell: Cell, extra: readonly string[], whileRunning?: () => void): Promise<Observation> {
  const started = await startServe(cell, extra);
  try {
    if (started.state !== "ready") return { start: started.state, reads: [] };
    const readyAt = Date.now();
    whileRunning?.();
    const reads: UpdateRead[] = [];
    for (const at of READ_AT_MS) {
      await sleep(Math.max(0, readyAt + at - Date.now()));
      const read = await readUpdate(cell, extra);
      if (read) reads.push(read);
    }
    return { start: "ready", reads };
  } finally {
    await stop(started.child);
  }
}

/** The closed label printed for an arm: booleans only, never a path, a value or a message. */
export const label = (arm: string, o: Observation, control?: Read): string =>
  complete(o)
    ? `${arm}: ready=yes, next-advances=${yn(slides(o))}, next-absent=${yn(absent(o))}${control ? `, reason-differs-from-control=${yn(reasonDiffers(o, control))}` : ""}`
    : `${arm}: ready=${yn(o.start === "ready")}, reads=${o.reads.length}`;

/** The last reason status gave differs from the control's. Compared, printed as a label, and never graded. */
const reasonDiffers = (o: Read, control: Read): boolean => o.reads.at(-1)?.lastResult !== control.reads.at(-1)?.lastResult;

/** Why an arm that grades "the next attempt does not slide" is NOT REACHED rather than a pass: it showed no
 *  slide across all the reads and left its record as planted, so no tick is shown to have acted on it. */
export const NO_TICK_REASON = "no advance across three reads and the record untouched, so no tick is shown to have run";

/** The folder the daemon's socket lives in, which the product fixes and a private Cotal home does not move. */
export interface SocketFolder { readonly path: string; readonly existed: boolean }

/** Record before the run whether the folder is already there. Never creates it. */
export function noteSocketFolder(env: NodeJS.ProcessEnv): SocketFolder | undefined {
  try {
    const dir = daemonPaths(env, join(realpathSync(tmpdir()), "unused")).dir;
    return dir === undefined ? undefined : { path: dir, existed: existsSync(dir) };
  } catch {
    return undefined;
  }
}

/** Remove the folder after the run only when this run created it and it is empty. Returns the closed
 *  line to print: nothing was left, or a fixed leftover line. */
export function releaseSocketFolder(folder: SocketFolder | undefined): "left-none" | "left-existing" | "left-not-empty" | "unknown" {
  if (!folder) return "unknown";
  if (folder.existed) return "left-existing";
  if (!existsSync(folder.path)) return "left-none";
  try {
    if (readdirSync(folder.path).length > 0) return "left-not-empty";
    rmdirSync(folder.path);
    return "left-none";
  } catch {
    return "left-not-empty";
  }
}

export async function closeCell(cell: Cell): Promise<void> {
  for (const child of [...cell.children]) await stop(child);
  rmSync(cell.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
