/**
 * The `sent` and `sent-item` commands of an agent's `agent` endpoint (SPEC 13.22, revision 8): a
 * read-back store of what the owner sent this agent during one endpoint open, so a reload, a second
 * device or `session/load` can show it.
 *
 * The store is fed by the command lane. It keeps at most {@link AGENT_SENT_ITEMS_MAX} items and
 * {@link AGENT_SENT_BODY_BYTES_MAX} bytes of bodies, the UTF-8 of each item's stored text and answer,
 * evicting ended items oldest first and never an unfinished one. `sent` lists every kept item in one
 * reply, so a list is the whole retained set: `items.length + dropped === accepted`. `sent-item`
 * returns one item's state with its message, its text and a command's answer, each cut to fit the
 * agent endpoint's floor when it must be. Rows come only from `sent`; a detail carries no row.
 *
 * On a mesh that does not authenticate the owner the store keeps nothing and both commands answer
 * `unimplemented`: the `owner` word is self-asserted there (SPEC 13.21).
 */
import {
  AGENT_CONTRACTS, AGENT_QUEUE_ORDER_MAX, AGENT_SENT_BODY_BYTES_MAX, AGENT_SENT_ITEMS_MAX, AGENT_SENT_PREVIEW_MAX, AGENT_SENT_RUN_ID_MAX, EpEnvelopeError, processRuntime, sentItemDefect, sentListDefect,
  type CommandIdInput, type CommandState, type CommandTarget, type EpPrincipalCommandDef, type EpPrincipalServeContext,
  type SentCut, type SentItem, type SentItemOutput, type SentOutput, type SentRun,
} from "@cotal-ai/core";

/** The `sent-item` reply is cut to fit this many bytes, the agent endpoint's floor, whatever the
 *  serving connection allows, so any caller whose path carries the floor receives it. */
export const SENT_ITEM_REPLY_CEILING = 524288;

/**
 * Admission stops while fewer than this many `seq` steps remain below `MAX_SAFE_INTEGER`, so every
 * step an admitted item can still need fits: a take and an end for each of 9 unfinished entries, two
 * late reports for each of the 128 kept items, and two steps for each of revision 9's 5 steers. The
 * steer lane holds at most that many steers waiting at once (`STEER_PENDING_MAX`), plus the one being
 * handed over. A steer's row takes no late `output` report and at most one late `run`, the message
 * its words show as, so the two steps the reserve keeps for each kept row cover that and the step
 * that settles it. Each queued item can also be promoted once, and the held command released once.
 */
export const SENT_SEQ_RESERVE = 9 * 2 + AGENT_SENT_ITEMS_MAX * 2 + 5 * 2 + AGENT_QUEUE_ORDER_MAX + 1;

/** What the lane tells the store. A turn its Manager admitted with attachments starts `held`. */
export type SentAdmission =
  | { kind: "turn"; id: string; text: string; images: number; published: boolean; held?: true }
  | { kind: "command"; id: string; target: CommandTarget; name: string; args: string }
  | { kind: "steer"; id: string; text: string; key: string; run: { threadId: string; runId: string } };

/** The store's view of what a seat may report late about one item: the run its turn shows in, and
 *  a command's answer. */
export interface SentReports {
  /** The item's turn shows in this run. Ignored for an id the store has evicted. */
  run(id: string, run: SentRun): void;
  /** A command answered with `output`. Ignored for an id the store has evicted. */
  output(id: string, output: string): void;
}

interface Body {
  /** The stored body, normalised and possibly cut. */
  text: string;
  /** Its UTF-8 bytes, as stored. */
  bytes: number;
  /** The UTF-8 bytes the agent accepted. */
  of: number;
}

interface Row {
  id: string;
  n: number;
  at: string;
  kind: "turn" | "command" | "steer";
  state: CommandState;
  text?: Body;
  output?: Body;
  run?: SentRun;
  /** Late reports taken after admission stopped, at most two. */
  lateAfterStop: number;
  turn?: { preview?: string; images: number; published: boolean };
  command?: { target: CommandTarget; name: string; args: boolean };
  steer?: { preview: string; key: string };
}

const enc = new TextEncoder();
const utf8 = (s: string): number => enc.encode(s).length;

/** A body as the store takes it: lone surrogates become U+FFFD, so the UTF-8 size is exact and every
 *  string the store gives back is well formed. */
function normalise(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** The longest prefix of `s` that is at most `max` UTF-8 bytes, cut at a code point. */
function cutToBytes(s: string, max: number): string {
  if (max <= 0) return "";
  if (utf8(s) <= max) return s;
  let out = "";
  let used = 0;
  for (const cp of s) {
    const b = utf8(cp);
    if (used + b > max) break;
    out += cp;
    used += b;
  }
  return out;
}

/** The first {@link AGENT_SENT_PREVIEW_MAX} code points, undefined for an empty text. */
function previewOf(text: string): string | undefined {
  if (text === "") return undefined;
  return Array.from(text).slice(0, AGENT_SENT_PREVIEW_MAX).join("");
}

const isRunToken = (s: unknown): s is string =>
  typeof s === "string" && /^[^\s\p{C}]+$/u.test(s) && Array.from(s).length <= AGENT_SENT_RUN_ID_MAX;

/** Whether a late `run` report may land on `kept`. A steer's run is the one it was for, fixed at
 *  admission, so a report may only add the message its words show as, once. */
function runLands(kept: Row | undefined, run: SentRun): boolean {
  if (kept?.kind !== "steer") return true;
  return run.messageId !== undefined && kept.run?.messageId === undefined && kept.run?.threadId === run.threadId && kept.run?.runId === run.runId;
}

export interface SentStoreOptions {
  /** Whether the seat's connection authenticates its owner. Otherwise the store keeps nothing. */
  authed: boolean;
  /** Called after every change a list would show, with the presence counter. */
  changed?(sent: { waiting: number; seq: number }): void;
  warn?(message: string): void;
  /** The highest value `seq` may reach. Tests lower it to exercise the reserve. */
  seqMax?: number;
  /** The `seq` the store starts at: above every `seq` an earlier store of this runtime used (SPEC
   *  13.22). Defaults to 0. */
  seqStart?: number;
  /** The clock, for `at`. */
  now?(): Date;
}

/** The read-back store and its two handlers. */
export interface SentStore extends SentReports {
  /** Whether the store keeps items, so the seat serves `sent` and `sent-item`. */
  readonly serves: boolean;
  /** Record an item the lane accepted, before its reply. False when admission has stopped, and the
   *  lane then refuses the request `resource-exhausted`. */
  admit(item: SentAdmission): boolean;
  /** Record a lane state change for a kept id. */
  state(id: string, state: CommandState): void;
  /** The presence counter. */
  presence(): { waiting: number; seq: number };
  reordered(): void;
  reorderPublish(): void;
  cursor(): number;
  canReorder(): boolean;
  /** The two handlers, which answer `unimplemented` when the store keeps nothing. */
  readonly handlers: EpPrincipalCommandDef[];
}

/** The runtime a reply answers under: this process, as the request reached it. */
export const sentRuntimeOf = (ctx: EpPrincipalServeContext): SentOutput["runtime"] =>
  ({ id: ctx.principal.runtimeId, startedAt: processRuntime(ctx.principal.uid).startedAt });

/** One row as the `sent` list shows it. Pure over the row, so it lives beside the store rather than
 *  inside it: the list's shape is a property of a row, not of one store's lifetime. */
function itemOf(r: Row): SentItem {
  const code = r.state.kind === "refused" || r.state.kind === "unknown" ? { code: r.state.code } : {};
  const base = { id: r.id, n: r.n, status: r.state.kind, ...code, at: r.at, ...(r.run ? { run: r.run } : {}) };
  if (r.kind === "turn") {
    const t = r.turn!;
    return { ...base, kind: "turn", ...(t.preview !== undefined ? { preview: t.preview } : {}), ...(t.images > 0 ? { images: t.images } : {}), ...(t.published ? { published: true as const } : {}) };
  }
  if (r.kind === "steer") return { ...base, kind: "steer", preview: r.steer!.preview, key: r.steer!.key };
  const c = r.command!;
  return { ...base, kind: "command", target: c.target, name: c.name, ...(c.args ? { args: true as const } : {}), ...(r.output ? { output: { bytes: r.output.of } } : {}) };
}

/** Make a store. Its lifetime is the endpoint open that made it (SPEC 13.22). */
export function createSentStore(o: SentStoreOptions): SentStore {
  const rows = new Map<string, Row>();
  const seqMax = o.seqMax ?? Number.MAX_SAFE_INTEGER;
  const now = o.now ?? (() => new Date());
  let seq = o.seqStart ?? 0;
  let accepted = 0;
  let dropped = 0;
  let bodyBytes = 0;
  /** Whether fewer than the reserve's steps remain: admission has stopped, and each kept row may take
   *  at most two more reports. `seq` only grows, so once true it stays true, whatever step got it
   *  there: an admission, a state change or a late report (SPEC 13.22). */
  const inReserve = (): boolean => seqMax - seq <= SENT_SEQ_RESERVE;

  const waiting = (): number => [...rows.values()].filter((r) => r.state.kind === "queued" || r.state.kind === "held").length;
  const presence = (): { waiting: number; seq: number } => ({ waiting: waiting(), seq });
  /** One step: apply, then move `seq` once, then tell the watcher. Refused at the bound. */
  function step(apply: () => void): boolean {
    if (seq >= seqMax) return false;
    apply();
    seq++;
    o.changed?.(presence());
    return true;
  }
  const unfinished = (r: Row): boolean => r.state.kind === "held" || r.state.kind === "queued" || r.state.kind === "taken";
  const bytesOf = (r: Row): number => (r.text?.bytes ?? 0) + (r.output?.bytes ?? 0);

  /** Evict ended rows, oldest `n` first, never `keep`, until `rowsNeeded` rows and `bytesNeeded`
   *  bytes are free or no ended row is left. */
  function makeRoom(rowsNeeded: number, bytesNeeded: number, keep?: string): void {
    for (const r of [...rows.values()].sort((a, b) => a.n - b.n)) {
      if (AGENT_SENT_ITEMS_MAX - rows.size >= rowsNeeded && AGENT_SENT_BODY_BYTES_MAX - bodyBytes >= bytesNeeded) return;
      if (unfinished(r) || r.id === keep) continue;
      rows.delete(r.id);
      bodyBytes -= bytesOf(r);
      dropped++;
    }
  }

  /** Store `raw` in the room left after making room, cut at a code point. The string is normalised
   *  once, here, and the caller takes a preview from the same normalised string. */
  function store(raw: string, keep?: string): Body & { normalised: string } {
    const text = normalise(raw);
    const of = utf8(text);
    makeRoom(0, of, keep);
    const kept = cutToBytes(text, AGENT_SENT_BODY_BYTES_MAX - bodyBytes);
    const bytes = utf8(kept);
    bodyBytes += bytes;
    return { text: kept, bytes, of, normalised: text };
  }

  function admit(item: SentAdmission): boolean {
    if (!o.authed) return true;
    if (inReserve() || seq + 1 + SENT_SEQ_RESERVE > seqMax) return false;
    return step(() => {
      makeRoom(1, 0);
      const raw = item.kind === "command" ? item.args : item.text;
      const stored = raw !== "" ? store(raw) : undefined;
      // A steer is handed to a running turn at once, so it is never queued and has no cancel.
      const first: "taken" | "held" | "queued" = item.kind === "steer" ? "taken" : item.kind === "turn" && item.held ? "held" : "queued";
      const row: Row = {
        id: item.id, n: ++accepted, at: now().toISOString(), kind: item.kind, state: { kind: first }, lateAfterStop: 0,
        ...(stored ? { text: { text: stored.text, bytes: stored.bytes, of: stored.of } } : {}),
        ...(item.kind === "steer" ? { run: { threadId: item.run.threadId, runId: item.run.runId } } : {}),
      };
      // The preview is taken from the same normalised original the body is stored from.
      if (item.kind === "turn")
        row.turn = { ...(stored ? { preview: previewOf(stored.normalised) } : {}), images: item.images, published: item.published };
      else if (item.kind === "steer") row.steer = { preview: previewOf(stored!.normalised)!, key: item.key };
      else row.command = { target: item.target, name: item.name, args: raw !== "" };
      rows.set(row.id, row);
    });
  }

  function state(id: string, next: CommandState): void {
    const r = rows.get(id);
    if (!r) return;
    step(() => { r.state = next; });
  }

  /** A late report. Within the reserve, at most two per row, so the reserve covers them and every
   *  take and end a kept row still needs. */
  function late(id: string, apply: (r: Row) => void): void {
    const r = rows.get(id);
    if (!r) return;
    const reserved = inReserve();
    if (reserved && r.lateAfterStop >= 2) return;
    if (step(() => apply(r)) && reserved) r.lateAfterStop++;
  }

  const reports: SentReports = {
    run(id, run) {
      if (!isRunToken(run?.threadId) || !isRunToken(run?.runId) || (run.messageId !== undefined && !isRunToken(run.messageId)) || !runLands(rows.get(id), run)) return;
      late(id, (r) => { r.run = { threadId: run.threadId, runId: run.runId, ...(run.messageId !== undefined ? { messageId: run.messageId } : {}) }; });
    },
    output(id, output) {
      const r = rows.get(id);
      if (!r || r.kind !== "command" || typeof output !== "string") return;
      late(id, (row) => {
        // The replaced answer's bytes are credited before room is made for the new one.
        if (row.output) bodyBytes -= row.output.bytes;
        row.output = undefined;
        const { text, bytes, of } = store(output, row.id);
        row.output = { text, bytes, of };
      });
    },
  };

  function sent(ctx: EpPrincipalServeContext): SentOutput {
    const out: SentOutput = { runtime: sentRuntimeOf(ctx), seq, accepted, dropped, items: [...rows.values()].sort((a, b) => a.n - b.n).map(itemOf) };
    const defect = sentListDefect(out);
    if (defect) throw new EpEnvelopeError("internal", `this agent's read-back list failed its own check: ${defect}`, undefined, "not-executed");
    return out;
  }

  function sentItem(ctx: EpPrincipalServeContext): SentItemOutput {
    const { id } = ctx.request.args as unknown as CommandIdInput;
    const r = rows.get(id);
    if (!r) throw new EpEnvelopeError("not-found", `this agent keeps no sent item ${id}`, undefined, "not-executed");
    const out = fitDetail({ runtime: sentRuntimeOf(ctx), seq, id, state: r.state }, { output: r.output, text: r.text }, (data) => ctx.replyFits(data, SENT_ITEM_REPLY_CEILING));
    const defect = sentItemDefect(out, id, r.turn?.preview ?? r.steer?.preview);
    if (defect) throw new EpEnvelopeError("internal", `this agent's read-back item failed its own check: ${defect}`, undefined, "not-executed");
    return out;
  }

  const unimplemented = (): never => {
    throw new EpEnvelopeError("unimplemented", "this agent keeps no read-back copy: its mesh does not authenticate its owner", undefined, "not-executed");
  };
  const handlers: EpPrincipalCommandDef[] = [
    { command: "sent", contract: AGENT_CONTRACTS.sent, handler: (ctx) => (o.authed ? sent(ctx) : unimplemented()) },
    { command: "sent-item", contract: AGENT_CONTRACTS["sent-item"], handler: (ctx) => (o.authed ? sentItem(ctx) : unimplemented()) },
  ];

  return {
    serves: o.authed, admit, state, presence, handlers, ...reports,
    cursor: () => seq,
    canReorder: () => !inReserve(),
    reordered: () => { seq++; },
    reorderPublish() {
      try { o.changed?.(presence()); }
      catch (error) {
        try { o.warn?.(`presence does not show the read-back store: ${String(error)}`); }
        catch { /* The order and its receipt are already committed. */ }
      }
    },
  };
}

/**
 * Fill a `sent-item` reply's bodies, `output` then `text`, as long as `fits` allows (SPEC 13.22).
 * Each body takes its stored form if the reply fits with it, else the longest shorter code-point
 * prefix that fits. Each candidate is priced as the smallest complete reply over every form of each
 * later body (its stored form, or empty), so the one shared `cut` object is counted as it will be. A
 * body is marked `{ of, kept }` exactly when the reply returns less than the agent accepted.
 */
export function fitDetail(
  head: { runtime: { id: string; startedAt: number }; seq: number; id: string; state: CommandState },
  bodies: { output?: Body; text?: Body },
  fits: (data: unknown) => boolean,
): SentItemOutput {
  const order = (["output", "text"] as const).filter((f) => bodies[f] !== undefined);
  const chosen: Partial<Record<"output" | "text", string>> = {};
  const build = (c: Partial<Record<"output" | "text", string>>): SentItemOutput => {
    const out: SentItemOutput = { ...head };
    const cut: { text?: SentCut; output?: SentCut } = {};
    for (const f of order) {
      const v = c[f]!;
      out[f] = v;
      const kept = utf8(v);
      if (kept < bodies[f]!.of) cut[f] = { of: bodies[f]!.of, kept };
    }
    if (cut.text || cut.output) out.cut = cut;
    return out;
  };
  for (const [i, f] of order.entries()) {
    const later = order.slice(i + 1);
    // Every combination of the later bodies' two forms.
    const combos = later.reduce<Partial<Record<"output" | "text", string>>[]>(
      (acc, l) => acc.flatMap((x) => [{ ...x, [l]: bodies[l]!.text }, { ...x, [l]: "" }]), [{}]);
    const fitsWith = (v: string): boolean => combos.some((cmb) => fits(build({ ...chosen, [f]: v, ...cmb })));
    const stored = bodies[f]!.text;
    if (fitsWith(stored)) { chosen[f] = stored; continue; }
    const cps = Array.from(stored);
    let lo = 0;
    let hi = cps.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fitsWith(cps.slice(0, mid).join(""))) lo = mid; else hi = mid - 1;
    }
    chosen[f] = cps.slice(0, lo).join("");
  }
  return build(chosen);
}
