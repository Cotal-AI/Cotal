import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { registry, type Connector } from "@cotal-ai/core";
import { resolveExecutionConnector } from "../src/execution-connector.js";
import { createRuntime, type ExecutionRuntime } from "../src/runtime/index.js";
import { observeSeat } from "../src/runtime/seat-observation.js";

const connector: Connector = {
  kind: "connector", name: "execution-boundary-smoke",
  buildLaunch(opts) {
    if (opts.validateOnly && opts.resume === "missing") throw new Error("saved session missing");
    return { command: process.execPath, args: ["-e", 'process.stdin.setRawMode(true); process.stdout.write("READY\\n"); process.stdin.on("data", bytes => process.stdout.write(bytes));'] };
  },
  listModels: async () => ({ models: [{ id: "model", isDefault: true }] }),
  sessions: { list: async () => ({ supported: false, reason: "fixture has no saved sessions" }) },
};
registry.register(connector);
const local = await resolveExecutionConnector(connector.name, false, "0.0.0");
assert.equal(local, connector);
const opts = { space: "execution-boundary", name: "seat", validateOnly: true };
assert.throws(() => local.buildLaunch({ ...opts, resume: "missing" }), /saved session missing/);
assert.deepEqual(await local.listModels?.(), { models: [{ id: "model", isDefault: true }] });
assert.deepEqual(await local.sessions?.list({ cwd: process.cwd() }), { supported: false, reason: "fixture has no saved sessions" });

if (process.platform !== "linux") process.exit(0);
const runtime: ExecutionRuntime = createRuntime("pty", "cotal-execution-boundary");
const spec = local.buildLaunch({ ...opts, validateOnly: false });
const handle = await runtime.spawn("seat", spec, process.cwd());
const terminal = handle.attach();
let bytes = "";
let changed: (() => void) | undefined;
const unlisten = terminal.onData(data => { bytes += data; changed?.(); });
const output = async (test: () => boolean) => {
  const events = new EventEmitter();
  changed = () => { if (test()) events.emit("ready"); };
  try { if (!test()) await once(events, "ready", { signal: AbortSignal.timeout(10_000) }); }
  finally { changed = undefined; }
};
try {
  assert.equal(observeSeat(handle).status, "running");
  assert.ok(observeSeat(handle).pid);
  await output(() => bytes.includes("READY"));
  terminal.write("first");
  terminal.write("second");
  await output(() => bytes.includes("firstsecond"));
  assert.match((await terminal.backlog()).toString(), /firstsecond/);
  const exited = new Promise<void>(resolve => { terminal.onExit(resolve); });
  handle.stop({ graceful: false });
  await handle.waitForExit?.();
  await exited;
  assert.equal(observeSeat(handle).status, "exited");
  console.log("PASS local execution boundary: launch validation, catalog, sessions, PTY spawn, ordered attach input/output, stop and exit");
} finally {
  unlisten();
  if (handle.status() === "running") handle.stop({ graceful: false });
  await handle.waitForExit?.();
}
