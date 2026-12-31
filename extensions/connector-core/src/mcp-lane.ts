/**
 * The MCP change lane: `mcp-templates`, `mcp-change` and `mcp-change-state` (SPEC 13.22, revision
 * 17). It holds the generic rules; a connector's {@link McpDispatcher} holds the native writes.
 *
 * It has its own slot and its own record budget, apart from `native-action`, so an MCP change never
 * makes a native action wait and a native action never uses up MCP records. The slot is freed when
 * the connector's native call returns or fails. A call that ends without proof settles as a final
 * `unknown`: Cotal will not settle it later, and the owner checks the server. A call that has not
 * returned after {@link AGENT_MCP_STUCK_MS} locks MCP changes on this runtime until it restarts, since
 * a second writer could race it.
 *
 * A record keeps no definition. Replay compares a keyed digest of the request body, and the key lives
 * in memory only. The definition reaches the connector wrapped in {@link Confidential}.
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  AGENT_MCP_RECORDS_MAX, AGENT_MCP_STUCK_MS, canonicalJson, mcpDefinitionDefect,
  type EpErrorCode, type McpAvailability, type McpConsent, type McpChangeCell, type McpChangeInput, type McpChangeOp,
  type McpChangeOutput, type McpChangeReason, type McpChangeState, type McpDefinition, type McpEvidence, type McpPersistence,
  type McpPersistenceOffer, type McpTemplate, type McpTemplatesOutput, type NativeRuntime,
} from "@cotal-ai/core";
import { Confidential } from "./confidential.js";
import { MCP_CONSENT_OFF } from "./mcp-consent.js";
import { NATIVE_HARNESS_MS, NATIVE_REPLY_RESERVE_MS, type NativeBudget, type NativeCaller } from "./native-lane.js";

/** One change as the connector carries it out. `resourceId` names a row of the latest
 *  `native-controls` MCP view; `replace` names the row a create was confirmed to replace. */
export interface McpApplyRequest {
  readonly key: string;
  readonly op: "create" | McpChangeOp;
  readonly persistence: McpPersistence;
  readonly definition?: Confidential<McpDefinition>;
  readonly resourceId?: string;
  readonly replace?: string;
  /** Call immediately before the native write, after the adapter's own reads. It reads the consent
   *  rule, the stop and the deadline again, and throws {@link McpRefused} when any of them fails.
   *  `runs` says this write runs a server even when the op does not (a set that restarts others). */
  readonly fence: (o?: { runs?: boolean }) => void;
  /** True once the lane gave this change up while it waited for the connector's writer: its record is
   *  refused `busy` and its slot is free. Check it first once the writer is held, before any native
   *  call, and return without one; {@link fence} refuses it too. */
  readonly expired: () => boolean;
}

/** The connector proved nothing was written. `reason` is one of the fixed reasons a cell may give. */
export class McpRefused extends Error {
  override readonly name = "McpRefused";
  constructor(readonly reason: Extract<McpChangeReason, "field-unsupported" | "exists" | "stale-replace" | "stale" | "not-found" | "locked" | "consent" | "stopping" | "busy" | "full">) {
    super(`refused (${reason})`);
  }
}

/** What a connector provides to serve the three MCP commands. */
export interface McpDispatcher {
  /** The cells this placement offers, before the consent. A locked reason is fixed text. */
  cells(): { templates: McpTemplate[]; changes: McpChangeCell[] };
  /** Carry out one change and report what it proved. Throw {@link McpRefused} before writing; any
   *  other throw leaves the outcome unknown. */
  apply(request: McpApplyRequest): Promise<McpEvidence>;
}

export type McpFailure = { readonly ok: false; readonly code: EpErrorCode; readonly outcome: "not-executed" | "unknown"; readonly reason: McpChangeReason };
export type McpAnswer<T> = { readonly ok: true; readonly data: T } | McpFailure;

interface McpRecord {
  readonly digest: string;
  readonly caller: string;
  readonly envelope: string;
  state: McpChangeState;
  evidence?: McpEvidence;
}

/** Where the lane reads whether a row is in the latest `native-controls` MCP view. */
export interface McpRowView {
  mcpRow(revision: string, resourceId: string): "ok" | "stale" | "not-found";
}

const fail = (code: EpErrorCode, reason: McpChangeReason, outcome: McpFailure["outcome"] = "not-executed"): McpFailure => ({ ok: false, code, outcome, reason });
const RUN_OPS = new Set<string>(["create", "enable"]);
const STUCK = "An earlier change did not return; restart the agent to change servers again";
const SLEEPING = "The agent is about to sleep; change servers after it wakes";

/** Whether `evidence` proves a change of this persistence and effect. */
export function proves(evidence: McpEvidence, persistence: McpPersistence): boolean {
  if (persistence === "session") return evidence.live === "proved";
  return evidence.durable === "proved" && (evidence.live === "proved" || evidence.live === "next-start");
}

export interface McpLaneOptions {
  /** Whether the computer's user allows MCP servers from Cloud for this launch. Absent: off. */
  readonly consent?: () => McpConsent;
  /** Whether the computer's user has switched them off since the launch. Absent: they have not. */
  readonly denied?: () => boolean;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

export class McpLane {
  private readonly salt = randomBytes(32);
  private readonly records = new Map<string, McpRecord>();
  private readonly consent: () => McpConsent;
  private readonly denied: () => boolean;
  private readonly now: () => number;
  private dispatcher: McpDispatcher | undefined;
  private sealed: () => boolean = () => false;
  private attached = 0;
  private busy = false;
  private asleep: () => boolean = () => false;
  private stuck = false;
  private runtime: NativeRuntime | undefined;

  constructor(private readonly rows: McpRowView, private readonly opts: McpLaneOptions = {}) {
    this.consent = opts.consent ?? (() => "off");
    this.denied = opts.denied ?? (() => false);
    this.now = opts.now ?? (() => performance.now());
  }

  bindRuntime(runtime: NativeRuntime): void {
    this.runtime ??= { id: runtime.id, startedAt: runtime.startedAt };
  }

  /** `sealed`: whether the connection authenticates the owner and its live hop is protected now. It is
   *  read on every request, so a reconnect to an unprotected server stops serving. While `asleep`
   *  answers true, no change is taken: the agent agreed to sleep. */
  attach(dispatcher: McpDispatcher | undefined, sealed: () => boolean, asleep: () => boolean = () => false): () => void {
    this.attached++;
    this.dispatcher = dispatcher;
    this.sealed = sealed;
    this.asleep = asleep;
    let done = false;
    return () => {
      if (!done) { done = true; this.attached--; }
    };
  }

  /** A change is with the harness and has not settled. One whose call did not return in time has
   *  settled as unknown, and only a restart helps then. */
  get changing(): boolean {
    return this.busy && !this.stuck;
  }

  /** Whether this runtime serves MCP changes now. */
  get served(): boolean {
    return this.dispatcher !== undefined && this.sealed();
  }

  private gate(c: NativeCaller, runtimeId: string): McpFailure | undefined {
    if (c.self) return fail("permission-denied", "self");
    if (runtimeId !== c.runtimeId) return fail("failed-precondition", "runtime");
    if (!this.served) return fail("unimplemented", "transport");
    if (this.attached === 0) return fail("unavailable", "stopping");
    return undefined;
  }

  private out(key: string, r: McpRecord): McpChangeOutput {
    return { runtime: this.runtime ?? { id: "unbound", startedAt: 0 }, key, state: r.state, ...(r.evidence ? { evidence: r.evidence } : {}) };
  }

  /** Whether a server may be added or enabled now. */
  private mayAdd(): boolean {
    return this.consent() === "allowed" && !this.denied();
  }

  /** The cells as offered now, with the consent and a stuck or sleep lock applied, and their revision. */
  private view(): { consent: McpConsent; templates: McpTemplate[]; changes: McpChangeCell[]; revision: string } {
    const consent = this.mayAdd() ? "allowed" : "off";
    const cells = this.dispatcher!.cells();
    const lock = (a: McpAvailability, runs: boolean): McpAvailability =>
      this.stuck ? { locked: STUCK } : runs && consent !== "allowed" ? { locked: MCP_CONSENT_OFF } : a === "enabled" && this.asleep() ? { locked: SLEEPING } : a;
    const templates = cells.templates.map((t) => ({ ...t, availability: lock(t.availability, true) }));
    const changes = cells.changes.map((c) => ({ ...c, availability: lock(c.availability, c.op === "enable") }));
    const revision = createHmac("sha256", this.salt).update(canonicalJson({ consent, templates, changes })).digest("base64url").slice(0, 32);
    return { consent, templates, changes, revision };
  }

  /** `mcp-templates`. */
  templates(input: { runtimeId: string }, c: NativeCaller): McpAnswer<McpTemplatesOutput> {
    const early = this.gate(c, input.runtimeId);
    if (early) return early;
    const v = this.view();
    return { ok: true, data: { runtime: this.runtime ?? { id: c.runtimeId, startedAt: 0 }, revision: v.revision, consent: v.consent, templates: v.templates, changes: v.changes } };
  }

  /** `mcp-change-state`. Answers only records of `mcp-change`. */
  state(input: { runtimeId: string; key: string }, c: NativeCaller): McpAnswer<McpChangeOutput> {
    const early = this.gate(c, input.runtimeId);
    const r = this.records.get(input.key);
    if (early && !(early.code === "unavailable" && r)) return early;
    if (!r) return fail("not-found", "not-found");
    return { ok: true, data: this.out(input.key, r) };
  }

  /** `mcp-change`. */
  async change(input: McpChangeInput, budget: NativeBudget, c: NativeCaller): Promise<McpAnswer<McpChangeOutput>> {
    const early = this.gate(c, input.runtimeId);
    if (early) return early;
    const digest = createHmac("sha256", this.salt).update(canonicalJson(input)).digest("base64url");
    const held = this.records.get(input.key);
    if (held) {
      if (held.digest !== digest) return fail("bad-request", "schema");
      if (held.caller === c.caller && held.envelope === c.envelopeId) return { ok: true, data: this.out(input.key, held) };
      return fail("failed-precondition", "stale");
    }
    const refused = this.admit(input, budget);
    if (refused) return refused;
    return this.handOver(input, budget, c, digest);
  }

  /** Every refusal before the hand-over, in the SPEC's order. None binds the key. */
  private admit(input: McpChangeInput, budget: NativeBudget): McpFailure | undefined {
    if (this.asleep()) return fail("unavailable", "stopping");
    if (this.records.size >= AGENT_MCP_RECORDS_MAX) return fail("resource-exhausted", "records");
    const v = this.view();
    if (input.templates !== v.revision) return fail("failed-precondition", "stale");
    if (input.op !== "create") {
      const row = this.rows.mcpRow(input.revision, input.resourceId);
      if (row !== "ok") return row === "stale" ? fail("failed-precondition", "stale") : fail("not-found", "not-found");
    } else if (input.replace) {
      if (this.rows.mcpRow(input.replace.revision, input.replace.resourceId) !== "ok") return fail("failed-precondition", "stale-replace");
    }
    if (this.stuck) return fail("unavailable", "busy");
    if (RUN_OPS.has(input.op) && v.consent !== "allowed") return fail("failed-precondition", "consent");
    const cell = this.cellFor(input, v);
    if (!cell) return fail("failed-precondition", "locked");
    if (input.op === "create") {
      if (/^cotal(?:-|$)/.test(input.definition.name)) return fail("failed-precondition", "locked");
      if (mcpDefinitionDefect(input.definition)) return fail("bad-request", "definition");
      if (!fieldsFit(input.definition, (cell as McpTemplate).fields, input.persistence)) return fail("failed-precondition", "field-unsupported");
    }
    if (this.busy) return fail("unavailable", "busy");
    if (this.remaining(budget) < NATIVE_HARNESS_MS + NATIVE_REPLY_RESERVE_MS) return fail("unavailable", "busy");
    return undefined;
  }

  private cellFor(input: McpChangeInput, v: ReturnType<McpLane["view"]>): McpTemplate | McpChangeCell | undefined {
    const cell = input.op === "create"
      ? v.templates.find((t) => t.transport === input.definition.server.transport)
      : v.changes.find((x) => x.op === input.op);
    if (!cell || cell.availability !== "enabled") return undefined;
    return cell.persistence.some((p: McpPersistenceOffer) => p.value === input.persistence) ? cell : undefined;
  }

  private remaining(b: NativeBudget): number {
    return b.deadlineMs - (this.now() - b.receivedAt);
  }

  private handOver(input: McpChangeInput, budget: NativeBudget, c: NativeCaller, digest: string): Promise<McpAnswer<McpChangeOutput>> {
    const record: McpRecord = { digest, caller: c.caller, envelope: c.envelopeId, state: { status: "pending" } };
    this.records.set(input.key, record);
    this.busy = true;
    record.state = { status: "applying" };
    // The watchdog is armed before the dispatch, so a dispatcher that never returns still ends its
    // record. Until the change passes its fence it is only waiting for the connector's writer: then
    // the watchdog refuses it `busy`, not executed, locks nothing and frees the slot at once, and
    // `expired()` and the fence tell the connector to do no native work for it. Once past the fence
    // the change's own write is timed from there, and one that does not return settles a final
    // unknown and locks every cell. Past the fence, `busy` stays held until the call settles.
    let written = false, abandoned = false, freed = false;
    const free = (): void => { if (!freed) { freed = true; this.busy = false; } };
    const arm = (): ReturnType<typeof setTimeout> => {
      const t = setTimeout(() => {
        if (!written) {
          abandoned = true;
          if (record.state.status === "applying" || record.state.status === "pending") record.state = { status: "refused", reason: "busy", executed: false };
          free();
          return;
        }
        this.stuck = true;
        if (record.state.status === "applying" || record.state.status === "pending") record.state = { status: "unknown", final: true };
        this.warn("mcp-change: a native call did not return; MCP changes are locked until restart");
      }, AGENT_MCP_STUCK_MS);
      t.unref?.();
      return t;
    };
    let stuck = arm();
    const fence = (o?: { runs?: boolean }): void => {
      if (abandoned) throw new McpRefused("busy");
      // A removal that restarts the servers beside it goes by the launch alone: they were allowed there,
      // and a later deny must not stand in the way of removing one.
      if (RUN_OPS.has(input.op) ? !this.mayAdd() : o?.runs === true && this.consent() !== "allowed") throw new McpRefused("consent");
      if (this.attached === 0 || this.asleep()) throw new McpRefused("stopping");
      if (this.remaining(budget) < NATIVE_REPLY_RESERVE_MS) throw new McpRefused("busy");
      if (!written) {
        written = true;
        clearTimeout(stuck);
        stuck = arm();
      }
    };
    const call = this.call(input, fence, () => abandoned);
    const ended = call.then((evidence) => this.ended(record, input.persistence, evidence), (e: unknown) => this.ended(record, input.persistence, e))
      .finally(() => { clearTimeout(stuck); free(); });
    const bound = Math.min(NATIVE_HARNESS_MS, this.remaining(budget) - NATIVE_REPLY_RESERVE_MS);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true, data: this.out(input.key, record) }), Math.max(0, bound));
      timer.unref?.();
      void ended.then(() => { clearTimeout(timer); resolve({ ok: true, data: this.out(input.key, record) }); });
    });
  }

  private call(input: McpChangeInput, fence: () => void, expired: () => boolean): Promise<McpEvidence> {
    const request: McpApplyRequest = Object.freeze({
      key: input.key, op: input.op, persistence: input.persistence, fence, expired,
      ...(input.op === "create"
        ? { definition: new Confidential(structuredClone(input.definition)), ...(input.replace ? { replace: input.replace.resourceId } : {}) }
        : { resourceId: input.resourceId }),
    });
    try {
      return Promise.resolve(this.dispatcher!.apply(request));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private ended(r: McpRecord, persistence: McpPersistence, result: unknown): void {
    // The watchdog already ended this record: a late answer changes nothing.
    if (r.state.status === "unknown" || r.state.status === "refused") return;
    if (result instanceof McpRefused) {
      r.state = { status: "refused", reason: result.reason, executed: false };
      return;
    }
    const evidence = evidenceOf(result);
    if (evidence) r.evidence = evidence;
    if (evidence && proves(evidence, persistence)) { r.state = { status: "applied" }; return; }
    if (!evidence) this.warn("mcp-change: the native call failed");
    r.state = { status: "unknown", final: true };
  }

  private warn(message: string): void {
    try { this.opts.warn?.(message); } catch { /* a logger that throws stops nothing */ }
  }
}

function evidenceOf(v: unknown): McpEvidence | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { durable, live } = v as Record<string, unknown>;
  const { connection } = v as Record<string, unknown>;
  const d = ["proved", "absent", "not-applicable", "unknown"].includes(durable as string);
  const l = ["proved", "absent", "next-start", "unknown"].includes(live as string);
  const c = connection === undefined || ["connected", "connecting", "needs-auth", "failed", "disabled"].includes(connection as string);
  return d && l && c ? { durable, live, ...(connection !== undefined ? { connection } : {}) } as McpEvidence : undefined;
}

/** Whether a definition uses only the fields its cell carries. */
function fieldsFit(d: McpDefinition, f: McpTemplate["fields"], persistence: McpPersistence): boolean {
  const s = d.server;
  const slots = s.transport === "stdio" ? Object.values(s.env ?? {}) : Object.values(s.headers ?? {});
  if (!f.ref.includes(persistence) && slots.some((slot) => "ref" in slot)) return false;
  if (s.transport === "stdio") return (f.cwd || s.cwd === undefined) && (f.env || s.env === undefined);
  return f.headers || s.headers === undefined;
}
