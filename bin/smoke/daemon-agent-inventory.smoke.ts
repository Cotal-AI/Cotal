import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOSTED_AGENT_INVENTORY_BYTES } from "../daemon/agents.js";
import { createHostedManagers, type Live } from "../daemon/manager.js";
import { hostedAgentInventory } from "../daemon/manager-hosted-ops.js";
import type { HostedAgent } from "../daemon/protocol.js";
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
writeFileSync(fixture, `process.on('message', ({ attemptId }) => {
  const rows = JSON.parse(process.argv[2]);
  process.send({ kind: 'machine-agents-result', attemptId, ok: rows !== null, agents: rows });
});`);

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

try { await responseLimit(); await refusedBeforeLaunch(); await uncertainHost(); }
finally { rmSync(home, { recursive: true, force: true }); }
finish();
