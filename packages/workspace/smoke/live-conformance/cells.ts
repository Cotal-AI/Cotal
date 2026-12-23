/**
 * The checklist of the live conformance suite (plan 8.2), run against one seat. Each cell is graded
 * pass, fail, not-served (with the seat's own refusal), or no-evidence (the route cannot show it).
 * The driver (live-conformance.live.ts) owns the mesh and the seats; this module owns the cells.
 */
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { AGENT_CONTRACTS, type ModelChoicesOutput, type NativeActionOutput, type NativeControlsOutput, type NativeKind, type SentItemOutput, type SentOutput, type UsageOutput } from "@cotal-ai/core";
import { STEER_STATE_DETAIL, steerState } from "@cotal-ai/owner-session";
import { AgentCallFailed, type Mesh, type SeatFrame, type SeatRef } from "../../src/owner-session/index.js";
import type { Harness } from "./harnesses.js";
import { HERMES_NATIVE_CELLS } from "./native-hermes.js";
import { OPENCODE_NATIVE_CELLS } from "./native-opencode.js";

export type Verdict = "pass" | "fail" | "not-served" | "no-evidence";
/** The fields of an `options` entry the suite reads. */
interface SessionOption { id: string; value: unknown; locked?: boolean }
export interface CellResult {
  readonly n: number;
  readonly cell: string;
  readonly verdict: Verdict;
  readonly detail: string;
}

/** The suite's own view of one seat: its frames, and what the provider saw. */
export interface SeatProbe {
  readonly mesh: Mesh;
  readonly seat: SeatRef;
  readonly harness: Harness;
  /** Every frame the follower saw for this seat, events and payloads, in arrival order. */
  frames(): readonly SeatFrame[];
  /** The text the provider saw, when the suite runs its own provider. Undefined on a real route. */
  providerSaw?(since: number): string[];
  nativeTools?(since: number): string[][];
  nativeInput?(token: string): ReadonlyArray<{ images: number; historyImages: number; last: string }>;
  attachRefused?(): boolean;
  discoveryQuiet?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const token = (tag: string) => `${tag}-${randomBytes(4).toString("hex")}`;
/** A steer key: 16 to 64 of [A-Za-z0-9_-], as the steer row's schema takes. */
export const steerKey = () => `steer-${randomBytes(12).toString("hex")}`;
export async function until<T>(read: () => T | undefined | false, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const v = read();
    if (v) return v;
  }
  return read() || undefined;
}

/** A 4x4 solid red PNG, built here so the suite carries no binary fixture. */
export function redPng(): string {
  const crc = (buf: Buffer): number => {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from([255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0])]);
  const raw = Buffer.concat([row, row, row, row]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

const failCode = (e: unknown): string | undefined => (e instanceof AgentCallFailed ? e.code : undefined);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);
/** Call an agent command; undefined plus the refusal (with details and outcome) when the seat refused. */
export async function call<T>(p: SeatProbe, command: string, args: Record<string, unknown> = {}): Promise<{ ok: true; data: T } | { ok: false; code?: string; error: string; details?: readonly unknown[]; outcome?: string }> {
  try {
    return { ok: true, data: (await p.mesh.agentCall(p.seat, command, args)) as T };
  } catch (e) {
    return {
      ok: false,
      code: failCode(e),
      error: message(e),
      ...(e instanceof AgentCallFailed && e.details !== undefined ? { details: e.details } : {}),
      ...(e instanceof AgentCallFailed && e.outcome !== undefined ? { outcome: e.outcome } : {}),
    };
  }
}

interface ValidatedSteerDetail {
  readonly kind: typeof STEER_STATE_DETAIL;
  readonly id: string;
  readonly state: "handed-over" | "pending" | "delivered" | "refused" | "unknown";
  readonly code?: "failed-precondition";
}

const STEER_DETAIL_KEYS = new Set(["kind", "id", "state", "code"]);
const STEER_DETAIL_STATES = new Set(["handed-over", "pending", "delivered", "refused", "unknown"]);

/** A seat that consumes steers only at a tool boundary or end of turn needs a bounded mock reply so
 *  the turn can reach that boundary inside `ctx.turnMs`; other seats keep `HOLD` so the turn stays open. */
const steerTurnDirective = (served: { readonly steerReach?: "next-request" | "tool-boundary" }): string =>
  served.steerReach === "tool-boundary" ? "SLOW:30" : "SLOW:30 HOLD";

function validatedSteerStateDetail(details: readonly unknown[] | undefined): ValidatedSteerDetail | undefined {
  if (!Array.isArray(details)) return undefined;
  for (const raw of details) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const d = raw as Record<string, unknown>;
    if (d.kind !== STEER_STATE_DETAIL) continue;
    if (!Object.keys(d).every((k) => STEER_DETAIL_KEYS.has(k))) return undefined;
    if (typeof d.id !== "string" || d.id.length === 0) return undefined;
    if (typeof d.state !== "string" || !STEER_DETAIL_STATES.has(d.state)) return undefined;
    if (d.code !== undefined && d.code !== "failed-precondition") return undefined;
    if (steerState(d as { readonly kind: string; readonly [key: string]: unknown }) === undefined) return undefined;
    return {
      kind: STEER_STATE_DETAIL,
      id: d.id,
      state: d.state as ValidatedSteerDetail["state"],
      ...(d.code === "failed-precondition" ? { code: d.code } : {}),
    };
  }
  return undefined;
}

async function waitPendingSteer(p: SeatProbe, id: string, key: string, ms: number): Promise<"started" | "refused" | "unknown" | "unsettled"> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const item = await call<SentItemOutput>(p, "sent-item", { id });
    if (item.ok && item.data.id === id && item.data.state.kind !== "taken") {
      if (item.data.state.kind === "started") return "started";
      if (item.data.state.kind === "refused") return "refused";
      return "unknown";
    }
    const list = await call<SentOutput>(p, "sent");
    const row = list.ok ? list.data.items.find((i) => i.kind === "steer" && i.id === id && i.key === key) : undefined;
    if (row && row.status !== "taken") {
      if (row.status === "started") return "started";
      if (row.status === "refused") return "refused";
      return "unknown";
    }
    await sleep(150);
  }
  return "unsettled";
}

/** Text the seat's runs published since `since` (index into frames), by run. */
function runTexts(p: SeatProbe, since = 0): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of p.frames().slice(since)) {
    if (f.plane !== "events") continue;
    for (const e of f.events) if (e.type === "TEXT_MESSAGE_CONTENT" && typeof e.delta === "string") out.set(f.runId, (out.get(f.runId) ?? "") + e.delta);
  }
  return out;
}
const anyRunHas = (p: SeatProbe, since: number, needle: string) => [...runTexts(p, since).values()].some((t) => t.includes(needle));
export const runStarts = (p: SeatProbe, since: number) => p.frames().slice(since).filter((f) => f.plane === "events" && f.events.some((e) => e.type === "RUN_STARTED")).map((f) => f.runId);
const runFinished = (p: SeatProbe, since: number) => p.frames().slice(since).some((f) => f.plane === "events" && f.events.some((e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR"));
export const idle = (p: SeatProbe) => p.mesh.presence(p.seat)?.status === "idle";

/** Send an owner turn and wait for a reply carrying `needle`. */
export async function turnFor(p: SeatProbe, text: string, needle: string, ms: number, images?: { mimeType: "image/png"; data: string }[]) {
  const at = p.frames().length;
  const sent = await call<{ id: string }>(p, "turn", { text, ...(images ? { images } : {}) });
  if (!sent.ok) return { sent, replied: false, at };
  const replied = Boolean(await until(() => anyRunHas(p, at, needle), ms));
  return { sent, replied, at };
}

export const cell = (n: number, name: string, verdict: Verdict, detail: string): CellResult => ({ n, cell: name, verdict, detail: detail.replace(/\s+/g, " ").slice(0, 400) });
export const notServed = (n: number, name: string, why: string) => cell(n, name, "not-served", why);

async function piModelChoicesProof(p: SeatProbe, ctx: RunCtx, runtime: string, other: Mesh): Promise<CellResult> {
  const name = "pi native discovery and live model choices";
  const at = Date.now(), frames = p.frames().length;
  const query = ` ${p.harness.model.toUpperCase()} `;
  const first = await call<ModelChoicesOutput>(p, "model-choices", { query });
  if (!first.ok) return cell(16, name, "fail", `model-choices refused: ${first.code}`);
  const copied = await call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", { query });
  const missing = await call<ModelChoicesOutput>(p, "model-choices", { query: "no-such-fixture-model" });
  const row = first.data.items[0];
  const listed = first.data.items.length === 1 && row?.model === p.harness.model && row.variants.includes("high") && !first.data.more;
  const pinned = runtime === first.data.runtime.id && AGENT_CONTRACTS["model-choices"].output.validate(first.data);
  const agrees = copied.ok && JSON.stringify(copied.data) === JSON.stringify(first.data);
  const empty = missing.ok && missing.data.items.length === 0;
  const denied = await ctx.nativeObserverRefused?.(p.seat, runtime, "model-choices");
  const quiet = p.providerSaw?.(at).length === 0 && runStarts(p, frames).length === 0;
  return cell(16, name, listed && pinned && agrees && empty && denied !== false && quiet ? "pass" : "fail",
    `listed ${listed}; closed and pinned ${pinned}; second owner ${agrees}; empty search ${empty}; observer refused ${denied}; no turn ${quiet}`);
}

export type Cell = (p: SeatProbe, ctx: RunCtx) => Promise<CellResult>;
export interface RunCtx {
  readonly turnMs: number;
  readonly nativeExpected: boolean | undefined;
  readonly openCode243?: boolean;
  readonly piSettingsExpected?: boolean;
  readonly piVersion?: string;
  readonly codexVersion?: string;
  /** The second model cell 8 switches to: the harness's own, or another its catalog lists. */
  readonly otherModel?: string;
  /** Receipts from cells 2 and 3 for the second owner's read in cell 13. */
  commandId?: string;
  first?: { id: string; token: string; at: number };
  /** The turn cell 6 queued behind a running one, which cell 7 expects to run after the interrupt. */
  queued?: { id: string; token: string };
  /** Spawn another seat of this harness with extra launch fields, for cells 10 and 11. */
  respawn(extra: { askPermissions?: true; reasoningEvents?: true; variant?: string; name: string; launchOptions?: Record<string, string> }): Promise<SeatProbe>;
  /** Put a file under the seat's working folder; cell 10/12/15 check a tool wrote it. */
  readonly cwd: string;
  fileExists(path: string): boolean;
  fileText?(path: string): string | undefined;
  connectOwner(): Promise<Mesh>;
  delayNextMockReply?(ms: number): void;
  piJournals?(): ReadonlyMap<string, string>;
  /** Every Codex seat's `session_index.jsonl` under the workspace, by seat folder, read from disk. */
  codexSessionIndex?(): ReadonlyMap<string, string>;
  nativeObserverRefused?(seat: SeatRef, runtimeId: string, command?: "native-controls" | "model-choices", privateText?: string): Promise<boolean>;
  /** The temp directory the seats run with, where a Hermes seat keeps its disposable profile, and the
   *  space they run in. */
  readonly seatTmp?: string;
  readonly space?: string;
  /** Set only on the user-auth mesh (`COTAL_LIVE_USER_AUTH=1`): the signed-in test user's owner id. */
  readonly userAuth?: { readonly owner: string };
}

/** The result a cell that needs the user-auth mesh returns on any other mesh, or undefined on it. */
export const needsUserAuthMesh = (n: number, name: string, ctx: RunCtx): CellResult | undefined =>
  ctx.userAuth ? undefined : cell(n, name, "no-evidence", "select the user-auth mesh (COTAL_LIVE_USER_AUTH=1)");

export const CELLS: [number, string, Cell][] = [
  [1, "joins; presence shows what it serves", async (p) => {
    const served = await until(() => p.mesh.served(p.seat), 30_000);
    if (!served) return cell(1, "presence", "fail", "no agentEndpoint in presence");
    const on = Object.entries(served).filter(([, v]) => v === true).map(([k]) => k).sort();
    return cell(1, "presence", "pass", `serves ${on.join(", ")}`);
  }],

  [2, "commands list; one reaches the harness", async (p, ctx) => {
    const listed = await call<{ supported: boolean; commands?: { name: string; target: string }[] }>(p, "commands");
    if (!listed.ok) return notServed(2, "commands", `${listed.code}: ${listed.error}`);
    if (!listed.data.supported) return notServed(2, "commands", "commands answers supported: false");
    const all = listed.data.commands ?? [];
    const pick = p.harness.command(all);
    if (!pick) return cell(2, "commands", "fail", `lists ${all.length}; none the suite can run (${all.slice(0, 8).map((c) => c.name).join(", ")})`);
    const at = p.frames().length;
    const t = token("CMD");
    const sent = await call<{ id: string }>(p, "command", { target: pick.target, name: pick.name, ...(pick.args ? { args: pick.args(t) } : {}) });
    if (!sent.ok) return cell(2, "commands", "fail", `command ${pick.name} refused: ${sent.code}: ${sent.error}`);
    ctx.commandId = sent.data.id;
    const settled = await until(() => (pick.expectToken ? anyRunHas(p, at, t) : runStarts(p, at).length > 0 || undefined), pick.expectToken ? ctx.turnMs : 5_000);
    // A command the harness answers without a turn (Jcode's rename) settles in command-state only.
    let kind = "unread";
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(300)) {
      const st = await call<{ state: { kind: string; message?: string } }>(p, "command-state", { id: sent.data.id });
      kind = st.ok ? `${st.data.state.kind}${st.data.state.message ? ` (${st.data.state.message.slice(0, 120)})` : ""}` : `unread (${st.error})`;
      if (!st.ok || !["queued", "taken"].includes(st.data.state.kind)) break;
    }
    return cell(2, "commands", settled || kind.startsWith("started") ? "pass" : "fail", `lists ${all.length}; ran ${pick.target} ${pick.name} -> ${kind}${pick.expectToken ? `, reply ${settled ? "carries" : "lacks"} the token` : ""}`);
  }],

  [3, "turn reply carries a token; an image is named", async (p, ctx) => {
    const t = token("TURN");
    const text = p.harness.prompt(`Reply with exactly this token and nothing else: ${t}`, `ECHO:${t}`);
    const r = await turnFor(p, text, t, ctx.turnMs);
    if (!r.sent.ok) return r.sent.code === "unimplemented" ? notServed(3, "turn", `${r.sent.code}: ${r.sent.error}`) : cell(3, "turn", "fail", `turn refused: ${r.sent.code}: ${r.sent.error}`);
    ctx.first = { id: r.sent.data.id, token: t, at: r.at };
    const saw = p.providerSaw?.(0).some((s) => s.includes(t));
    if (!r.replied) return cell(3, "turn", "fail", `no reply with the token in ${ctx.turnMs} ms${saw === false ? "; the provider never saw it" : ""}`);
    await until(() => idle(p), 30_000);
    const served = p.mesh.served(p.seat);
    if (!served?.images) return cell(3, "turn", "pass", `token in the reply${saw ? " and at the provider" : ""}; images not served`);
    const img = await turnFor(p, p.harness.prompt("What colour is this image? Answer with one word.", "describe"), p.providerSaw ? "IMAGE-SEEN red" : "red", ctx.turnMs, [{ mimeType: "image/png", data: redPng() }]);
    await until(() => idle(p), 30_000);
    const named = img.replied || (!p.providerSaw && anyRunHas(p, img.at, "Red"));
    return cell(3, "turn", named ? "pass" : "fail", `token in the reply${saw ? " and at the provider" : ""}; image ${img.sent.ok ? (named ? "named red" : "not named red") : `refused ${img.sent.ok ? "" : img.sent.error}`}`);
  }],

  [4, "a long reply streams", async (p, ctx) => {
    const at = p.frames().length;
    const t = token("SLOW");
    const r = await turnFor(p, p.harness.prompt(`Count from 1 to 60, one number per line, then write ${t}.`, `SLOW:8 ECHO:${t}`), t, ctx.turnMs);
    if (!r.sent.ok) return cell(4, "streaming", "fail", `turn refused: ${r.sent.error}`);
    // The run whose text carries the token is this turn's; read only its frames, after it finished.
    const run = [...runTexts(p, at)].find(([, text]) => text.includes(t))?.[0];
    const ended = (f: SeatFrame) => f.plane === "events" && f.runId === run && f.events.some((e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR");
    await until(() => p.frames().slice(at).some(ended) || undefined, ctx.turnMs);
    const content = p.frames().slice(at).filter((f) => f.plane === "events" && f.runId === run && f.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT"));
    const span = content.length ? content.at(-1)!.ts - content[0]!.ts : 0;
    const deltas = content.flatMap((f) => f.events.filter((e) => e.type === "TEXT_MESSAGE_CONTENT")).length;
    const ok = content.length > 3 && span >= 500;
    await until(() => idle(p), 30_000);
    const seen = `${content.length} content frames (${deltas} deltas) over ${span} ms`;
    if (!ok && p.harness.burstsNatively) return cell(4, "streaming", "no-evidence", `${seen}; ${p.harness.burstsNatively}`);
    return cell(4, "streaming", ok ? "pass" : "fail", seen);
  }],

  [5, "usage reports numbers", async (p) => {
    const u = await call<{ supported: boolean; context?: { used: number; size: number }; cost?: { amount: number } }>(p, "usage");
    if (!u.ok) return u.code === "unimplemented" ? notServed(5, "usage", `${u.code}: ${u.error}`) : cell(5, "usage", "fail", `${u.code}: ${u.error}`);
    if (!u.data.supported) return notServed(5, "usage", "supported: false");
    const has = u.data.context !== undefined || u.data.cost !== undefined;
    return cell(5, "usage", has ? "pass" : "fail", JSON.stringify({ context: u.data.context, cost: u.data.cost }));
  }],

  [6, "a second turn while one runs reads queued", async (p, ctx) => {
    const at = p.frames().length;
    const first = await call<{ id: string }>(p, "turn", { text: p.harness.prompt("Count slowly to 200 with a short pause between numbers.", "SLOW:40 HOLD") });
    if (!first.ok) return cell(6, "queued", "fail", `first turn refused: ${first.error}`);
    // The first turn is running once its run has started on the event plane, not only once presence
    // says working: a harness can show working before the turn reaches it.
    await until(() => (runStarts(p, at).length > 0 && p.mesh.presence(p.seat)?.status === "working") || undefined, ctx.turnMs);
    const t = token("QUEUED");
    const second = await call<{ id: string }>(p, "turn", { text: p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`) });
    if (!second.ok) return cell(6, "queued", "fail", `second turn refused: ${second.error}`);
    const st = await call<{ state: { kind: string } }>(p, "command-state", { id: second.data.id });
    ctx.queued = { id: second.data.id, token: t };
    const kind = st.ok ? st.data.state.kind : "unread";
    return cell(6, "queued", kind === "queued" ? "pass" : "fail", `second turn reads ${kind}`);
  }],

  [7, "interrupt stops the running turn, then the queued turn runs", async (p, ctx) => {
    const at = p.frames().length;
    const r = await call<{ state: string }>(p, "interrupt");
    if (!r.ok) return r.code === "unimplemented" ? notServed(7, "interrupt", `${r.code}: ${r.error}`) : cell(7, "interrupt", "fail", `${r.code}: ${r.error}`);
    const queued = ctx.queued;
    if (!queued) return cell(7, "interrupt", r.data.state === "interrupted" ? "pass" : "fail", `answered ${r.data.state}; no queued turn from cell 6`);
    const ran = await until(() => anyRunHas(p, at, queued.token), ctx.turnMs);
    await until(() => idle(p), 30_000);
    return cell(7, "interrupt", r.data.state === "interrupted" && ran ? "pass" : "fail", `answered ${r.data.state}; queued turn ${ran ? "then replied" : "did not reply"}`);
  }],

  [8, "set-model answers the new model; the next turn replies", async (p, ctx) => {
    if (p.harness.structured && p.providerSaw) return structuredModelSwitchProof(p, ctx);
    const target = ctx.otherModel;
    if (!target) return cell(8, "set-model", "no-evidence", p.providerSaw ? "the harness lists only its own catalog, so the mock route offers it no second model; COTAL_LIVE_MODEL_<HARNESS>_2 names one" : "no second model: set COTAL_LIVE_MODEL_<HARNESS>_2");
    const r = await call<{ model: string; variant?: string }>(p, "set-model", { model: target });
    if (!r.ok) return r.code === "unimplemented" ? notServed(8, "set-model", `${r.code}: ${r.error}`) : cell(8, "set-model", "fail", `${r.code}: ${r.error}`);
    const t = token("MODEL");
    const since = Date.now();
    const next = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
    await until(() => idle(p), 30_000);
    const atProvider = p.providerSaw ? p.harness.modelAtProvider?.(since) : undefined;
    const ok = r.data.model.includes(target.split("/").at(-1)!) && next.replied && (atProvider === undefined || atProvider.includes(target.split("/").at(-1)!));
    return cell(8, "set-model", ok ? "pass" : "fail", `answered ${r.data.model}; next turn ${next.replied ? "replied" : "did not reply"}${atProvider !== undefined ? `; provider saw ${atProvider}` : ""}`);
  }],

  [9, "history replay returns the first turn's reply", async (p, ctx) => {
    if (!ctx.first) return cell(9, "history", "fail", "no first turn (cell 3 failed)");
    const h = await p.mesh.frameHistory(p.seat);
    const text = h.frames.filter((f) => f.plane === "events").flatMap((f) => f.events).filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => String(e.delta ?? "")).join("");
    return cell(9, "history", text.includes(ctx.first.token) ? "pass" : "fail", `${h.frames.length} retained frames; first reply ${text.includes(ctx.first.token) ? "found" : "missing"}${h.payloadsUnread ? `; payloads unread: ${h.payloadsUnread}` : ""}`);
  }],

  [10, "askPermissions: a tool call asks; approve runs it, deny does not", async (p, ctx) => {
    if (!p.harness.supports.askPermissions) return notServed(10, "approvals", "the connector declares no askPermissions");
    const asking = await ctx.respawn({ askPermissions: true, name: `${p.seat.name}_ask` });
    const run = async (verdict: "allow" | "deny"): Promise<string> => {
      const file = `cotal-live-${verdict}-${randomBytes(3).toString("hex")}.txt`;
      const at = asking.frames().length;
      const sent = await call<{ id: string }>(asking, "turn", { text: asking.harness.writeFilePrompt(file) });
      if (!sent.ok) return `turn refused: ${sent.error}`;
      let prompt: { id: string } | undefined;
      for (const end = Date.now() + ctx.turnMs; Date.now() < end && !prompt; await sleep(300)) {
        const l = await call<{ open: { id: string; state: { kind: string } }[] }>(asking, "prompts");
        prompt = l.ok ? l.data.open.find((s) => s.state.kind === "open") : undefined;
      }
      if (!prompt) {
        const said = [...runTexts(asking, at).values()].join(" ").slice(0, 160);
        const saw = asking.providerSaw?.(0).length;
        return `no prompt opened (file written: ${ctx.fileExists(file)}; reply: ${JSON.stringify(said)}${saw !== undefined ? `; provider requests so far: ${saw}` : ""})`;
      }
      const read = await call<{ prompt: { digest: string; content: { options: { id: string; effect: string }[] } } }>(asking, "prompt", { id: prompt.id });
      if (!read.ok) return `prompt unreadable: ${read.error}`;
      const option = read.data.prompt.content.options.find((o) => (verdict === "allow" ? o.effect === "proceed" : o.effect === "refuse" || o.effect === "cancel"));
      if (!option) return `no ${verdict} option (${read.data.prompt.content.options.map((o) => o.id).join(",")})`;
      const answered = await call(asking, "prompt-answer", { id: prompt.id, digest: read.data.prompt.digest, option: option.id });
      if (!answered.ok) return `answer refused: ${answered.error}`;
      if (p.harness.structured) {
        const opposite = read.data.prompt.content.options.find((o) => o.id !== option.id);
        if (!opposite) return "the prompt offered no opposite decision";
        const conflicting = await call(asking, "prompt-answer", { id: prompt.id, digest: read.data.prompt.digest, option: opposite.id });
        if (conflicting.ok) return "a conflicting decision for the same prompt was accepted";
      }
      await until(() => runFinished(asking, at) || undefined, ctx.turnMs);
      await until(() => idle(asking), 30_000);
      const wrote = ctx.fileExists(file);
      if (verdict === "allow" && !wrote) {
        // What the harness handed back to the model as the tool's result, when the suite runs the provider.
        const after = asking.providerSaw?.(0).filter((t) => t.includes(file)).at(-1) ?? "";
        const tail = after.slice(after.lastIndexOf(file)).slice(0, 200);
        return `approved but the file is missing${tail ? ` (tool result as the model saw it: ${JSON.stringify(tail)})` : ""}`;
      }
      if (p.harness.structured && verdict === "allow" && ctx.fileText?.(file)?.trim() !== "done") return "approved tool did not write the expected sentinel once";
      return verdict === "allow" ? "ok" : (wrote ? "denied but the file was written" : "ok");
    };
    const allow = await run("allow");
    const deny = await run("deny");
    await asking.mesh.despawn(asking.seat).catch(() => {});
    return cell(10, "approvals", allow === "ok" && deny === "ok" ? "pass" : "fail", `approve: ${allow}; deny: ${deny}`);
  }],

  [11, "reasoningEvents: reasoning is published", async (p, ctx) => {
    if (!p.harness.supports.reasoningEvents) return notServed(11, "reasoning", "the connector declares no reasoningEvents");
    if (!p.harness.reasoningRoute) return cell(11, "reasoning", "no-evidence", "no model and route known to return reasoning on this run");
    const seat = await ctx.respawn({ reasoningEvents: true, ...(p.harness.reasoningVariant ? { variant: p.harness.reasoningVariant } : {}), name: `${p.seat.name}_think` });
    // A fresh seat may serve turn before its harness is idle and ready for one.
    await until(() => idle(seat), 60_000);
    const at = seat.frames().length;
    const t = token("THINK");
    const sent = await call(seat, "turn", { text: seat.harness.prompt(`Think about whether 391 is prime, then reply with ${t}.`, `THINK ECHO:${t}`) });
    const replied = Boolean(await until(() => anyRunHas(seat, at, t), ctx.turnMs));
    // A harness that publishes from its saved transcript (Claude Code) can publish the reasoning after
    // the reply's text, so the cell reads once the run has finished.
    await until(() => runFinished(seat, at) || undefined, 30_000);
    await until(() => seat.frames().slice(at).some((f) => f.events.some((e) => String(e.type).startsWith("REASONING"))) || undefined, 10_000);
    const reasoning = seat.frames().slice(at).some((f) => f.events.some((e) => String(e.type).startsWith("REASONING")));
    const ran = runStarts(seat, at).length > 0;
    const atProvider = seat.providerSaw?.(0).some((x) => x.includes(t));
    await seat.mesh.despawn(seat.seat).catch(() => {});
    const how = `${p.harness.reasoningVariant ? `variant ${p.harness.reasoningVariant}, ` : ""}turn ${sent.ok ? "accepted" : `refused (${sent.error})`}, run ${ran ? "started" : "never started"}, reply ${replied ? "carries" : "lacks"} the token${atProvider === undefined ? "" : `, provider ${atProvider ? "saw" : "never saw"} it`}`;
    return cell(11, "reasoning", reasoning ? "pass" : "fail", reasoning ? `REASONING_* events published; ${how}` : `no REASONING_* event; ${how}`);
  }],

  [12, "tool arguments and results on the payload rail", async (p, ctx) => {
    const file = `cotal-live-payload-${randomBytes(3).toString("hex")}.txt`;
    const at = p.frames().length;
    const sent = await call(p, "turn", { text: p.harness.writeFilePrompt(file) });
    if (!sent.ok) return cell(12, "payloads", "fail", `turn refused: ${sent.error}`);
    await until(() => runFinished(p, at) || undefined, ctx.turnMs);
    await until(() => idle(p), 30_000);
    const payload = await until(() => p.frames().slice(at).find((f) => f.plane === "payloads" && JSON.stringify(f.events).includes(file)), 10_000);
    const types = payload ? [...new Set(payload.events.map((e) => e.type))].join(",") : "";
    const paired = !p.harness.structured || Boolean(payload && p.frames().slice(at).some((f) => f.plane === "events" && f.runId === payload.runId && f.events.some((e) => e.type === "TOOL_CALL_START")));
    return cell(12, "payloads", payload && paired ? "pass" : "fail", payload ? `payload frame ${types} names the file; paired tool marker: ${paired}` : `no payload frame names ${file}; tool ran: ${ctx.fileExists(file)}`);
  }],

  [13, "sent: a second owner connection reads back the turn and any submitted command", async (p, ctx) => {
    const { first, commandId } = ctx;
    if (!first) return cell(13, "sent", "fail", "no turn receipt from cell 3");
    const runtime = p.mesh.presence(p.seat)?.runtime?.id;
    if (!runtime) return cell(13, "sent", "fail", "the original seat has no runtime");
    const mesh = await ctx.connectOwner();
    if (mesh === p.mesh) return cell(13, "sent", "fail", "reused the original owner connection");
    try {
      if (!await until(() => mesh.presence(p.seat)?.runtime?.id === runtime, 10_000))
        return cell(13, "sent", "fail", "no second owner connection to the original runtime");
      const other = { ...p, mesh };
      const s = await call<SentOutput>(other, "sent");
      if (!s.ok) return s.code === "unimplemented" ? notServed(13, "sent", `${s.code}: ${s.error}`) : cell(13, "sent", "fail", `${s.code}: ${s.error}`);
      const { items, dropped, accepted } = s.data;
      const turn = items.find((i) => i.id === first.id);
      const command = items.find((i) => i.id === commandId);
      if (turn?.kind !== "turn" || !turn.preview?.includes(first.token)) return cell(13, "sent", "fail", "the first turn does not match its receipt");
      if (commandId !== undefined && command?.kind !== "command") return cell(13, "sent", "fail", "the command receipt is missing");
      const detail = await call<SentItemOutput>(other, "sent-item", { id: first.id });
      const ok = s.data.runtime.id === runtime && items.length + dropped === accepted && turn.status === "started" &&
        detail.ok && detail.data.runtime.id === runtime && detail.data.id === first.id && detail.data.state.kind === "started" && detail.data.text?.includes(first.token);
      return cell(13, "sent", ok ? "pass" : "fail", `${items.length} items; turn ${turn.status}, detail ${detail.ok ? detail.data.state.kind : detail.code}; ${command?.kind === "command" ? `command ${command.name} ${command.status}` : "no command submitted"}`);
    } finally { await mesh.close(); }
  }],

  [14, "steer joins the running turn; stale and idle steers are refused", async (p, ctx) => {
    const served = p.mesh.served(p.seat);
    if (!served?.steer) {
      const probe = await call(p, "steer", { text: "x", run: { threadId: "t", runId: "r" }, key: steerKey() });
      return notServed(14, "steer", probe.ok ? "presence says not served, yet steer answered" : `${probe.code}: ${probe.error}`);
    }
    const idleRefusal = await call(p, "steer", { text: "nothing runs", run: { threadId: "t", runId: "none" }, key: steerKey() });
    const atIdle = p.frames().length;
    await sleep(1500);
    const noRunFromIdle = runStarts(p, atIdle).length === 0;
    const at = p.frames().length;
    await call(p, "turn", { text: p.harness.prompt("Count slowly to 100, then stop.", steerTurnDirective(served)) });
    const runFrame = await until(() => p.frames().slice(at).find((f) => f.plane === "events" && f.events.some((e) => e.type === "RUN_STARTED")), ctx.turnMs);
    if (!runFrame) return cell(14, "steer", "fail", "the long turn never started a run");
    const t = token("STEER");
    const key = steerKey();
    const steered = await call<{ id: string; delivered: string }>(p, "steer", { text: p.harness.prompt(`Also include ${t} in your reply.`, `ECHO:${t}`), run: { threadId: runFrame.threadId, runId: runFrame.runId }, key });
    const pendingDetail = !steered.ok && steered.code === "unavailable" ? validatedSteerStateDetail(steered.details) : undefined;
    let settledViaPending: "started" | "refused" | "unknown" | "unsettled" | undefined;
    if (pendingDetail?.state === "pending") {
      settledViaPending = await waitPendingSteer(p, pendingDetail.id, key, ctx.turnMs);
      if (settledViaPending === "unsettled") {
        await call(p, "interrupt");
        await until(() => idle(p), 30_000);
        return cell(14, "steer", "no-evidence", `NOT REACHED: steer-pending-unsettled id=${pendingDetail.id}`);
      }
    }
    const accepted = steered.ok || settledViaPending === "started";
    const landed = accepted && (p.providerSaw ? Boolean(await until(() => p.providerSaw!(0).some((x) => x.includes(t)) || undefined, ctx.turnMs)) : Boolean(await until(() => anyRunHas(p, at, t), ctx.turnMs)));
    const runsAfterSteer = new Set(runStarts(p, at)).size;
    await call(p, "interrupt");
    await until(() => idle(p), 30_000);
    const stale = await call(p, "steer", { text: "late", run: { threadId: runFrame.threadId, runId: runFrame.runId }, key: steerKey() });
    // Revision 8 reserves a `steer` kind in `sent` and revision 9 does not require an agent to list
    // one, so a listing is reported, not required.
    const s = await call<SentOutput>(p, "sent");
    const found = s.ok && s.data.items.some((i) => i.kind === "steer" && i.key === key && (pendingDetail === undefined || i.id === pendingDetail.id));
    const ok = !idleRefusal.ok && noRunFromIdle && landed && runsAfterSteer === 1 && !stale.ok;
    const steerLabel = steered.ok ? steered.data.delivered : pendingDetail?.state === "pending" ? `pending->${settledViaPending}` : steered.error;
    return cell(14, "steer", ok ? "pass" : "fail", `idle: ${idleRefusal.ok ? "accepted" : idleRefusal.code}, no run started: ${noRunFromIdle}; steer: ${steerLabel}, landed: ${landed}, runs: ${runsAfterSteer}; stale: ${stale.ok ? "accepted" : stale.code}; listed in sent: ${found}`);
  }],

  [15, "options list; set-option changes a setting with its effect", async (p, ctx) => {
    const o = await call<{ supported: boolean; options?: SessionOption[] }>(p, "options");
    if (!o.ok) return o.code === "unimplemented" ? notServed(15, "options", `${o.code}: ${o.error}`) : cell(15, "options", "fail", `${o.code}: ${o.error}`);
    if (!o.data.supported) return notServed(15, "options", "supported: false");
    const list = o.data.options ?? [];
    const settable = list.filter((x) => !x.locked);
    const shown = list.map((x) => `${x.id}=${String(x.value)}${x.locked ? " (locked)" : ""}`).join(", ");
    if (!settable.length) return cell(15, "options", "pass", `lists only locked options: ${shown}`);
    const effects: string[] = [];
    let ok = true;
    for (const opt of settable) {
      const effect = p.harness.optionEffect?.[opt.id];
      if (!effect) {
        effects.push(`${opt.id}: no effect check in this suite`);
        ok = false;
        continue;
      }
      const r = await effect(p, ctx, (value) => call(p, "set-option", { id: opt.id, value }));
      effects.push(`${opt.id}: ${r}`);
      if (!r.startsWith("ok")) ok = false;
    }
    return cell(15, "options", ok ? "pass" : "fail", `${shown}; ${effects.join("; ")}`);
  }],
  [16, "native discovery and second owner connection", async (p, ctx) => {
    if (p.harness.structured) return claudeNativeDiscovery(p, ctx);
    const catalog = await nativeRead(p, "catalog");
    if (!catalog.ok) return nativeUnavailable(16, "native discovery", catalog);
    const kinds = catalog.data.items.map((row) => row.kind).join(",");
    const settings = catalog.data.items.find((row) => row.kind === "settings");
    const expected = `extensions,sessions,history,checkpoints${(ctx.piSettingsExpected ?? !!settings) ? ",settings" : ""}`;
    const other = await ctx.connectOwner();
    try {
      const again = await nativeRead({ ...p, mesh: other }, "catalog");
      const unsupported = await nativeRead(p, "mcp");
      const sessionsEntry = catalog.data.items.find((row) => row.kind === "sessions");
      const ok = AGENT_CONTRACTS["native-controls"].output.validate(catalog.data) &&
        kinds === expected && sessionsEntry?.writable === true && settings?.writable !== true &&
        p.mesh.served(p.seat)?.nativeControls === true && p.mesh.served(p.seat)?.nativeActions === true &&
        again.ok && JSON.stringify(again.data) === JSON.stringify(catalog.data) && !unsupported.ok && unsupported.code === "unimplemented";
      if (ok && p.providerSaw && ctx.piVersion && ctx.piVersion !== "0.79.10")
        return await piModelChoicesProof(p, ctx, catalog.data.runtime.id, other);
      return cell(16, "native discovery", ok ? "pass" : "fail", `catalog ${kinds}; second owner connection ${again.ok}; stock MCP ${unsupported.ok ? "answered" : unsupported.code}`);
    } finally { await other.close(); }
  }],
  [17, "pi native catalog is restricted to the owner caller", async (p, ctx) => {
    const catalog = await nativeRead(p, "catalog");
    if (!catalog.ok) return nativeUnavailable(17, "native owner admission", catalog);
    const denied = await ctx.nativeObserverRefused?.(p.seat, catalog.data.runtime.id);
    const privateRows = catalog.data.items.every((r) => Object.keys(r).every((key) => key === "kind" || key === "writable"));
    return cell(17, "native owner admission", denied && privateRows ? "pass" : "fail", `restricted static observer denied ${denied === true}; discovery holds only kind and writable ${privateRows}`);
  }],
  [18, "pi stock MCP is not served", async (p) => nativeKindRefusal(p, 18, "mcp")],
  [19, "pi effective resources distinguish skills from extensions", async (p) => {
    const found = await nativeRead(p, "extensions");
    if (!found.ok) return nativeUnavailable(19, "native extensions", found);
    const rows = found.data.items;
    const fixture = !p.providerSaw || rows.some((row) => row.category === "skill" && row.title === "live-pi-proof");
    const closed = rows.every((row) => ["skill", "extension"].includes(row.category) && row.actions.length === 0 && !row.origin && !row.version);
    return cell(19, "native extensions", fixture && closed ? "pass" : "fail", `${rows.length} effective resources; fixture present ${fixture}; no package or reload offers ${closed}`);
  }],
  [20, "pi history pages the launch-owned saved transcript", async (p, ctx) => piHistoryProof(p, ctx)],
  [21, "pi checkpoints describe conversation points only", async (p, ctx) => piCheckpointProof(p, ctx)],
  [22, "pi native settings cannot widen launch permissions", async (_p, ctx) => piOptionProof(ctx)],
  [23, "pi stock tasks are not served", async (p) => nativeKindRefusal(p, 23, "tasks")],
  [24, "pi native session rename", async (p, ctx) => {
    const catalog = await nativeRead(p, "catalog");
    if (!catalog.ok) return nativeUnavailable(24, "native runtime fence", catalog);
    const stale = await nativeRead(p, "catalog", { runtimeId: `${catalog.data.runtime.id}-old` });
    if (stale.ok || stale.code !== "failed-precondition") return cell(24, "native runtime fence", "fail", `wrong runtime ${stale.ok ? "answered" : stale.code}`);
    return piRenameProof(ctx);
  }],
  [25, "Claude Code structured launch, native images and terminal refusal", async (parent, ctx) => {
    if (!parent.harness.structured) return notServed(25, "structured launch", "this seat did not select structured Claude Code");
    const p = await ctx.respawn({ name: "claude_structured_proof" });
    try { return await structuredLaunchProof(p, ctx); }
    finally { await p.mesh.despawn(p.seat).catch(() => {}); }
  }],
  [29, "steer same-key replay returns the same id and current state with no second delivery", async (p, ctx) => {
    const served = p.mesh.served(p.seat);
    if (!served?.steer) {
      const probe = await call(p, "steer", { text: "x", run: { threadId: "t", runId: "r" }, key: steerKey() });
      return notServed(29, "steer replay", probe.ok ? "presence says not served, yet steer answered" : `${probe.code}: ${probe.error}`);
    }
    const at = p.frames().length;
    await call(p, "turn", { text: p.harness.prompt("Count slowly to 100, then stop.", steerTurnDirective(served)) });
    const runFrame = await until(() => p.frames().slice(at).find((f) => f.plane === "events" && f.events.some((e) => e.type === "RUN_STARTED")), ctx.turnMs);
    if (!runFrame) return cell(29, "steer replay", "fail", "the long turn never started a run");
    const t = token("STEER-REPLAY");
    const key = steerKey();
    const args = { text: p.harness.prompt(`Also include ${t} in your reply.`, `ECHO:${t}`), run: { threadId: runFrame.threadId, runId: runFrame.runId }, key };
    const first = await call<{ id: string; delivered: string }>(p, "steer", args);
    const firstDetail = !first.ok && first.code === "unavailable" ? validatedSteerStateDetail(first.details) : undefined;
    const firstId = first.ok ? first.data.id : firstDetail?.state === "pending" ? firstDetail.id : undefined;
    if (!firstId) {
      await call(p, "interrupt");
      await until(() => idle(p), 30_000);
      return cell(29, "steer replay", "fail", `initial steer refused: ${first.ok ? "missing id" : `${first.code}: ${first.error}`}`);
    }
    const replay = await call<{ id: string; delivered: string }>(p, "steer", args);
    const replayDetail = !replay.ok && replay.code === "unavailable" ? validatedSteerStateDetail(replay.details) : undefined;
    const replaySameId = replay.ok ? replay.data.id === firstId : replayDetail?.id === firstId;
    const replayStateOk = replay.ok
      ? replay.data.delivered === "running-turn"
      : replayDetail?.state === "pending" || replayDetail?.state === "handed-over";
    let settledOk = replay.ok;
    let postSettleOk = replay.ok;
    if (!replay.ok && replayDetail?.state === "pending") {
      const settled = await waitPendingSteer(p, firstId, key, ctx.turnMs);
      if (settled === "unsettled") {
        await call(p, "interrupt");
        await until(() => idle(p), 30_000);
        return cell(29, "steer replay", "no-evidence", `NOT REACHED: steer-replay-pending-unsettled id=${firstId}`);
      }
      settledOk = settled === "started";
      const after = await call<{ id: string; delivered: string }>(p, "steer", args);
      postSettleOk = after.ok && after.data.id === firstId && after.data.delivered === "running-turn";
    }
    const sawReceipt = p.providerSaw
      ? Boolean(await until(() => p.providerSaw!(0).some((x) => x.includes(t)) || undefined, ctx.turnMs))
      : Boolean(await until(() => anyRunHas(p, at, t), ctx.turnMs));
    await sleep(300);
    const deliveries = p.providerSaw ? p.providerSaw(0).filter((x) => x.includes(t)).length : (sawReceipt ? 1 : 0);
    const runsAfterSteer = new Set(runStarts(p, at)).size;
    const s = await call<SentOutput>(p, "sent");
    const sentRows = s.ok ? s.data.items.filter((i) => i.kind === "steer" && i.key === key) : [];
    const sentSingle = !s.ok || (sentRows.length <= 1 && (sentRows.length === 0 || sentRows[0]!.id === firstId));
    await call(p, "interrupt");
    await until(() => idle(p), 30_000);
    const ok = replaySameId && replayStateOk && settledOk && postSettleOk && sawReceipt && deliveries === 1 && runsAfterSteer === 1 && sentSingle;
    return cell(29, "steer replay", ok ? "pass" : "fail", `sameId=${replaySameId} replayStateOk=${replayStateOk} settled=${settledOk} postSettle=${postSettleOk} deliveries=${deliveries} runs=${runsAfterSteer} sentRows=${sentRows.length}`);
  }],

  [30, "a text turn after an image turn is not told it saw an image", async (p, ctx) => {
    const name = "image then text";
    if (!p.providerSaw || !p.nativeInput) return cell(30, name, "no-evidence", "the operator route has no scripted provider to read the request from");
    if (!p.mesh.served(p.seat)?.images) return notServed(30, name, "this seat does not serve images");
    const img = await turnFor(p, p.harness.prompt("What colour is this image? Answer with one word.", "describe"), "IMAGE-SEEN red", ctx.turnMs, [{ mimeType: "image/png", data: redPng() }]);
    await until(() => idle(p), 30_000);
    if (!img.sent.ok || !img.replied) return cell(30, name, "no-evidence", "the image turn was not named, so the text turn after it proves nothing");
    const t = token("TEXT-AFTER-IMAGE");
    const text = await turnFor(p, p.harness.prompt(`Reply with ${t} and nothing else.`, `ECHO:${t}`), t, ctx.turnMs);
    await until(() => idle(p), 30_000);
    if (!text.sent.ok) return cell(30, name, "fail", `text turn refused: ${text.sent.code}: ${text.sent.error}`);
    if (!text.replied) return cell(30, name, "fail", `no reply with the token in ${ctx.turnMs} ms`);
    const reply = [...runTexts(p, text.at).values()].find((s) => s.includes(t)) ?? "";
    const seen = p.nativeInput(t);
    const clean = !reply.includes("IMAGE-SEEN");
    const textOnly = seen.length > 0 && seen.every((input) => input.images === 0);
    const kept = seen.some((input) => input.historyImages > 0);
    const facts = `reply ${JSON.stringify(reply.slice(0, 60))}; requests carrying the token ${seen.length}; last message images ${seen.map((input) => input.images).join(",") || "none"}; earlier image still in the history ${kept}`;
    if (!clean) return cell(30, name, "fail", `the text turn's reply claims an image: ${facts}`);
    return cell(30, name, textOnly && kept ? "pass" : "no-evidence", textOnly && kept ? facts : `the request did not show a text-only last message over a history holding the image: ${facts}`);
  }],

  // A harness that serves a native checkpoint restore supplies this cell (nativeCells); it runs last
  // and on its own seat, so its rewind changes no history another cell reads.
  [31, "native checkpoint restore", async () => cell(31, "native checkpoint restore", "not-served", "this harness supplies no restore cell")],
];

export type PiReadKind = "catalog" | NativeKind;
export type PiRead<K extends PiReadKind> = Extract<NativeControlsOutput, { kind: K }>;

export function nativeRead<K extends PiReadKind>(p: SeatProbe, kind: K, args: Record<string, unknown> = {}) {
  const runtimeId = p.mesh.optionsCounter?.(p.seat)?.runtime ?? p.mesh.promptCounter(p.seat)?.runtime ?? "unknown";
  return call<PiRead<K>>(p, "native-controls", { runtimeId, kind, ...args });
}

const nativeSeq = (p: SeatProbe): number => p.mesh.nativeCounter?.(p.seat)?.seq ?? -1;

export async function settledItem(p: SeatProbe, id: string): Promise<SentItemOutput | undefined> {
  for (const end = Date.now() + 25_000; Date.now() < end; await sleep(350)) {
    const result = await call<SentItemOutput>(p, "sent-item", { id });
    if (!result.ok) return undefined;
    if (!["queued", "taken"].includes(result.data.state.kind)) return result.data;
  }
  return undefined;
}

export async function claudeCompactProof(parent: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "Claude native Compact";
  if (!parent.providerSaw || !ctx.delayNextMockReply) return cell(21, name, "no-evidence", "the compact fixture requires the scripted provider");
  const p = await ctx.respawn({ name: "claude_native_compact_proof" });
  try { return await compactFixture(p, ctx); }
  finally { await p.mesh.despawn(p.seat).catch(() => {}); }
}

async function compactFixture(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "Claude native Compact";
  const run = async () => {
    const sent = await call<{ id: string }>(p, "command", { target: "command", name: "compact" });
    return sent.ok ? settledItem(p, sent.data.id) : undefined;
  };
  const start = Date.now();
  const list = await call<{ commands?: { name: string; target: string }[] }>(p, "commands");
  const offered = list.ok && list.data.commands?.some((c) => c.name === "compact" && c.target === "command");
  const plain = await call<{ id: string }>(p, "turn", { text: "/compact" });
  const wrong = await call<{ id: string }>(p, "command", { target: "command", name: "compact", args: "unexpected argument" });
  const refused = async (result: typeof plain) => {
    if (!result.ok) return result.code === "failed-precondition";
    const item = await settledItem(p, result.data.id);
    return item?.state.kind === "refused" && item.state.code === "failed-precondition";
  };
  const [plainRefused, argsRefused] = await Promise.all([refused(plain), refused(wrong)]);
  const blank = await run();
  const noEffect = blank?.state.kind === "started" && blank.output === "Claude Code did not report a compaction." && p.providerSaw?.(start).length === 0;
  if (!offered || !plainRefused || !argsRefused || !noEffect) {
    return cell(21, name, "fail", `listed ${offered}; plain slash refused ${plainRefused}; args refused ${argsRefused}; empty without effect ${noEffect}`);
  }
  const fixture = "A synthetic note for the compact fixture. ".repeat(90);
  for (let i = 0; i < 3; i++) {
    const t = token(`CLAUDE-COMPACT-${i}`);
    const turn = await turnFor(p, p.harness.prompt(`${fixture} Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
    if (!turn.replied || !await until(() => idle(p), 10_000)) return cell(21, name, "fail", "fixture turn did not finish");
  }
  const seq = nativeSeq(p), at = p.frames().length;
  const delay = 10_000;
  ctx.delayNextMockReply?.(delay);
  const calledAt = Date.now();
  const applied = await run();
  const elapsed = Date.now() - calledAt;
  const confirmed = applied?.state.kind === "started" && applied.output === "Conversation compacted.";
  if (!confirmed || elapsed < delay) return cell(21, name, "fail", `delayed Compact did not confirm (${elapsed} ms, seat present ${!!p.mesh.presence(p.seat)})`);
  const refreshed = await until(() => nativeSeq(p) > seq, 5_000);
  const privateRun = runStarts(p, at).length === 0;
  const t = token("CLAUDE-AFTER-COMPACT");
  const successor = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
  return cell(21, name, refreshed && privateRun && successor.replied ? "pass" : "fail",
    `empty without effect ${noEffect}; delayed Compact confirmed in ${elapsed} ms; native view changed ${Boolean(refreshed)}; no event run ${privateRun}; next turn replied ${successor.replied}`);
}

async function taskViewAfter(p: SeatProbe, seq: number, count: number): Promise<{ seq: number; view: PiRead<"tasks"> } | undefined> {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const next = await until(() => nativeSeq(p) > seq ? nativeSeq(p) : false, Math.max(0, end - Date.now()));
    if (next === undefined) return undefined;
    seq = next;
    const view = await nativeRead(p, "tasks");
    if (view.ok && view.data.items.length === count) return { seq, view: view.data };
  }
  return undefined;
}

export async function claudeTasksProof(p: SeatProbe): Promise<CellResult> {
  const name = "Claude live background tasks";
  if (!p.providerSaw) return cell(23, name, "no-evidence", "the background task fixture requires the scripted provider");
  const now = Date.now();
  const seq = nativeSeq(p);
  const [discovery, before] = await Promise.all([nativeRead(p, "catalog"), nativeRead(p, "tasks")]);
  const quiet = p.providerSaw(now).length === 0;
  if (seq < 0 || !discovery.ok || !discovery.data.items.some((r) => r.kind === "tasks" && r.writable) || !before.ok || before.data.items.length) {
    return cell(23, name, "fail", "the fresh seat did not serve an empty task view with targeted stop");
  }
  const marker = "private-claude-task-fixture-description";
  const start = (ordinal: number) => {
    const args = { command: "sleep 45", description: `${marker}-${ordinal}`, run_in_background: true };
    return call(p, "turn", { text: p.harness.prompt("Start the background fixture.", `TOOL:Bash:${JSON.stringify(args)} ECHO:TASK-${ordinal}`) });
  };
  if (!(await start(1)).ok) return cell(23, name, "fail", "the first background turn was refused");
  const first = await taskViewAfter(p, seq, 1);
  const target = first?.view.items[0]?.id;
  if (!first || !target || !(await start(2)).ok) return cell(23, name, "fail", "the second background turn could not start");
  const live = await taskViewAfter(p, first.seq, 2);
  if (!live) return cell(23, name, "fail", "the owner did not see two live background commands");
  const rows = live.view.items;
  const sibling = rows.find(row => row.id !== target);
  const safe = !!sibling && new Set(rows.map(row => row.title)).size === 2 && rows.every(row => row.taskType === "background" && row.state === "running" &&
    row.actions.some(offer => offer.action === "task-stop" && offer.availability === "enabled")) && !JSON.stringify([live.view, p.mesh.presence(p.seat)]).includes(marker);
  if (!safe || !sibling) return cell(23, name, "fail", "task offers or privacy did not match the two live commands");
  const stop = (view: PiRead<"tasks">, resourceId: string, key = steerKey()) =>
    call<NativeActionOutput>(p, "native-action", { runtimeId: view.runtime.id, revision: view.revision, resourceId, key, action: "task-stop", args: {} });
  const key = steerKey();
  const ended = await stop(live.view, target, key);
  const state = await call<NativeActionOutput>(p, "native-action-state", { runtimeId: live.view.runtime.id, key });
  const remaining = await taskViewAfter(p, live.seq, 1);
  const scoped = remaining?.view.items[0]?.id === sibling.id && remaining.view.revision !== live.view.revision;
  const stale = await stop(live.view, target);
  if (ended.ok && ended.data.state.status === "applied" && state.ok && state.data.state.status === "applied" && scoped && remaining) {
    const last = await stop(remaining.view, sibling.id);
    const empty = last.ok && last.data.state.status === "applied" && await taskViewAfter(p, remaining.seq, 0);
    if (quiet && !stale.ok && stale.code === "failed-precondition" && empty)
      return cell(23, name, "pass", "two opaque stop offers; exact task stopped and read back; sibling preserved; stale request refused; discovery quiet");
  }
  return cell(23, name, "fail", `target stop ${ended.ok ? ended.data.state.status : ended.code}; outcome ${state.ok ? state.data.state.status : state.code}; sibling preserved ${scoped}`);
}

async function piRenameProof(ctx: RunCtx): Promise<CellResult> {
  const name = "native session rename";
  if (!ctx.piJournals) return cell(24, name, "no-evidence", "the real provider route does not inspect the operator's session store");
  const p = await ctx.respawn({ name: "pi_native_rename" });
  try {
    const t = token("PI-RENAME");
    const turn = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
    if (!turn.replied || !await until(() => idle(p), 30_000)) return cell(24, name, "fail", "fixture turn did not finish");
    const catalog = await nativeRead(p, "catalog");
    const sessions = await nativeRead(p, "sessions");
    const row = sessions.ok && sessions.data.items[0];
    const before = ctx.piJournals();
    if (!catalog.ok || !sessions.ok || !row || !row.current || ![...before.values()].some((text) => text.includes(t)))
      return cell(24, name, "fail", "the launch's saved session did not reach the owner view");
    const { runtime, revision } = sessions.data;
    const writable = catalog.data.items.some((item) => item.kind === "sessions" && item.writable) &&
      row.actions.some((offer) => offer.action === "session-rename" && offer.availability === "enabled");
    const bad = await call<NativeActionOutput>(p, "native-action", {
      runtimeId: runtime.id, revision, resourceId: row.id, key: steerKey(), action: "session-rename", args: { title: "/compact" },
    });
    const afterBad = ctx.piJournals();
    const unchangedOnBad = before.size === afterBad.size && [...before].every(([file, text]) => afterBad.get(file) === text);
    const badRefused = bad.ok && bad.data.state.status === "refused" && bad.data.state.code === "bad-request";
    const fresh = await nativeRead(p, "sessions");
    if (!fresh.ok) return cell(24, name, "fail", "could not reread sessions after refused rename");
    const key = steerKey();
    const title = token("Pi renamed");
    const args = { runtimeId: runtime.id, revision: fresh.data.revision, resourceId: row.id, key, action: "session-rename", args: { title } };
    const other = await ctx.connectOwner();
    try {
      const peer = { ...p, mesh: other };
      const [a, b] = await Promise.all([call<NativeActionOutput>(p, "native-action", args), call<NativeActionOutput>(peer, "native-action", args)]);
      const applied = [a, b].filter((r) => r.ok && r.data.state.status === "applied").length;
      const repeat = [a, b].filter((r) => !r.ok && r.code === "failed-precondition").length;
      const state = await call<NativeActionOutput>(peer, "native-action-state", { runtimeId: runtime.id, key });
      const reread = await nativeRead(peer, "sessions");
      const readBack = reread.ok && reread.data.items[0]?.title === title;
      const persisted = [...ctx.piJournals().values()].filter((text) => text.includes(title)).length === 1;
      const stale = await call(p, "native-action", { ...args, key: steerKey(), args: { title: token("Stale") } });
      const ok = writable && badRefused && unchangedOnBad && applied === 1 && repeat === 1 &&
        state.ok && state.data.state.status === "applied" && readBack && persisted && !stale.ok && stale.code === "failed-precondition";
      return cell(24, name, ok ? "pass" : "fail",
        `writable ${writable}; command title refused ${badRefused} (unchanged ${unchangedOnBad}); racing owners applied ${applied}, repeat refused ${repeat}; read back ${readBack}; persisted once ${persisted}; stale refused ${!stale.ok}`);
    } finally { await other.close(); }
  } finally { await p.mesh.despawn(p.seat).catch(() => {}); }
}

export function nativeUnavailable(n: number, name: string, refusal: { code?: string; error: string }): CellResult {
  return refusal.code === "unimplemented" && process.env.COTAL_LIVE_STATIC_AUTH !== "1"
    ? notServed(n, name, refusal.error)
    : cell(n, name, "fail", `${refusal.code}: ${refusal.error}`);
}

export async function nativeKindRefusal(p: SeatProbe, n: number, kind: NativeKind): Promise<CellResult> {
  const unsupported = await nativeRead(p, kind);
  return !unsupported.ok && unsupported.code === "unimplemented"
    ? notServed(n, `native ${kind}`, unsupported.error)
    : cell(n, `native ${kind}`, "fail", unsupported.ok ? "returned a view" : `${unsupported.code}: ${unsupported.error}`);
}

async function piHistoryProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const sessions = await nativeRead(p, "sessions");
  if (!sessions.ok) return nativeUnavailable(20, "native history", sessions);
  const [active] = sessions.data.items;
  if (sessions.data.items.length !== 1 || !active?.current) return cell(20, "native history", "fail", "expected only the launch-owned active session");
  const t = token("PI-SAVED");
  const turn = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
  if (!turn.replied || !await until(() => idle(p), 30_000)) return cell(20, "native history", "fail", "fixture turn did not finish");
  await nativeRead(p, "sessions");
  const foreign = await nativeRead(p, "history", { resourceId: "not_an_owned_session" });
  const messages = await nativeHistoryPages(p, active.id, t);
  return cell(20, "native history", messages > 1 && !foreign.ok && foreign.code === "not-found" ? "pass" : "fail", `${messages} ordered pages through the assistant token; unrelated handle refused ${!foreign.ok}`);
}

async function nativeHistoryPages(p: SeatProbe, resourceId: string, marker: string): Promise<number> {
  let cursor: string | undefined;
  let revision: string | undefined;
  const ids = new Set<string>();
  for (let i = 0; i < 128; i++) {
    const response = await nativeRead(p, "history", { resourceId, limit: 1, ...(cursor ? { cursor } : {}) });
    if (!response.ok) return 0;
    const { items, nextCursor } = response.data;
    if (revision !== undefined && revision !== response.data.revision) return 0;
    revision = response.data.revision;
    const row = items[0];
    if (items.length !== 1 || !row || ids.has(row.id)) return 0;
    ids.add(row.id);
    if (row.role === "assistant" && row.text.includes(marker)) return i + 1;
    if (!nextCursor) return 0;
    cursor = nextCursor;
  }
  return 0;
}

async function piCheckpointProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const before = await nativeRead(p, "checkpoints");
  if (!before.ok) return nativeUnavailable(21, "native checkpoints", before);
  const t = token("PI-CHECKPOINT");
  const turn = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
  if (!turn.replied || !await until(() => idle(p), 30_000)) return cell(21, "native checkpoints", "fail", "fixture turn did not finish");
  const after = await nativeRead(p, "checkpoints");
  const wrongArgs = await call<{ id: string }>(p, "command", { target: "command", name: "compact", args: "unexpected" });
  const argsItem = wrongArgs.ok ? await settledItem(p, wrongArgs.data.id) : undefined;
  const compactSent = await call<{ id: string }>(p, "command", { target: "command", name: "compact" });
  const compactItem = compactSent.ok ? await settledItem(p, compactSent.data.id) : undefined;
  const compactOk = argsItem?.state.kind === "refused" && argsItem.state.code === "failed-precondition" &&
    compactItem?.state.kind === "started" &&
    (compactItem.output === "Pi did not compact this conversation." || compactItem.output === "Conversation compacted.");
  const ok = after.ok && after.data.revision !== before.data.revision && after.data.items.length > before.data.items.length &&
    after.data.items.every((r) => r.checkpointType === "conversation" && r.filesAffected === undefined && r.actions.length === 0) && compactOk;
  return cell(21, "native checkpoints", ok ? "pass" : "fail", `a new native conversation point appeared ${ok}; typed compact ${compactOk}; no file restore or preview offer`);
}

async function piOptionProof(ctx: RunCtx): Promise<CellResult> {
  const p = await ctx.respawn({ name: "pi_native_ask_locked", askPermissions: true });
  try {
    const started = Date.now();
    const settings = await nativeRead(p, "settings");
    const rows = settings.ok ? settings.data.items : [];
    const expected = ctx.piSettingsExpected ?? settings.ok;
    const readOnly = settings.ok && AGENT_CONTRACTS["native-controls"].output.validate(settings.data) && rows.every((r) =>
      (r.setting === "auto-compaction" || r.setting === "auto-retry") && typeof r.value === "boolean" && r.scope === "session" && !r.editable && !r.actions.length);
    const fixture = !p.providerSaw || (rows.length === 2 && rows.some((r) => r.setting === "auto-compaction" && r.value === false) &&
      rows.some((r) => r.setting === "auto-retry" && r.value === true));
    const quiet = !p.providerSaw || p.providerSaw(started).length === 0;
    const native = expected ? readOnly && fixture : !settings.ok && settings.code === "unimplemented";
    const widened = await call(p, "set-option", { id: "ask-before-tools", value: false });
    const options = await call<{ options?: SessionOption[] }>(p, "options");
    const opt = options.ok && options.data.options?.find((r) => r.id === "ask-before-tools");
    const ok = native && quiet && !widened.ok && opt && opt.value === true;
    return cell(22, "native settings", ok ? "pass" : "fail", `native settings ${settings.ok ? `${rows.map((r) => r.setting).join(",")}; read-only ${readOnly}; fixture ${fixture}` : settings.code}; quiet ${quiet}; locked ask-before-tools ${widened.ok ? "widened" : widened.code}`);
  } finally { await p.mesh.despawn(p.seat).catch(() => {}); }
}

async function structuredModelSwitchProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "structured model and effort switch";
  const at = Date.now(), frames = p.frames().length;
  const medium = await call<{ model: string; variant?: string }>(p, "set-model", { model: "sonnet", variant: "medium" });
  if (!medium.ok) return cell(8, name, "fail", `model and medium effort refused: ${medium.code}: ${medium.error}`);
  const high = await call<{ model: string; variant?: string }>(p, "set-model", { variant: "high" });
  if (!high.ok) return cell(8, name, "fail", `high effort not confirmed: ${high.code}: ${high.error}`);
  const quiet = p.providerSaw?.(at).length === 0 && runStarts(p, frames).length === 0;
  const applied = medium.data.model.includes("sonnet") && medium.data.variant === "medium" &&
    high.data.model === medium.data.model && high.data.variant === "high";
  const marker = token("CLAUDE-MODEL");
  const next = await turnFor(p, p.harness.prompt(`Reply with ${marker}.`, `ECHO:${marker}`), marker, ctx.turnMs);
  const atProvider = p.harness.modelAtProvider?.(at)?.split(",").includes(medium.data.model);
  return cell(8, name, quiet && applied && next.replied && atProvider ? "pass" : "fail",
    `model and both efforts confirmed ${applied}; no inference before explicit turn ${quiet}; next turn replied ${next.replied}; provider saw new model ${atProvider}`);
}

async function structuredModelReadProof(p: SeatProbe, ctx: RunCtx, runtimeId: string): Promise<CellResult> {
  const name = "structured native model choices";
  const at = Date.now(), frames = p.frames().length;
  const args = { query: " OPUS " };
  const first = await call<ModelChoicesOutput>(p, "model-choices", args);
  if (!first.ok) return cell(16, name, "fail", `model-choices refused: ${first.code}`);
  const empty = await call<ModelChoicesOutput>(p, "model-choices", { query: "no-such-fixture-model" });
  const other = await ctx.connectOwner();
  try {
    const again = await call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", args);
    const same = again.ok && JSON.stringify(again.data) === JSON.stringify(first.data);
    const row = first.data.items[0];
    const listed = first.data.items.length === 1 && row?.model === "opus" && row.variants.includes("high") && !first.data.more;
    const pinned = runtimeId === first.data.runtime.id && AGENT_CONTRACTS["model-choices"].output.validate(first.data);
    const noMatch = empty.ok && empty.data.items.length === 0;
    const denied = await ctx.nativeObserverRefused?.(p.seat, runtimeId, "model-choices");
    const quiet = p.providerSaw?.(at).length === 0 && runStarts(p, frames).length === 0;
    return cell(16, name, listed && pinned && same && noMatch && denied !== false && quiet ? "pass" : "fail",
      `listed ${listed}; closed and pinned ${pinned}; second owner ${same}; empty search ${noMatch}; observer refused ${denied}; no turn ${quiet}`);
  } finally { await other.close(); }
}

async function claudeNativeDiscovery(parent: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const p = await ctx.respawn({ name: "claude_native_read_proof" });
  try { return await structuredNativeReadProof(p, ctx); }
  finally { await p.mesh.despawn(p.seat).catch(() => {}); }
}

async function structuredNativeReadProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const runtimeId = await until(() => p.mesh.optionsCounter?.(p.seat)?.runtime, 5_000);
  if (!runtimeId) return cell(16, "native discovery", "fail", "the fresh structured seat has no runtime pin");
  const started = Date.now();
  const serves = p.mesh.served(p.seat);
  const read = (kind: string) => call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind });
  const catalog = await read("catalog");
  if (!catalog.ok || catalog.data.kind !== "catalog") return cell(16, "native discovery", "fail", `native catalog: ${catalog.ok ? "wrong kind" : catalog.code}`);
  const models = p.providerSaw ? await structuredModelReadProof(p, ctx, runtimeId) : undefined;
  if (models && models.verdict !== "pass") return models;
  const { items } = catalog.data;
  const available = ["mcp", "settings", "rules", "hooks"].every((kind) => items.some((entry) => entry.kind === kind)) && !items.some((entry) => entry.kind === "limits");
  const pinnedCatalog = catalog.data.runtime.id === runtimeId && /^[A-Za-z0-9_-]{16,64}$/.test(catalog.data.revision);
  const [mcp, limits, settings, stale, usage] = await Promise.all([
    read("mcp"), read("limits"), read("settings"), call(p, "native-controls", { runtimeId: "stale-runtime", kind: "catalog" }), call<UsageOutput>(p, "usage"),
  ]);
  const mcpView = mcp.ok && mcp.data.kind === "mcp" ? mcp.data : undefined;
  const server = mcpView?.items.find((row) => row.title === "cotal" && row.connection === "connected");
  const context = usage.ok && usage.data.supported && usage.data.context !== undefined && usage.data.context.size > 0;
  const beforeExtensions = await read("extensions");
  const unobserved = !items.some((entry) => entry.kind === "extensions") && !beforeExtensions.ok && beforeExtensions.code === "unimplemented";
  const limitsRefused = !limits.ok && limits.code === "unimplemented";
  const settingsView = settings.ok && settings.data.kind === "settings" ? settings.data : undefined;
  const mode = settingsView?.items.some((row) => row.setting === "permission-mode" && row.value === "default" && !row.editable);
  const preferences = !p.providerSaw || Boolean(settingsView &&
    [["auto-memory", false], ["show-turn-duration", true], ["spinner-tips", false], ["update-channel", "stable"]].every(([id, value]) =>
      settingsView.items.some((row) => row.setting === id && row.value === value && !row.editable && !row.actions.length && row.scope === "session")) &&
    !JSON.stringify([settingsView, p.mesh.presence(p.seat), p.frames()]).includes("private-claude-settings-fixture"));
  const write = server && mcpView && await call(p, "native-action", { runtimeId, revision: mcpView.revision, key: steerKey(), action: "mcp-disable", resourceId: server.id, args: {} });
  const readOnly = Boolean(write && !write.ok && write.code === "unimplemented" && items.some(entry => entry.kind === "tasks" && entry.writable) &&
    items.every(entry => entry.writable === (entry.kind === "tasks" || entry.kind === "sessions")));
  const second = await ctx.connectOwner();
  let sameServer = false;
  try {
    const pinned = await until(() => second.optionsCounter?.(p.seat)?.runtime, 5_000);
    const after = pinned === runtimeId && await call<NativeControlsOutput>({ ...p, mesh: second }, "native-controls", { runtimeId, kind: "mcp" });
    sameServer = Boolean(after && after.ok && after.data.kind === "mcp"
      && after.data.items.some((row) => row.id === server?.id && row.connection === "connected"));
  } finally { await second.close(); }
  const staleRefused = !stale.ok && stale.code === "failed-precondition";
  const policy = p.providerSaw ? await structuredPolicyProof(p, runtimeId) : true;
  const quiet = p.providerSaw?.(started).length === 0 || p.providerSaw === undefined;
  const saved = p.providerSaw ? await structuredSavedReadProof(p, ctx, runtimeId, items.map(({ kind }) => kind)) : { ok: true, detail: "not observed outside fixture" };
  const extensions = p.providerSaw ? await structuredExtensionsProof(p, ctx, runtimeId) : true;
  const ok = serves?.nativeControls === true && serves.nativeActions === true && available && pinnedCatalog && server && context && limitsRefused && mode && preferences && readOnly && sameServer && staleRefused && quiet && policy && saved.ok && unobserved && extensions;
  return cell(16, "native discovery", ok ? "pass" : "fail", `${models ? `models: ${models.detail}; ` : ""}owner settings ${p.providerSaw ? preferences : "not observed"}; owner policy reads ${p.providerSaw ? policy : "not observed"}; catalog ${available}, pinned ${pinnedCatalog}, MCP ${Boolean(server)}, context ${context}, limits refused ${limitsRefused}, mode ${mode}, write refused ${readOnly}, second owner ${sameServer}, stale refused ${staleRefused}, quiet ${p.providerSaw ? quiet : "not observed"}; saved: ${saved.detail}; extensions unobserved before turn ${unobserved}, owner snapshot ${p.providerSaw ? extensions : "not observed"}`);
}

async function structuredPolicyProof(p: SeatProbe, runtimeId: string): Promise<boolean> {
  const [rules, hooks] = await Promise.all(["rules", "hooks"].map((kind) =>
    call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind })));
  if (!rules?.ok || rules.data.kind !== "rules" || !hooks?.ok || hooks.data.kind !== "hooks") return false;
  const rule = rules.data.items.find((row) => row.subject === "Read" && row.effect === "deny" && row.scope === "profile");
  const launch = rules.data.items.find((row) => row.subject === "EnterPlanMode" && row.effect === "deny" && row.scope === "session");
  const hook = hooks.data.items.find((row) => row.event === "PreCompact" && row.scope === "profile");
  const rows = [...rules.data.items, ...hooks.data.items];
  return Boolean(rule && launch && hook && rows.every((row) => !row.editable && !row.actions.length) &&
    !/private-claude-(policy|hook)-fixture/.test(JSON.stringify([rules.data, hooks.data, p.mesh.presence(p.seat), p.frames()])));
}

async function structuredExtensionsProof(p: SeatProbe, ctx: RunCtx, runtimeId: string): Promise<boolean> {
  const started = Date.now();
  const catalog = await call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind: "catalog" });
  if (!catalog.ok || catalog.data.kind !== "catalog" || !catalog.data.items.some((row) => row.kind === "extensions" && !row.writable)) return false;
  const input = { runtimeId, kind: "extensions", limit: 32 };
  const list = await call<NativeControlsOutput>(p, "native-controls", input);
  if (!list.ok || list.data.kind !== "extensions" || list.data.runtime.id !== runtimeId) return false;
  const { items, revision } = list.data;
  const plugin = items.find((row) => row.category === "plugin" && row.title === "live-claude-init-plugin");
  const skill = items.some((row) => row.category === "skill" && row.title === "live-claude-init-plugin:proof");
  const privateRows = !JSON.stringify(p.mesh.presence(p.seat)).includes("live-claude-init-plugin") &&
    !JSON.stringify(p.frames()).includes("private-plugin-fixture-market");
  const namesOnly = items.every((row) => row.scope === "session" && row.description === "Reported at session initialization." && !row.actions.length && row.title !== "live-claude-disabled-plugin" &&
    row.enabled === undefined && row.origin === undefined && row.version === undefined) && !JSON.stringify(list).includes("private-plugin-fixture-market");
  const first = await call<NativeControlsOutput>(p, "native-controls", { ...input, limit: 1 });
  const next = first.ok && "nextCursor" in first.data && first.data.nextCursor &&
    await call<NativeControlsOutput>(p, "native-controls", { ...input, limit: 1, cursor: first.data.nextCursor });
  const paged = first.ok && first.data.kind === "extensions" && first.data.items[0]?.id === items[0]?.id &&
    next && next.ok && next.data.kind === "extensions" && next.data.items[0]?.id === items[1]?.id && next.data.revision === first.data.revision;
  const second = await ctx.connectOwner();
  try {
    const same = await call<NativeControlsOutput>({ ...p, mesh: second }, "native-controls", input);
    const write = plugin && await call(p, "native-action", { runtimeId, revision, resourceId: plugin.id, action: "extension-enable", key: steerKey(), args: {} });
    return Boolean(plugin && skill && namesOnly && privateRows && paged && same.ok && JSON.stringify(same.data) === JSON.stringify(list.data) &&
      write && !write.ok && write.code === "unimplemented" && p.providerSaw?.(started).length === 0);
  } finally { await second.close(); }
}

async function structuredSavedReadProof(p: SeatProbe, ctx: RunCtx, runtimeId: string, kinds: readonly string[]): Promise<{ ok: boolean; detail: string }> {
  if (!kinds.includes("sessions") || !kinds.includes("history")) return { ok: false, detail: "qualified catalog is missing saved reads" };
  const read = (kind: "sessions" | "history" | "checkpoints", extra: Record<string, unknown> = {}) =>
    call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind, ...extra });
  const blank = await read("checkpoints");
  if (!blank.ok || blank.data.kind !== "checkpoints" || blank.data.items.length || !kinds.includes("checkpoints")) {
    return { ok: false, detail: `fresh checkpoints unavailable (${blank.ok ? "shape or catalog" : blank.code})` };
  }
  const tokens = [token("CLAUDE-NATIVE-HISTORY-FIRST"), token("CLAUDE-NATIVE-HISTORY-SECOND")];
  for (const mark of tokens) {
    const turn = await turnFor(p, p.harness.prompt(`Reply with ${mark}.`, `ECHO:${mark}`), mark, ctx.turnMs);
    if (!turn.replied || !await until(() => idle(p), 10_000)) return { ok: false, detail: "fixture turn did not settle" };
  }
  const started = Date.now();
  const listed = await read("sessions", { limit: 32 });
  const current = listed.ok && listed.data.kind === "sessions" && listed.data.items.find((row) => row.current && row.state === "active");
  if (!current) return { ok: false, detail: `current session unavailable (${listed.ok ? "no row" : listed.code})` };
  const firstPoint = await read("checkpoints", { limit: 1 });
  if (!firstPoint.ok || firstPoint.data.kind !== "checkpoints" || !firstPoint.data.nextCursor)
    return { ok: false, detail: `checkpoint page unavailable (${firstPoint.ok ? "no cursor" : firstPoint.code})` };
  const nextPoint = await read("checkpoints", { cursor: firstPoint.data.nextCursor });
  if (!nextPoint.ok || nextPoint.data.kind !== "checkpoints") return { ok: false, detail: `second checkpoint unavailable (${nextPoint.ok ? "shape" : nextPoint.code})` };
  const points = [...firstPoint.data.items, ...nextPoint.data.items];
  const pointsOk = points.length === 2 && new Set(points.map((row) => row.id)).size === 2 &&
    firstPoint.data.revision === nextPoint.data.revision && firstPoint.data.revision !== blank.data.revision &&
    !nextPoint.data.nextCursor && points.every((row) => row.sessionId === current.id && row.checkpointType === "conversation" &&
      row.title === "Conversation point" && !row.actions.length && !row.description && row.filesAffected === undefined) &&
    tokens.every((mark) => !JSON.stringify(points).includes(mark));
  const foreign = await read("history", { resourceId: "foreign-resource-does-not-exist" });
  const refused = !foreign.ok && foreign.code === "not-found";
  let cursor: string | undefined, revision: string | undefined;
  const ids = new Set<string>(), replies: string[] = [];
  for (let i = 0; i < 12; i++) {
    const page = await read("history", { resourceId: current.id, limit: 1, ...(cursor ? { cursor } : {}) });
    if (!page.ok || page.data.kind !== "history" || page.data.items.length !== 1 || (revision && revision !== page.data.revision)) {
      return { ok: false, detail: `history page ${i + 1} refused or changed (${page.ok ? "shape" : page.code})` };
    }
    revision = page.data.revision;
    const row = page.data.items[0]!;
    ids.add(row.id);
    if (row.role === "assistant") replies.push(row.text);
    cursor = page.data.nextCursor;
    if (cursor) continue;
    const renamed = await structuredRenameProof(p, runtimeId);
    const quiet = p.providerSaw?.(started).length === 0;
    const ordered = replies.length === tokens.length && replies.every((reply, at) => reply.includes(tokens[at]!));
    return { ok: quiet && refused && ordered && ids.size === 4 && i === 3 && pointsOk && renamed.ok,
      detail: `history rows ${i + 1}, ordered replies ${ordered}, unknown resource refused ${refused}, two private conversation points ${pointsOk}, quiet ${quiet}; ${renamed.detail}` };
  }
  return { ok: false, detail: "history did not end within the fixture bound" };
}

/** Rename is offered on the seat's own session only, refuses a command-shaped title, lands through
 *  Claude's guarded `rename_session`, refuses the title the session already has, and never puts the
 *  title in the view. */
async function structuredRenameProof(p: SeatProbe, runtimeId: string): Promise<{ ok: boolean; detail: string }> {
  type Sessions = Extract<NativeControlsOutput, { kind: "sessions" }>;
  const sessions = async (): Promise<Sessions | undefined> => {
    const read = await call<NativeControlsOutput>(p, "native-controls", { runtimeId, kind: "sessions", limit: 32 });
    return read.ok && read.data.kind === "sessions" ? read.data : undefined;
  };
  const rename = (view: Sessions, resourceId: string, title: string) => call<NativeActionOutput>(p, "native-action",
    { runtimeId, revision: view.revision, key: steerKey(), action: "session-rename", resourceId, args: { title } });
  const refusedWith = (answer: Awaited<ReturnType<typeof rename>>, code: string): boolean =>
    answer.ok ? answer.data.state.status === "refused" && "code" in answer.data.state && answer.data.state.code === code : answer.code === code;
  const view = await sessions();
  const own = view?.items.find((row) => row.current);
  if (!view || !own) return { ok: false, detail: "rename: no current session row" };
  const offered = own.actions.some((offer) => offer.action === "session-rename" && offer.availability === "enabled") &&
    view.items.every((row) => row.current || row.actions.length === 0);
  const command = refusedWith(await rename(view, own.id, "/clear"), "bad-request");
  const title = token("Conformance name");
  const applied = await rename(view, own.id, title);
  const after = await sessions();
  const again = after?.items.find((row) => row.current);
  const repeat = after && again ? refusedWith(await rename(after, again.id, title), "failed-precondition") : false;
  const withheld = Boolean(after) && again?.title === own.title && !JSON.stringify(after).includes(title);
  const landed = applied.ok && applied.data.state.status === "applied";
  return { ok: offered && command && landed && repeat && withheld,
    detail: `rename offered on the current row only ${offered}, command title refused ${command}, applied ${applied.ok ? applied.data.state.status : applied.code}, same title refused ${repeat}, title withheld ${withheld}` };
}

async function structuredLaunchProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
    const refused = await p.mesh.input(p.seat, "This must not reach Claude Code").then(() => false, (error: unknown) => failCode(error) === "unimplemented");
    const attach = p.attachRefused?.() === true;
    const steer = await call(p, "steer", { text: "This must not reach Claude Code", run: { threadId: "t", runId: "r" }, key: steerKey() });
    const t = token("STRUCTURED-IMAGE");
    const image = await turnFor(p, p.harness.prompt(`Reply with ${t} and name this image's color.`, `ECHO:${t}`), p.nativeInput ? "IMAGE-SEEN red" : t, ctx.turnMs, [{ mimeType: "image/png", data: redPng() }]);
    if (!image.sent.ok) return cell(25, "structured launch", "fail", `image turn refused: ${image.sent.code}: ${image.sent.error}`);
    const color = image.replied && Boolean(await until(() => [...runTexts(p, image.at).values()].some((s) => s.includes(t) && /red/i.test(s)), ctx.turnMs));
    const native = p.nativeInput?.(t);
    const nativeImage = native !== undefined && native.some((input) => input.images === 1);
    const privateText = !p.frames().slice(image.at).some((f) => f.plane === "events" && f.events.some((e) => e.type === "TEXT_MESSAGE_START" && e.role === "user"));
    await until(() => idle(p), 30_000);
    const toolToken = token("STRUCTURED-MCP");
    const tool = await turnFor(p, p.harness.prompt(`Call the cotal_orientation tool, then reply with ${toolToken}.`, `ECHO:${toolToken}`), toolToken, ctx.turnMs);
    const meshTool = tool.replied && Boolean(await until(() => p.frames().slice(tool.at).some((f) => f.plane === "events" && f.events.some((e) => e.type === "TOOL_CALL_START" && String(e.toolCallName).endsWith("cotal_orientation"))), ctx.turnMs));
    const ok = refused && attach && !steer.ok && steer.code === "unimplemented" && color && privateText && meshTool && p.discoveryQuiet !== false && (native === undefined || nativeImage);
    return cell(25, "structured launch", ok ? "pass" : "fail", `input refused ${refused}, attach refused ${attach}, steer ${steer.ok ? "accepted" : steer.code}, assistant token and color ${color}, native image ${native === undefined ? "not observed" : nativeImage}, Cotal tool ${meshTool}, private user text ${privateText}, quiet discovery ${p.discoveryQuiet ?? "not observed"}${!color ? `; matching native requests ${native?.length ?? 0}, assistant text ${JSON.stringify([...runTexts(p, image.at).values()][0]?.slice(0, 80) ?? "")}` : ""}`);
}

/** Run every cell in order, one at a time; a cell that throws is a fail naming the error. Between
 *  cells the seat is brought back to idle, by an interrupt if a cell left a turn running, so one
 *  cell's leftover turn is not charged to the next. */
export async function runCells(p: SeatProbe, ctx: RunCtx, only?: ReadonlySet<number>): Promise<CellResult[]> {
  const out: CellResult[] = [];
  const opencode = p.harness.name === "opencode";
  const dedicated = opencode ? OPENCODE_NATIVE_CELLS : p.harness.name === "hermes" ? HERMES_NATIVE_CELLS : undefined;
  const cells = dedicated ? [...CELLS.filter(([n]) => (n < 16 || n > 24) && !(opencode && n === 29)), ...dedicated].sort(([a], [b]) => a - b) : CELLS;
  for (const [n, listed, listedRun] of cells) {
    // A harness with its own native cells runs them as cells 16 to 24 in place of the listed ones.
    // OpenCode also replaces cell 29, and a harness can supply cell 31: no other harness runs it.
    const own = (n >= 16 && n <= 24) || n === 31 ? p.harness.nativeCells?.[n] : undefined;
    if (n === 31 && !own) continue;
    if (n === 16 && !own && !dedicated && p.harness.name !== "pi" && !p.harness.structured) continue;
    if (n >= 17 && n <= 24 && !own && !dedicated && p.harness.name !== "pi") continue;
    const [name, run] = own ?? [listed, listedRun];
    if (n === 25 && !p.harness.structured && !only?.has(n)) continue;
    if (only && !only.has(n)) continue;
    try {
      out.push(await run(p, ctx));
    } catch (e) {
      out.push(cell(n, name, "fail", `threw: ${message(e)}`));
    }
    console.log(`  ${out.at(-1)!.verdict.padEnd(11)} ${n}. ${name}: ${out.at(-1)!.detail}`);
    // Cell 6 leaves its queued turn for cell 7 on purpose.
    if (n !== 6) await settle(p);
  }
  return out;
}

async function settle(p: SeatProbe): Promise<void> {
  if (await until(() => idle(p), 20_000)) return;
  await call(p, "interrupt");
  await until(() => idle(p), 30_000);
}
