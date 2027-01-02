/** Private runtime copies for the suites about them, made by the built retention worker from a made-up package. */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { retainedManagerNode } from "../daemon/manager-runtime-node.js";

const identity = new URL("../../packages/workspace/dist/execution-identity.js", import.meta.url).href;

/** Has the shipped program make a copy for a service or for a Manager, and returns what it starts from. */
export async function retain(home: string, source: string, service: boolean, preload?: string, appVersion?: string): Promise<string> {
  const worker = new Worker(new URL("../dist/daemon/manager-runtime-worker.js", import.meta.url), {
    execArgv: preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : [],
    workerData: { home, source, logicalEntry: join(source, "dist", "cotal.js"), ...(service ? { daemonRuntimeNode: process.execPath } : {}), ...(appVersion ? { appVersion } : {}) },
  });
  const [launcher] = await once(worker, "message") as [string];
  return launcher;
}

/** Every file of a copy with its inode, mode, change time and content. */
export function files(copy: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      const info = lstatSync(path);
      found[relative(copy, path)] = [info.ino, info.mode.toString(8), info.nlink, info.mtimeMs, info.ctimeMs, createHash("sha256").update(readFileSync(path)).digest("hex")].join(" ");
    }
  };
  walk(copy);
  return found;
}

/** A made-up installed package. `desktop` makes it the one of an app. */
export function packageIn(root: string, name: string, desktop: boolean): string {
  const source = join(root, name);
  for (const folder of ["dist", "lib"]) mkdirSync(join(source, folder), { recursive: true, mode: 0o755 });
  const write = (path: string, text: string) => { writeFileSync(join(source, path), text); chmodSync(join(source, path), 0o644); };
  write("package.json", JSON.stringify({ name: "cotal-ai", version: "1.0.0", type: "module", bin: { cotal: "./dist/cotal.js" } }));
  write("dist/cotal.js", "");
  write("dist/cotal-program.js", `import { executionIdentity } from ${JSON.stringify(identity)};
import { version } from "../lib/version.js";
const running = executionIdentity();
console.log(version, running.hostedManagerHome ? "Manager" : running.daemonRuntimeHome ? "service" : "neither");
if (process.argv.includes("--wait")) process.stdin.once("data", async () => { console.log((await import("../lib/later.js")).later); process.exit(0); });
if (process.argv.includes("--starts")) {
  // As a Manager starts an agent: a program from elsewhere that gets this copy's path in its environment and goes on after this one has ended.
  process.env.AGENT_NODE = process.execPath;
  const child = (await import("node:child_process")).spawn(process.argv.at(-1), ["-e", "setInterval(() => {}, 1e9)"], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  console.log(child.pid);
}
`);
  write("lib/version.js", `export const version = "first";\n`);
  write("lib/later.js", `export const later = "first, loaded later";\n`);
  if (desktop) write("desktop-runtime.json", "{}");
  return source;
}

export const node = (launcher: string) => retainedManagerNode(dirname(launcher));

export function prints(launcher: string, ...args: string[]): string {
  const child = spawnSync(node(launcher), [launcher, ...args], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}

/** A service or Manager that keeps running from its copy until it is asked to load another file of it. */
export async function start(launcher: string): Promise<{ child: ChildProcess; load: () => Promise<string[]> }> {
  const child = spawn(node(launcher), [launcher, "--wait"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true }), lines: string[] = [];
  child.stdout!.setEncoding("utf8").on("data", (text: string) => { lines.push(text.trim()); });
  await once(child.stdout!, "data");
  return { child, load: async () => { child.stdin!.write("load\n"); const [code] = await once(child, "close"); assert.equal(code, 0); return lines; } };
}
