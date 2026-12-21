/**
 * Skill-stack threading smoke — proves a persona's `stacks:` reaches the connector's `buildLaunch`
 * and a persona without one reaches it with nothing, driving the real `startAgent` with a fake
 * runtime and a recording connector (the broker-free rig start-overrides.smoke.ts uses).
 *
 * The second half is the "a non-coding agent on the same harness gets none of it" proof at the
 * manager boundary: the same connector, the same harness, two personas, one list and one absent.
 *
 * It also records what the paths with no stack support do, so a later reader does not have to
 * rediscover it: an inline persona's body is literal text, and a manifest launch's spec has no slot.
 * Run: pnpm smoke:stack-launch
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeWirePersona, principalKey, registry, saveAgentFile, DEV_OWNER, type AgentHandle, type Connector, type LaunchOpts, type LaunchSpec, type MeshLaunchAgent } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { resolveSkillStacks } from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";

const { check, finish, passed, failed } = createSuite();
const j = (v: unknown) => JSON.stringify(v);

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-stack-launch-"));
const agentsDir = join(workspaceRoot, ".cotal", "agents");
mkdirSync(agentsDir, { recursive: true });
writeFileSync(join(agentsDir, "coder.md"), "---\nname: coder\nsubscribe: []\nstacks: [coding]\n---\nI write code.\n");
writeFileSync(join(agentsDir, "greeter.md"), "---\nname: greeter\nsubscribe: []\n---\nI greet people.\n");
// What `define-persona` writes: the same compose-then-save the manager's own handler runs, so this
// file is the one a `cotal_persona` call with stacks in its prompt frontmatter leaves behind.
saveAgentFile(join(agentsDir, "defined.md"), composeWirePersona({
  name: "defined", prompt: "---\nsubscribe: []\nstacks: [coding]\n---\nI was defined over the wire.",
}));
process.env.XDG_CONFIG_HOME = join(workspaceRoot, "xdg");

const mgr = new Manager({ space: "smoke", servers: undefined, runtime: "pty", workspaceRoot });
const fakeSession = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
const fakeHandle = (name: string): AgentHandle => ({ name, kind: "fake", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => fakeSession });
(mgr as unknown as { runtime: { kind: string; spawn: (n: string, s: LaunchSpec) => AgentHandle } }).runtime = { kind: "fake", spawn: (name) => fakeHandle(name) };
(mgr as unknown as { ep: object }).ep = {
  ref: () => ({ id: "smoke-mgr" }),
  on: () => {},
  off: () => {},
  waitForPresenceSnapshot: async () => {},
  getRoster: () => [...(mgr as unknown as { agents: Map<string, { id: string; name: string; lifecycleUid: string }> }).agents.values()]
    .map((a) => ({ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name }, status: "idle", lifecycleUid: a.lifecycleUid })),
};

let lastOpts: LaunchOpts | undefined;
const resetOpts = () => { lastOpts = undefined; };
registry.register({
  kind: "connector",
  name: "smoke-stacks",
  requires: ["node"],
  // A seat whose connector can continue its session keeps a restart record, which is what an
  // in-place relaunch starts from. `smoke:manager-supervise-restart` drives that relaunch.
  supportsSessionContinuation: true,
  buildLaunch: (o) => { lastOpts = o; return { command: "true", args: [], env: {} }; },
} as Connector);

// 1 — a coding persona's stacks reach the connector.
{
  resetOpts();
  const reply = await mgr.startAgent({ name: "coder", agent: "smoke-stacks", events: false });
  check("a persona with stacks: [coding] spawns", reply.ok === true, reply);
  check("its launch carries the resolved stack", j(lastOpts?.stacks) === j(resolveSkillStacks("smoke-stacks", ["coding"])), lastOpts?.stacks);
}

// 2 — the same harness, a persona that does not ask: no trace of the bundle.
{
  resetOpts();
  const reply = await mgr.startAgent({ name: "greeter", agent: "smoke-stacks", events: false });
  check("a persona without stacks spawns on the same harness", reply.ok === true, reply);
  check("and its launch carries none", lastOpts?.stacks === undefined, lastOpts?.stacks);
}

// 3 — the persona `define-persona` writes is read back by a later spawn of that name.
{
  resetOpts();
  const reply = await mgr.startAgent({ name: "defined", agent: "smoke-stacks", events: false });
  check("a spawn of a persona defined over the wire reaches buildLaunch with its stacks",
    reply.ok === true && j(lastOpts?.stacks) === j(resolveSkillStacks("smoke-stacks", ["coding"])), { reply, stacks: lastOpts?.stacks });
}

// 4 — the spawn records its launch, and an in-place relaunch resolves the recorded stack names again.
{
  const recorded = (mgr as unknown as { agents: Map<string, { restart?: { opts: LaunchOpts } }> }).agents;
  const coder = [...recorded.values()].find((a) => a.restart?.opts.stacks !== undefined);
  check("the seat's restart record carries the stacks whose names an in-place relaunch resolves again",
    j(coder?.restart?.opts.stacks) === j(resolveSkillStacks("smoke-stacks", ["coding"])), coder?.restart?.opts.stacks);
  const greeter = [...recorded.entries()].find(([name]) => name.startsWith("greeter"))?.[1];
  check("and the seat that asked for none records a launch with none", greeter?.restart !== undefined && greeter.restart.opts.stacks === undefined, greeter?.restart?.opts);
}

// 5 — the two paths with no stack support, recorded so the gap is visible rather than assumed.
{
  resetOpts();
  const inline = await mgr.startAgent({
    name: "inlined", agent: "smoke-stacks", events: false,
    persona: { prompt: "---\nstacks: [coding]\n---\nI look like a file but I am a body.", subscribe: [] },
  });
  check("an inline persona spawns, and its body stays a body", inline.ok === true, inline);
  check("so an inline persona carries no stacks: its record is closed and has no slot for them",
    lastOpts?.stacks === undefined, lastOpts?.stacks);

  resetOpts();
  const resolved: MeshLaunchAgent = {
    name: "manifested", agent: "smoke-stacks", role: "worker", body: "body", events: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], personaPath: join(agentsDir, "coder.md"), hash: "hmanifest",
  };
  const manifest = await mgr.startAgent({ name: "manifested", agent: "smoke-stacks", events: false, config: join(agentsDir, "coder.md"), resolved });
  check("a manifest launch spawns", manifest.ok === true, manifest);
  check("and carries no stacks: the launch spec is the authority there and names none",
    lastOpts?.stacks === undefined, lastOpts?.stacks);
}

console.log(`\nstack-launch smoke: ${passed()} passed, ${failed()} failed`);
finish();
