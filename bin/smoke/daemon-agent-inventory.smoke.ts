import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOSTED_AGENT_INVENTORY_BYTES, needsNetworkStop, parseHostedAgents, readHostedAgents } from "../daemon/agents.js";
import { createHostedManagers, hostedAgentActions, type Live } from "../daemon/manager.js";
import { hostedAgentInventory } from "../daemon/manager-hosted-ops.js";
import type { HostedAgent, HostedAgents } from "../daemon/protocol.js";
import { createSuite } from "./sentinel.mjs";

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "agent-inventory-"));
const fixture = join(home, "manager.cjs");
const startedAt = "2026-12-01T10:00:00.000Z";
const agent: HostedAgent = { name: "Writer", lifecycleUid: "uid_writer", id: "uid_writer", application: "codex", cwd: "/project", startedAt, state: "running" };
const tooLong = Array.from({ length: 13 }, (_, i) => ({ ...agent, name: `Writer ${i}`, cwd: "/" }));
const padding = HOSTED_AGENT_INVENTORY_BYTES - Buffer.byteLength(JSON.stringify(tooLong));
for (const row of tooLong) row.cwd += "a".repeat(Math.floor(padding / tooLong.length));
assert.ok(tooLong.every(row => row.cwd.length <= 4096));
assert.ok(Buffer.byteLength(JSON.stringify(tooLong)) <= HOSTED_AGENT_INVENTORY_BYTES);
assert.ok(Buffer.byteLength(JSON.stringify({ space: "large", observedAt: startedAt, state: "read", agents: tooLong })) > HOSTED_AGENT_INVENTORY_BYTES);
writeFileSync(fixture, `process.on('message', ({ kind, attemptId }) => {
  if (kind === 'machine-agent-stop') return process.send({ kind: 'machine-agent-stop-result', attemptId, ok: true, stopped: false });
  const rows = JSON.parse(process.argv[2]);
  process.send({ kind: 'machine-agents-result', attemptId, ok: rows !== null, agents: rows });
});`);

function stopRoute() {
  const rows = [agent, { ...agent, name: "delegated", lifecycleUid: "uid_remote", networkStop: true }];
  const [local, remote] = parseHostedAgents(rows, true);
  check("only a current Manager with local custody gets a direct Stop",
    !needsNetworkStop(local!) && needsNetworkStop(local!, true) && needsNetworkStop(remote!) &&
    !Object.hasOwn(parseHostedAgents(rows)[1]!, "networkStop"));
}

async function managerTakesNoOrder() {
  const child = fork(fixture, [JSON.stringify([agent])], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] }), exit = once(child, "exit");
  try {
    const route = async (takesChanges: () => Promise<boolean>) => needsNetworkStop((await readHostedAgents(Object.assign(child, { takesChanges }), true))[0]!);
    const takes = await route(async () => true), silent = await route(async () => { throw new Error("no answer"); }), refuses = await route(async () => false);
    const [shown] = await readHostedAgents(child);
    check("a Manager that takes no order from this service gets each Stop over the space",
      refuses && !takes && !silent && !Object.hasOwn(shown!, "networkStop"), { takes, silent, refuses, shown });
  } finally { child.kill(); await exit; }
}

async function responseLimit() {
  const examples = [["large", tooLong], ["small", [agent]], ["unanswered", null]] as const;
  const children = examples.map(([, agents]) => fork(fixture, [JSON.stringify(agents)], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] }));
  const exits = children.map(child => once(child, "exit"));
  try {
    const live = new Map<string, Live>(examples.map(([space], i) => [space, { view: { space, state: "answering", restarts: 0 }, child: children[i], stopping: false, failures: 0 }]));
    for (const cached of [false, true]) {
      const [large, small, unanswered] = await hostedAgentInventory(home, cached, undefined, live, new Map());
      console.log(`  COUNT inventory_budget cached=${Number(cached)} large=${large?.state} small=${small?.state} unanswered=${unanswered?.state}`);
      check(`a long list leaves a later small list readable (${cached ? "cached" : "fresh"})`, large?.state === "unreadable" && large.reason === "list-too-long"
        && small?.state === "read" && small.agents[0]?.lifecycleUid === agent.lifecycleUid && unanswered?.state === "unreadable"
        && unanswered.reason === undefined && Buffer.byteLength(JSON.stringify([large, small, unanswered])) <= HOSTED_AGENT_INVENTORY_BYTES);
    }
  } finally { for (const child of children) child.kill(); await Promise.all(exits); }
}

async function agentWithoutTerminal() {
  // The command that opens a terminal starts from the CLI's own entry.
  process.argv[1] = fileURLToPath(new URL("../cotal.ts", import.meta.url));
  const quiet: HostedAgent = { ...agent, name: "Quiet", lifecycleUid: "uid_quiet", id: "uid_quiet", application: "claude", terminal: false };
  const child = fork(fixture, [JSON.stringify([agent, quiet])], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] }), exit = once(child, "exit");
  try {
    const live = new Map<string, Live>([["mixed", { view: { space: "mixed", state: "answering", restarts: 0, instanceId: "this-computer" }, child, stopping: false, failures: 0 }]]);
    const [row] = await hostedAgentInventory(home, false, undefined, live, new Map());
    check("the list says which agent has no terminal", row?.state === "read" && row.agents.map(a => a.terminal).join() === ",false");
    const actions = hostedAgentActions(home, live), { argv } = await actions.terminalAgent("mixed", agent.lifecycleUid!);
    check("an agent with a terminal gets the command that opens it", argv.slice(2).join(" ") === "attach Writer --on this-computer --space mixed");
    await assert.rejects(actions.terminalAgent("mixed", quiet.lifecycleUid!), { code: "UNSUPPORTED", message: "Quiet runs without a terminal, so there is none to open. Work with it in the dashboard." });
    check("an agent without a terminal is refused in words, with no command to run", true);
    // The space is out of reach: the service asks for its state again and again, and the Manager runs on.
    const l = live.get("mixed")!;
    l.view = { ...l.view, state: "starting" };
    check("a disconnected Manager still names the command, and a Stop it cannot verify refuses", (await actions.terminalAgent("mixed", agent.lifecycleUid!)).argv.join() === argv.join()
      && await actions.stopAgent("mixed", agent.lifecycleUid!).then(() => false, (e: { code?: string }) => e.code === "TARGET_UNAVAILABLE"));
    l.child = undefined;
    await assert.rejects(actions.terminalAgent("mixed", agent.lifecycleUid!), { code: "TARGET_UNAVAILABLE", message: "The Manager for this local agent is not answering." });
    check("without a running Manager there is no command", true);
  } finally { child.kill(); await exit; }
}

async function listAfterFailedMove() {
  const start = (rows: HostedAgent[]) => fork(fixture, [JSON.stringify(rows)], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const children = [start([agent]), start([])], exits = children.map(child => once(child, "exit"));
  try {
    const l: Live = { view: { space: "moving", state: "answering", restarts: 0 }, child: children[0], stopping: false, failures: 0 };
    const read = async (cached: boolean) => (await hostedAgentInventory(home, cached, undefined, new Map([["moving", l]]), new Map()))[0];
    await read(false);
    // A move marks the Manager as stopping, and clears the mark when it gives up.
    l.stopping = true;
    const during = await read(true);
    l.stopping = false;
    const after = await read(true);
    check("a move that gives up leaves the agent list readable", during?.state === "unreadable" && after?.state === "read" && after.agents[0]?.lifecycleUid === agent.lifecycleUid, { during, after });
    const late = read(false);
    l.child = children[1];
    const fresh: HostedAgents = { space: "moving", observedAt: startedAt, state: "read", agents: [] };
    l.agents = fresh;
    check("a late answer of the replaced Manager does not touch the new one's list", (await late)?.state === "unreadable" && await read(true) === fresh, l.agents);
    // A Manager that crashed leaves its list behind, and the one started after it has not answered yet.
    l.view = { ...l.view, state: "starting" };
    l.starting = new Promise(() => {});
    const booting = await read(true);
    check("while a Manager starts again, its predecessor's list is not shown as the current one", booting?.state === "unreadable" && booting.starting === true && booting.message.includes("is starting"), booting);
    // Right after the crash there is no process at all: the daemon waits a moment before it starts the next one.
    Object.assign(l, { view: { ...l.view, state: "restarting" }, agents: fresh, child: undefined, starting: undefined });
    const waiting = await read(true);
    check("while a crashed Manager waits for its restart, the answer says that it is starting", waiting?.state === "unreadable" && waiting.starting === true && waiting.message.includes("is starting"), waiting);
  } finally { for (const child of children) child.kill(); await Promise.all(exits); }
}

async function refusedBeforeLaunch() {
  const managers = createHostedManagers(home, "0.0.0-test", home);
  try {
    const refusal = await managers.start("not-registered");
    assert.equal(refusal.state, "refused");
    assert.equal(managers.hasLiveChild("not-registered"), false);
    const [row] = await managers.agents();
    console.log(`  COUNT inventory_prelaunch_refusal manager=${refusal.state} child=0 inventory=${row?.state}`);
    check("a Manager refused before launch has a known empty inventory", row?.state === "read" && row.agents.length === 0);
  } finally { await managers.close(); }
}

async function uncertainHost() {
  const view = { space: "retained", state: "refused", restarts: 0 } as const;
  const live = new Map<string, Live>([[view.space, { view, stopping: false, failures: 0 }]]);
  const [blocked] = await hostedAgentInventory(home, false, undefined, live, new Map([[view.space, "Could not verify the retained host"]]));
  const [previous] = await hostedAgentInventory(home, false, undefined, new Map([[view.space, {
    view: { ...view, instanceId: "previous-instance" }, stopping: false, failures: 0,
  }]]), new Map());
  check("an unverified retained host or a previous instance is still unreadable", blocked?.state === "unreadable" && previous?.state === "unreadable");
}

try { stopRoute(); await managerTakesNoOrder(); await responseLimit(); await agentWithoutTerminal(); await listAfterFailedMove(); await refusedBeforeLaunch(); await uncertainHost(); }
finally { rmSync(home, { recursive: true, force: true }); }
finish();
