/**
 * The manager half of the herdr e2e (herdr-e2e-live.smoke.ts).
 *
 * Runs a REAL Manager on the herdr runtime in its OWN process, starts one real agent, prints a
 * single JSON line describing what it created, then idles until killed.
 *
 * It has to be a separate process because the claim under test is "agents survive the manager
 * going away". That is only provable by killing a manager — which an in-process Manager cannot do
 * to itself, and which asserting on the process tree does NOT establish: herdr's server is spawned
 * `detached`, so it is a child of the manager until the manager exits and then reparents to init.
 * Ancestry at time T says nothing about what happens at time T+1. Only SIGKILL does.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registry } from "@cotal-ai/core";
import { Manager } from "@cotal-ai/manager";
import * as herdr from "../../extensions/herdr/src/driver.js";
import "../../extensions/herdr/src/runtime.js"; // self-registers runtime/herdr
import "@cotal-ai/connector-opencode"; // self-registers connector/opencode

const e = process.env;
const SPACE = e.HE2E_SPACE;
const SERVERS = e.HE2E_SERVERS;
const workspaceRoot = e.HE2E_WORKSPACE;
const STUB = e.HE2E_STUB;
const CANARY = e.HE2E_CANARY;
const HERDR_SESSION = `cotal-${SPACE}`;

const envFor = (o) => ({
  COTAL_SPACE: o.space,
  COTAL_SERVERS: String(o.servers ?? SERVERS),
  COTAL_CREDS: String(o.creds),
  COTAL_ID: String(o.id),
  COTAL_NAME: o.name,
  PATH: e.PATH ?? "",
  COTAL_CONTROL_KEY: CANARY,
  ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}),
});
registry.register({
  kind: "connector",
  name: "herdr-e2e",
  requires: ["node"],
  buildLaunch: (o) => ({ command: process.execPath, args: [STUB], env: envFor(o) }),
});

// With HE2E_TAKE_BACK, the names of the agents, it is the manager after the one that was killed. It starts nothing and runs
// on the built-in runtime, so what it has of the agents comes from their records alone. SIGUSR2 then ends them through
// their handles.
const successor = e.HE2E_TAKE_BACK?.split(",");
const referenceOf = (name) => mgr.agents.get(name)?.handle.reference?.id ?? "";
const mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: successor ? "pty" : "herdr", workspaceRoot });
await mgr.start();
if (successor) {
  for (const until = Date.now() + 60_000; !successor.every((name) => mgr.agents.get(name)) && Date.now() < until;) await new Promise((r) => setTimeout(r, 200));
  const taken = mgr.agents.get("hagent"), handles = successor.map((name) => mgr.agents.get(name)?.handle);
  process.on("SIGUSR2", () => { for (const handle of handles) handle?.stop({ graceful: false }); });
  console.log(`HE2E_READY ${JSON.stringify({ managerPid: process.pid, lifecycleUid: taken?.lifecycleUid ?? "", status: taken?.handle.status() ?? "", reference: referenceOf("hagent"), hosted: referenceOf("oagent") })}`);
  await new Promise(() => {});
}
const started = await mgr.startAgent({ name: "hagent", agent: "herdr-e2e", cwd: workspaceRoot, events: false });
if (!started.ok) {
  console.error(started.error);
  process.exit(1);
}

// The lifecycle uid is what names the creds file on disk; read it off the managed agent while it
// is still managed. The e2e greps that real credential against herdr's records.
const lifecycleUid = mgr.agents?.get?.("hagent")?.lifecycleUid ?? "";
const panes = herdr.run(HERDR_SESSION, ["pane", "list"]).panes ?? [];
const pane = panes[0];
// Via the driver's platform-aware matcher, NOT a hand-rolled `argv0` read: Linux omits `argv0`
// from process-info entirely, so reading it directly reports no pid on Linux — and a survival
// check on pid 0 proves nothing while still printing green.
const panePid = pane ? herdr.foregroundPid(HERDR_SESSION, pane.pane_id, process.execPath) : undefined;
// The pane runs Cotal's launcher and the agent is its child. Both are Node, so the agent is the one that runs the stub.
const agentPid = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).split("\n")
  .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
  .find((row) => row?.[3].includes(STUB) && [row[1], row[2]].includes(String(panePid)))?.[1];

// An agent whose program starts others: Cotal's OpenCode host with its server and its terminal page.
if (e.COTAL_OPENCODE_BIN) {
  const hosted = await mgr.startAgent({ name: "oagent", agent: "opencode", cwd: workspaceRoot, events: false });
  if (!hosted.ok) {
    console.error(hosted.error);
    process.exit(1);
  }
}

console.log(`HE2E_READY ${JSON.stringify({
  hosted: referenceOf("oagent"),
  ok: started?.ok === true,
  detail: started?.ok === true ? "" : JSON.stringify(started),
  id: started?.data?.id ?? "",
  lifecycleUid,
  managerPid: process.pid,
  paneId: pane?.pane_id ?? "",
  terminalId: pane?.terminal_id ?? "",
  agentPid: Number(agentPid ?? 0),
})}`);

// Idle. The parent SIGKILLs this process to test survival — deliberately NO shutdown hook, because
// a graceful teardown would tear the agent down and defeat the whole point.
setInterval(() => {}, 1 << 30);
