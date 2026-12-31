/**
 * An agent start that fails after its registration or after its launch (`src/seat-start.ts`). No broker and no process: the
 * Manager is a real object, and the lifecycle records, the credential and the terminal runtime are stand-ins.
 *
 * Run: pnpm smoke:failed-start
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth, DEV_OWNER, EpEnvelopeError, principalKey, registry, type AgentHandle, type Connector, type LifecycleKvEntry, type LifecycleStateTransport, type RuntimeReference } from "@cotal-ai/core";
import { JetStreamApiError } from "@nats-io/jetstream";
import { NoRespondersError, PermissionViolationError, RequestError, TimeoutError } from "@nats-io/transport-node";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import { activateStaticLifecycle, readStaticSlot, takeStaticSlot } from "../src/static-lifecycle.js";

const { check, finish } = createSuite();
const home = privateUserHome();
process.env.COTAL_HOME = home.dir;
const space = "failed-start", auth = await createSpaceAuth(space);
const root = mkdtempSync(join(tmpdir(), "cotal-failed-start-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\n---\n");
registry.register({ kind: "connector", name: "failed-start", requires: ["node"], buildLaunch: () => ({ command: "true", args: [], env: {} }) } as Connector);

/** One of the two stores of a lifecycle, in memory. */
class Rows {
  readonly rows = new Map<string, LifecycleKvEntry>();
  private revision = 0;
  get = async (key: string): Promise<LifecycleKvEntry | undefined> => this.rows.get(key);
  put = async (key: string, value: unknown, expected: number): Promise<number> => {
    if ((this.rows.get(key)?.revision ?? 0) !== expected) throw new EpEnvelopeError("conflict", `update of ${key} at revision ${expected} lost its CAS`);
    this.rows.set(key, { value: value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value)), revision: ++this.revision, operation: "PUT" });
    return this.revision;
  };
}

/** How the write of an attempt can end after the slot turned active between its read and its write. */
const writeEnds = {
  other: () => new TimeoutError(),
  denied: () => new RequestError("permissions violation", { cause: new PermissionViolationError("Permissions Violation for Publish", "publish", "records") }),
  nobody: () => new RequestError("no responders", { cause: new NoRespondersError("records") }),
  cancelled: () => new RequestError("cancelled"),
  refused: () => new JetStreamApiError({ code: 400, err_code: 10054, description: "message size exceeds maximum allowed" }),
};
/** What happens to one attempt to take the slot. `lost`: it is written and the attempt ends without an answer. `late` and
 *  `closed`: it is written, and the write itself ends without one. `active`: the slot reads active before it. `other`: the
 *  slot turns active for another process, and the write ends without an answer. `denied`, `nobody`, `cancelled` and
 *  `refused`: the slot turns active, and the write is refused or never sent. `unasked`: the slot turns active, and the attempt ends before it reads it.
 *  `overtaken`: the slot turns active, and the write loses to it. */
type Attempt = "answered" | "unanswered" | "lost" | "late" | "closed" | "taken" | "active" | "unasked" | "overtaken" | keyof typeof writeEnds;
/** `named`: the process has a reference, as a tmux pane has. `held`: its reference is reserved before the launch, and the runtime ends a process by it. */
type Terminal = "plain" | "named" | "held";

class TestManager extends Manager {
  /** What was done, in order. */
  readonly did: string[] = [];
  readonly records = new Rows();
  readonly ledger = new Rows();
  readonly store: LifecycleStateTransport = {
    getRecord: this.records.get, createRecord: (key, value) => this.records.put(key, value, 0), updateRecord: this.records.put, getAuth: this.ledger.get, putAuth: this.ledger.put,
  };
  handle?: AgentHandle;
  private executions = 0;

  constructor(readonly attempts: Attempt[], readonly ends = true, readonly terminal: Terminal = "plain") {
    super({ space, servers: "nats://127.0.0.1:1", runtime: "pty", workspaceRoot: root, preserveStopTimeoutMs: 200 });
    this.managerInstanceId = "b".repeat(26);
    this.staticLifecycleEvict = async (principal) => { this.did.push("evicted"); return { principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true }; };
    Object.assign(this, {
      runtime: { kind: "pty", spawn: (name: string, _spec: unknown, _cwd: string, reserved?: RuntimeReference) => this.launch(name, reserved ?? (terminal === "named" ? { kind: "pty", id: "pane" } : undefined)),
        ...(terminal === "held" ? { reserve: () => ({ kind: "pty", id: "seat" }), reap: async () => { this.did.push("reaped"); return { outcome: "reaped", detail: "it had ended" }; } } : {}) },
      ep: { ref: () => ({ id: "manager" }), on: () => {}, off: () => {}, waitForPresenceSnapshot: async () => {},
        getRoster: () => [...this.agents.values()].map((agent) => ({ card: { id: principalKey(DEV_OWNER, agent.id).key, name: agent.name }, status: "idle", lifecycleUid: agent.lifecycleUid })) },
      withIssuer: async (run: (issuer: unknown) => unknown) => run({ store: { retireSource: async () => 0 } }),
      withProvisioner: async () => "a credential",
      deprovisionBroker: async () => ({}),
      withLifecycleExecutor: async (_pin: unknown, run: (store: LifecycleStateTransport) => Promise<unknown>) => {
        // The first execution activates the lifecycle, before the launch.
        const attempt = this.executions++ === 0 ? undefined : this.attempts.shift();
        if (attempt) this.did.push(`slot ${attempt}`);
        if (attempt === "unanswered") throw new Error("CONNECTION_TIMEOUT");
        const turn = async (): Promise<void> => {
          const { row, revision } = (await readStaticSlot(this.store, DEV_OWNER, "worker"))!;
          await this.records.put(`mgrslot.${DEV_OWNER}.worker`, { ...row, phase: attempt === "taken" ? "terminalizing" : "active", ...(attempt === "other" ? { runtime: { kind: "pty", id: "another" } } : {}) }, revision);
        };
        if (attempt === "taken" || attempt === "active" || attempt === "unasked") await turn();
        if (attempt === "unasked") throw new Error("CONNECTION_CLOSED");
        const answer = await run({ ...this.store, updateRecord: async (...write) => {
          if (attempt && (attempt === "overtaken" || attempt in writeEnds)) await turn();
          if (attempt && attempt in writeEnds) throw writeEnds[attempt as keyof typeof writeEnds]();
          const revision = await this.store.updateRecord(...write);
          if (attempt === "late" || attempt === "closed") throw attempt === "late" ? new TimeoutError() : new RequestError("connection closed");
          return revision;
        } });
        if (attempt === "lost") throw new Error("CONNECTION_CLOSED");
        return answer;
      },
    });
  }

  private launch(name: string, reference?: RuntimeReference): AgentHandle {
    let running = true;
    this.did.push("launched");
    return this.handle = { name, kind: "pty", ...(reference ? { reference } : {}), status: () => running ? "running" : "exited", interrupt: () => {}, attach: () => { throw new Error("not attachable"); },
      stop: (options) => { this.did.push(`stopped ${options?.graceful === false ? "at once" : "politely"}`); if (this.ends) running = false; },
      waitForExit: async () => { if (running) await new Promise(() => {}); this.did.push("ended"); } };
  }

  /** `fails`: the start fails right after this step. An open mesh has no authority. */
  async run(mesh: "static" | "open", fails?: "registration" | "launch"): Promise<{ ok: boolean; error?: string; said: string[]; reserved: boolean; listed: boolean; phase?: string }> {
    const said: string[] = [], log = console.error;
    console.error = (...parts: unknown[]) => { said.push(parts.join(" ")); };
    try {
      const reply = await this.startAgent({ name: "worker", agent: "failed-start", events: false }, undefined, {
        // The broker is asked for the channel mode of a static mesh before this point.
        onEffect: () => { if (mesh === "static") this.auth = auth; },
        onRegistered: () => { if (fails === "registration") throw new Error("the start failed after the registration"); },
        onLaunched: () => { if (fails === "launch") throw new Error("the start failed after the launch"); },
      });
      this.did.push("answered");
      for (let turn = 0; turn < 50; turn++) await new Promise((done) => setImmediate(done));
      return { ok: reply.ok, error: reply.error, said, reserved: this["namesCapacity"].isReserved("worker"), listed: this.agents.has("worker"), phase: (await readStaticSlot(this.store, DEV_OWNER, "worker"))?.row.phase };
    } finally {
      console.error = log;
    }
  }
}

const reason = (said: string[], text: string) => said.filter((line) => line.includes("worker: the start failed after its process was launched") && line.includes(text)).length === 1;
try {
  for (const [title, first] of [["does not answer", "unanswered"], ["loses its answer", "lost"], ["answers its write too late", "late"], ["closes the connection of its write", "closed"]] as const) {
    const manager = new TestManager([first, "answered"]), result = await manager.run("static");
    check(`an agent whose slot is taken while the broker ${title} once keeps running`, result.ok && result.phase === "active" && result.listed && manager.handle?.status() === "running"
      && manager.did.join() === `launched,slot ${first},slot answered,answered` && result.said.some((line) => line.includes("tried once more")), { ...result, did: manager.did });
  }
  {
    const manager = new TestManager(["unanswered", "unanswered", "answered"]), result = await manager.run("static");
    check("a start without an answer twice ends its process before its lifecycle is retired", !result.ok && result.phase === "retired" && !result.listed
      && manager.did.filter((step) => step !== "answered").join() === "launched,slot unanswered,slot unanswered,stopped at once,ended,slot answered", { ...result, did: manager.did });
    check("and the log says why it was rolled back", reason(result.said, "CONNECTION_TIMEOUT"), result.said);
  }
  {
    const manager = new TestManager(["taken", "answered"]), result = await manager.run("static");
    check("a slot that is not this start's is not asked for again, and the process ends", !result.ok && !!result.error?.includes("refusing to take the slot") && manager.did.slice(0, 4).join() === "launched,slot taken,stopped at once,ended"
      && reason(result.said, "refusing to take the slot"), { ...result, did: manager.did });
  }
  for (const [title, terminal] of [["that has a reference", "named"], ["that its runtime can end by reference", "held"]] as const) {
    const manager = new TestManager(["unanswered", "unanswered", "answered"], true, terminal), result = await manager.run("static"), did = manager.did.filter((step) => step !== "answered");
    check(`a process ${title} ends before the lifecycle is retired too`, !result.ok && result.phase === "retired" && did.slice(0, 6).join() === "launched,slot unanswered,slot unanswered,stopped at once,ended,slot answered", { ...result, did: manager.did });
    const away = new TestManager(["unanswered", "unanswered", "unanswered"], true, terminal), left = await away.run("static");
    check("and also while the broker stays away", !left.ok && left.phase === "provisioning" && away.handle?.status() === "exited" && !left.listed, { ...left, did: away.did });
  }
  for (const [title, attempts] of [["reads active before the start asks", ["active"]], ["is active for another process when it is read again", ["other", "answered"]],
    ["turned active before the start could ask", ["unasked", "answered"]], ["turned active before the start's write", ["overtaken", "answered"]],
    ["turned active before a write the start may not make", ["denied", "answered"]],
    ["turned active before a write that reaches no stream", ["nobody", "answered"]], ["turned active before a write that is cancelled", ["cancelled", "answered"]], ["turned active before a write the stream refuses", ["refused", "answered"]]] as const) {
    const manager = new TestManager([...attempts, "answered"], true, "held"), result = await manager.run("static"), slots = attempts.map((attempt) => `slot ${attempt}`);
    check(`a slot that ${title} is refused, and the process ends`, !result.ok && !!result.error?.includes("refusing to take the slot") && !result.listed
      && manager.did.slice(0, slots.length + 3).join() === ["launched", ...slots, "stopped at once", "ended"].join(), { ...result, did: manager.did });
  }
  {
    const manager = new TestManager(["answered"]), result = await manager.run("static", "registration");
    check("a start that fails right after its registration leaves no lifecycle and no process", !result.ok && result.phase === "retired" && !result.reserved && !result.listed
      && !manager.did.includes("launched"), { ...result, did: manager.did });
  }
  {
    const { store } = new TestManager([]), runtime = { kind: "pty", id: "seat" }, lifecycleUid = "c".repeat(26);
    await activateStaticLifecycle(store, { owner: DEV_OWNER, alias: "worker", actor: "a".repeat(26), lifecycleUid, managerInstance: "b".repeat(26), ownerInstanceId: "manager", runtime });
    let attempts = 0;
    const taken = await takeStaticSlot(async (take) => { await take(store); if (++attempts === 1) throw new Error("CONNECTION_CLOSED"); }, "worker", lifecycleUid, undefined).then(() => "taken", (error: Error) => error.message);
    check("a write that kept the reference already in the slot is known again", taken === "taken" && attempts === 2, { taken, attempts });
  }
  {
    const manager = new TestManager([]), result = await manager.run("open", "launch");
    check("on an open mesh the process of a failed start ends too", !result.ok && manager.did.join() === "launched,stopped at once,ended,answered" && !result.reserved && reason(result.said, "the start failed after the launch"), { ...result, did: manager.did });
  }
  {
    const manager = new TestManager([], false), result = await manager.run("open", "launch");
    check("a process that does not end is named in the log, and the start still answers", !result.ok && manager.did.join() === "launched,stopped at once,answered" && !result.reserved
      && result.said.some((line) => line.includes("not proved to have ended")), { ...result, did: manager.did });
  }
} finally {
  home.restore();
  rmSync(root, { recursive: true, force: true });
}
finish();
