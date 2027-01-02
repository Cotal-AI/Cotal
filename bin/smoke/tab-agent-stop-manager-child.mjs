/**
 * The manager half of tab-agent-stop.smoke.ts: a real Manager in a process of its own, so that the suite can kill it.
 *
 * With TAS_START it runs on the Orca runtime and starts that one agent. Without it, it is the manager after one that
 * ended: it runs on the built-in runtime and starts nothing. SIGUSR2 stops it as `cotal down --with-agents` does.
 */
import { registry } from "@cotal-ai/core";
import { Manager } from "@cotal-ai/manager";
import "../../extensions/orca/src/runtime.js"; // self-registers runtime/orca

const e = process.env, name = e.TAS_START;
/** Loaded before the agent's own code, so that SIGTERM and the end of its terminal don't end it. It says when it was asked. */
const stubborn = `import { writeFileSync } from "node:fs";
const on = process.on.bind(process);
for (const out of [process.stdout, process.stderr]) out.on("error", () => {});
on("SIGHUP", () => {});
on("SIGTERM", () => writeFileSync(${JSON.stringify(e.TAS_ASKED ?? "")}, ""));
process.on = (event, hook) => event === "SIGTERM" ? process : on(event, hook);`;
registry.register({
  kind: "connector",
  name: "tab-agent-stop",
  requires: ["node"],
  buildLaunch: (o) => ({
    command: process.execPath,
    args: [...(e.TAS_ASKED ? ["--import", `data:text/javascript,${encodeURIComponent(stubborn)}`] : []), e.TAS_STUB],
    env: {
      PATH: e.PATH ?? "", COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? e.TAS_SERVERS), COTAL_CREDS: String(o.creds),
      COTAL_ID: String(o.id), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
    },
  }),
});

const manager = new Manager({
  space: e.TAS_SPACE, servers: e.TAS_SERVERS, runtime: name ? "orca" : "pty", workspaceRoot: e.TAS_ROOT, consolePort: 0,
  ...(e.TAS_BOUND ? { preserveStopTimeoutMs: Number(e.TAS_BOUND) } : {}),
});
await manager.start();
if (name) {
  const started = await manager.startAgent({ name, agent: "tab-agent-stop", cwd: e.TAS_ROOT, events: false });
  if (!started.ok) {
    console.error(started.error);
    process.exit(1);
  }
}
process.on("SIGUSR2", () => {
  const say = (error) => { console.log(`TAS_STOPPED ${JSON.stringify({ error })}`); process.exit(0); };
  manager.stop({ withAgents: true }).then(() => say(), (error) => say(String(error?.message ?? error)));
});
console.log(`TAS_READY ${JSON.stringify({ managerPid: process.pid, reference: name ? manager.agents.get(name)?.handle.reference?.id : undefined })}`);
setInterval(() => {}, 1 << 30);
