import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { mintLifecycleUid, newIdentity, type AgentHandle, type RemoteRetainedAgentRefusalReason, type RemoteRetainedAgentValidationAnswer } from "@cotal-ai/core";
import { privateUserHome } from "@cotal-ai/smoke-kit";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, workspaceSecretStore } from "@cotal-ai/workspace";
import { writeAgentAuthHealth } from "../../auth/src/agent-bearer.js";
import { Manager, type ManagedAgent, type ManagerOptions } from "../src/manager.js";
import { remoteRetainedAgentValidationRequest, retainedAgentAuthority } from "../src/remote-authority.js";

const space = "ended-access";
const owner = `u_${"a".repeat(26)}`;
const proof = `sha256:${"a".repeat(64)}`;
const MINUTE = 60_000;
const failed = "agent-bearer: exchange refused: unknown agent or wrong secret";
const spawnerGone = `agent-bearer: exchange refused: agent "one": spawner "${owner}.cli" is no longer granted. Renewal requires that grant`;

type Answer = RemoteRetainedAgentRefusalReason | "granted" | "no answer";
type Presence = "idle" | "offline" | "absent";

/** A real Manager whose boot is left out, with agents that never started a process. */
class RowManager extends Manager {
  stops = 0;
  readonly asked: string[] = [];
  answer: Answer = "granted";
  view: "current" | "stale" = "current";
  readonly presence = new Map<string, Presence>();

  constructor(readonly root: string) {
    const state = { v: 1 as const, space, instanceId: mintLifecycleUid(), lifecycleUid: mintLifecycleUid(), identities: {
      supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity(),
    } };
    const remoteAuthority = {
      ...state, owner, agentBearerExchangeUrl: "http://127.0.0.1:9/exchange",
      validateRetainedAgent: async ({ owner, actor, lifecycleUid, actorToken, sentinelCreds }) => {
        this.asked.push(actor);
        const request = remoteRetainedAgentValidationRequest(state, "cli", proof, 1, { owner, actor, lifecycleUid }, actorToken, sentinelCreds);
        if (this.answer === "no answer") throw new Error("too many refused exchanges", { cause: { httpStatus: 429 } });
        const { actorToken: _token, sentinelCreds: _sentinel, identities: _identities, ...asked } = request;
        return retainedAgentAuthority((this.answer === "granted"
          ? { ...asked, owner, authority: { ...request.target, scope: [], allowSubscribe: [], allowPublish: [] } }
          : { ...asked, owner, kind: "manager-retained-agent-refusal", reason: this.answer }) as RemoteRetainedAgentValidationAnswer, request);
      },
    } satisfies Pick<NonNullable<ManagerOptions["remoteAuthority"]>, "owner" | "agentBearerExchangeUrl" | "validateRetainedAgent"> & typeof state;
    super({ space, servers: "nats://127.0.0.1:4222", runtime: "pty", workspaceRoot: root,
      remoteAuthority: remoteAuthority as unknown as NonNullable<ManagerOptions["remoteAuthority"]> });
    this["bootComponent"].runStart = async () => {};
    this["ep"] = {
      presenceView: () => ({ state: this.view }),
      getRoster: () => [...this.agents.values()].flatMap((a) => {
        const status = this.presence.get(a.name);
        return status === undefined || status === "absent" ? [] : [{ card: { id: a.id, name: a.name }, status, lifecycleUid: a.lifecycleUid, ts: Date.now() }];
      }),
    } as unknown as Manager["ep"];
  }

  async add(name: string): Promise<ManagedAgent> {
    const lifecycleUid = mintLifecycleUid();
    const secretPaths = agentLifecycleSecretFilePaths(this.root, space, name, lifecycleUid);
    for (const path of [secretPaths.actorToken, secretPaths.sentinelCreds]) await workspaceSecretStore(this.root).put(agentSecretKeyForFile(path, space), "row-fixture");
    const handle: AgentHandle = { name, kind: "pty", status: () => "running", stop: () => { this.stops++; }, interrupt: () => {}, attach: () => { throw new Error("no attach"); } };
    const agent = { name, id: `${owner}.${name}`, userOwner: owner, agent: "pi", handle, startedAt: Date.now(), lifecycleUid, secretPaths, launch: { allowSubscribe: [] } } as unknown as ManagedAgent;
    this.agents.set(name, agent);
    this.presence.set(name, "offline");
    this.renewal(agent, failed);
    return agent;
  }

  /** What the agent's own sign-in renewal wrote last. */
  renewal(a: ManagedAgent, reason?: string): void {
    writeAgentAuthHealth(a.secretPaths!.health!, reason ? "failed" : "ok", reason);
  }

  /** Let time pass, and every check that falls due finish. */
  async pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 30_000) {
      mock.timers.tick(Math.min(left, 30_000));
      do await new Promise((done) => setImmediate(done)); while (this["endedAccess"]?.["checking"]);
    }
  }

  says(name: string): string | undefined {
    const row = this.list().find((one) => one.name === name)!;
    return "authReason" in row ? row.authReason : undefined;
  }
}

const stopLine = (m: RowManager, name: string) => `Its program still runs on this computer. \`cotal stop ${name} --space ${space} --on ${m["config"].remoteAuthority!.instanceId}\` ends it`;
const unchecked = `${failed} (whether its access was taken away could not be checked)`;

const cases: readonly [string, (m: RowManager, one: ManagedAgent) => Promise<void>][] = [
  ["an agent off the mesh whose renewal fails is asked about after two minutes, then every ten", async (m) => {
    m.answer = "revoked";
    await m.pass(2 * MINUTE);
    assert.deepEqual([m.asked.length, m.says("one")], [0, failed]);
    await m.pass(MINUTE);
    assert.deepEqual([m.asked.length, m.says("one")], [1, `Its access to this space was taken away. ${stopLine(m, "one")}.`]);
    await m.pass(9 * MINUTE);
    assert.equal(m.asked.length, 1);
    await m.pass(MINUTE);
    assert.equal(m.asked.length, 2);
  }],
  ["each final answer has its own words", async (m) => {
    for (const [answer, words] of [
      ["retired", `The space has ended this agent. ${stopLine(m, "one")}.`],
      ["superseded", `A newer agent has taken over its name. ${stopLine(m, "one")}.`],
      ["unknown-lifecycle", `The space does not know this agent. ${stopLine(m, "one")}, and \`cotal spawn\` can then start it again.`],
    ] as const) {
      m.answer = answer;
      await m.pass(11 * MINUTE);
      assert.equal(m.says("one"), words);
    }
  }],
  ["no clear answer is said as such, replaces an earlier one, and ends that round of questions", async (m) => {
    await m.add("two");
    m.answer = "revoked";
    await m.pass(3 * MINUTE);
    assert.deepEqual(m.asked, ["one", "two"]);
    m.answer = "no answer";
    await m.pass(9.5 * MINUTE);
    assert.deepEqual(m.asked, ["one", "two", "one"]);
    assert.equal(m.says("one"), unchecked);
    await m.pass(MINUTE);
    assert.deepEqual(m.asked, ["one", "two", "one", "two"]);
    assert.equal(m.says("two"), unchecked);
  }],
  ["the words go when the service grants the agent again, and when the agent is back", async (m, one) => {
    m.answer = "revoked";
    await m.pass(3 * MINUTE);
    m.answer = "granted";
    await m.pass(10 * MINUTE);
    assert.deepEqual([m.asked.length, m.says("one")], [2, failed]);
    m.answer = "revoked";
    await m.pass(10 * MINUTE);
    assert.match(m.says("one")!, /^Its access to this space was taken away/);
    m.presence.set("one", "idle");
    await m.pass(MINUTE);
    assert.equal(m.says("one"), failed);
    m.renewal(one);
    assert.equal(m.says("one"), undefined);
  }],
  ["nothing is asked about an agent on the mesh, one whose renewal works, or one whose spawner lost its grant", async (m, one) => {
    m.presence.set("one", "idle");
    await m.pass(20 * MINUTE);
    m.presence.set("one", "absent");
    for (let minute = 0; minute < 20; minute++) { m.renewal(one); await m.pass(MINUTE); }
    m.renewal(one, spawnerGone);
    await m.pass(20 * MINUTE);
    assert.deepEqual([m.asked.length, m.says("one")], [0, spawnerGone]);
  }],
  ["nothing is asked while the Manager's own view of the mesh is old, or after its stop", async (m) => {
    m.view = "stale";
    await m.pass(20 * MINUTE);
    assert.equal(m.asked.length, 0);
    m.view = "current";
    await m.pass(3 * MINUTE);
    assert.equal(m.asked.length, 1);
    m["endedAccess"].stop();
    await m.pass(30 * MINUTE);
    assert.equal(m.asked.length, 1);
  }],
];

/** What the list says about a running agent whose access was taken away. It never ends the agent. */
export async function endedAccessRow(): Promise<void> {
  const home = privateUserHome();
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home.dir;
  mock.method(console, "error", () => {});
  try {
    for (const [name, run] of cases) {
      const root = mkdtempSync(join(tmpdir(), "cotal-ended-access-"));
      mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.UTC(2026, 11, 31) });
      try {
        const m = new RowManager(root);
        const one = await m.add("one");
        await m.start();
        await run(m, one);
        assert.equal(m.stops, 0, "nothing is stopped");
        assert(existsSync(one.secretPaths!.actorToken!) && existsSync(one.secretPaths!.sentinelCreds!), "the agent's sign-in files stay");
        m["endedAccess"].stop();
      } finally {
        mock.timers.reset();
        rmSync(root, { recursive: true, force: true });
      }
      console.log(`ended access row: ${name}`);
    }
  } finally {
    mock.restoreAll();
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    home.restore();
  }
}
