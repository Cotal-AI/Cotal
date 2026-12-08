/**
 * The questions a seat's harness stops to ask, served on its `agent` endpoint (SPEC 13.22), shown in
 * the ACP client and answered from there.
 *
 * A prompt whose options are plain choices is a `session/request_permission`: an option that
 * proceeds is an allow, one that refuses or cancels is a reject, and one that `persists` beyond this
 * prompt is the "always" kind. A client applies its own permission mode to that request, as T3 Code
 * does. A prompt with a form is an `elicitation/create` form when the client takes one. The answer
 * goes back with `prompt-answer`, carrying the digest of the content the bridge checked.
 *
 * Options that need a note cannot be answered from ACP, which carries none, so they are not offered.
 * A prompt that leaves no option to offer stays at the seat's terminal, and the thread says so.
 */
import { AGENT_CMD_PROMPT, AGENT_CMD_PROMPT_ANSWER, AGENT_CMD_PROMPTS, type AgentPrompt, type PromptOption, type PromptsOutput } from "@cotal-ai/core";
import { neutralise as shown, plainOptions, promptRefusal } from "@cotal-ai/owner-session";
import type { PermissionOption, RequestPermissionRequest, ToolKind } from "@agentclientprotocol/sdk";
import { AgentCallFailed, type Mesh, type SeatRef } from "@cotal-ai/workspace/owner-session";
import { describeTool } from "./tools.js";

/** The options ACP can answer, from the shared reader: none that needs a note, and none that submits
 *  a form, since ACP carries neither. */
export { plainOptions };

export function permissionKind(option: PromptOption): PermissionOption["kind"] {
  if (option.effect === "proceed") return option.persists ? "allow_always" : "allow_once";
  return option.persists ? "reject_always" : "reject_once";
}

/** The `session/request_permission` a prompt reads as. `toolCallId` is the call the prompt is about,
 *  or a new one named after the prompt. */
export function permissionRequest(sessionId: string, seatName: string, harness: string, prompt: AgentPrompt, cwd?: string): RequestPermissionRequest {
  const { content } = prompt;
  const subject = content.subject;
  const tool = subject?.type === "tool" ? (subject as { name: string; input: { kind: "shown"; value: unknown } | { kind: "omitted"; bytes: number } }) : undefined;
  const input = tool?.input.kind === "shown" ? tool.input.value : undefined;
  const omitted = tool?.input.kind === "omitted" ? tool.input.bytes : undefined;
  const view = tool ? describeTool(harness, tool.name, input, (subject as { cwd?: string }).cwd ?? cwd) : undefined;
  const kind: ToolKind = view?.kind ?? "other";
  const body = content.body ? shown(content.body.text) : undefined;
  return {
    sessionId,
    toolCall: {
      toolCallId: content.source?.toolCallId ?? `prompt-${prompt.id}`,
      title: `${seatName} asks: ${shown(content.title)}`,
      kind,
      status: "pending",
      ...(input !== undefined ? { rawInput: input } : {}),
      ...(view?.locations ? { locations: view.locations } : {}),
      content: [
        ...(view?.diffs ?? []),
        ...(body ? [{ type: "content" as const, content: { type: "text" as const, text: body } }] : []),
        ...(omitted !== undefined ? [{ type: "content" as const, content: { type: "text" as const, text: `The input is too large to show here (${omitted} bytes).` } }] : []),
      ],
    },
    options: plainOptions(prompt).map((o) => ({ optionId: o.id, name: shown(o.label), kind: permissionKind(o) })),
  };
}

/** One seat's prompts, followed while the thread drives the seat: the counter last read in full, the
 *  prompts already asked, and the prompts read while no turn runs. A client takes a permission request
 *  only within a prompt turn, and T3 Code refuses one outside it, so those wait for the next turn. */
export class PromptFollower {
  private read?: { runtime: string; seq: number };
  private readonly asked = new Set<string>();
  /** Prompts read in full and waiting for a turn, each with the runtime it was read from and the
   *  `seq` of the list that named it. */
  private readonly held = new Map<string, { prompt: AgentPrompt; runtime: string; seq: number }>();
  private reading = false;
  /** How many times presence was seen with no counter: a list read during which this moved spans a gap. */
  private gaps = 0;
  private asking = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly m: Mesh,
    private readonly seat: SeatRef,
    private readonly ask: (prompt: AgentPrompt) => Promise<void>,
    private readonly log: (line: string) => void,
    private readonly inTurn: () => boolean,
    everyMs: number,
  ) {
    this.timer = setInterval(() => this.check(), everyMs);
  }

  /** Stop following, when the thread lets go of the seat. */
  stop(): void {
    clearInterval(this.timer);
  }

  /** An ask the client has not answered yet. A turn does not end while one is open. */
  get pending(): boolean {
    return this.asking > 0;
  }

  /** Read the seat's open prompts when its presence counter moved past the last list read in full,
   *  and ask each new one while a turn runs. A failed read of the list or of a prompt is logged and
   *  leaves the list unread, so the next check reads it again. */
  private check(): void {
    const now = this.m.promptCounter(this.seat);
    // A process that exits takes its prompts with it (SPEC 13.22): with no counter, or another
    // runtime, nothing held from the one before is asked.
    this.dropOther(now?.runtime);
    if (!now || this.reading) return;
    if (this.read && this.read.runtime === now.runtime && this.read.seq >= now.seq) return this.release();
    // The counter moved past the list read: held prompts wait for the next list, which this reads.
    this.reading = true;
    void this.list().finally(() => (this.reading = false));
  }

  private async list(): Promise<void> {
    let out: PromptsOutput;
    try {
      out = (await this.m.agentCall(this.seat, AGENT_CMD_PROMPTS, {})) as PromptsOutput;
    } catch (e) {
      this.log(`${this.seat.name}: prompts not read: ${(e as Error).message}`);
      return;
    }
    // A list older than one already taken for this runtime is stale, and one from a runtime other than
    // the one presence shows now is not this seat's.
    if (this.read && this.read.runtime === out.runtime.id && out.seq < this.read.seq) return;
    if (!this.current(out.runtime.id)) return this.log(`${this.seat.name}: prompts not taken: they came from a process presence no longer shows`);
    const open = out.open.filter((summary) => summary.state.kind === "open");
    // A held prompt that closed, as one answered at the seat's terminal, is not asked. One this newer
    // list still names open is current as of this list.
    for (const [id, h] of this.held) {
      if (!open.some((summary) => summary.id === id)) this.held.delete(id);
      else if (h.runtime === out.runtime.id) h.seq = Math.max(h.seq, out.seq);
    }
    const fresh = open.filter((summary) => !this.asked.has(summary.id) && !this.held.has(summary.id));
    const gaps = this.gaps;
    const read = await Promise.all(fresh.map((summary) => this.fetch(summary.id, out.runtime.id, out.seq)));
    // The list counts as read only while presence still shows its runtime and showed it all along: a
    // gap during the reads, even one that passed, leaves nothing that marks the list read.
    if (read.every(Boolean) && this.current(out.runtime.id) && gaps === this.gaps) this.read = { runtime: out.runtime.id, seq: out.seq };
    this.release();
  }

  /** Read one prompt of `runtime`, named by the list at `seq`, and hold it to ask. False when the read
   *  failed. */
  private async fetch(id: string, runtime: string, seq: number): Promise<boolean> {
    let prompt: AgentPrompt;
    try {
      prompt = ((await this.m.agentCall(this.seat, AGENT_CMD_PROMPT, { id })) as { prompt: AgentPrompt }).prompt;
    } catch (e) {
      this.log(`${this.seat.name}: prompt ${id} not read: ${(e as Error).message}`);
      return false;
    }
    // The reader correlates the reply with its request (SPEC 13.22): a reply naming another prompt is
    // a failed read, so the list stays unread and is read again.
    const got = (prompt as { id?: unknown } | undefined)?.id;
    if (got !== id) {
      this.log(`${this.seat.name}: prompt ${id} not read: the seat answered with prompt ${String(got)}`);
      return false;
    }
    // The full read is the most advanced state on hand: a prompt sent or closed since the list was
    // read is not asked.
    if (prompt.state.kind !== "open") {
      this.asked.add(id);
      this.log(`${this.seat.name}: prompt ${id} not asked: it is ${prompt.state.kind} since the list was read`);
      return true;
    }
    // SPEC 13.22: never render or answer content whose digest does not match, or whose options share an id.
    const refused = await promptRefusal(prompt);
    if (refused) {
      this.asked.add(id);
      this.log(`${this.seat.name}: prompt ${id} dropped: ${refused}`);
      return true;
    }
    // Presence may have moved to another process, or shown none, while the read was out: its reply is
    // not asked, and the read counts as incomplete, so the list is read again when the process shows.
    if (!this.current(runtime)) {
      this.log(`${this.seat.name}: prompt ${id} not asked: it came from a process presence does not show now`);
      return false;
    }
    this.held.set(id, { prompt, runtime, seq });
    if (!this.inTurn()) this.log(`${this.seat.name}: prompt ${id} waits for the thread's next turn, since a client takes a permission request only within one`);
    return true;
  }

  /** Whether presence shows `runtime` as the seat's process now. */
  private current(runtime: string): boolean {
    return this.m.promptCounter(this.seat)?.runtime === runtime;
  }

  /** Drop held prompts that are not of `runtime`, the process presence shows now. */
  private dropOther(runtime: string | undefined): void {
    for (const [id, h] of this.held) if (h.runtime !== runtime) {
      this.held.delete(id);
      this.log(`${this.seat.name}: prompt ${id} not asked: its process is no longer the seat's`);
    }
    // With no counter, the gap may pass with the same process at the same counter (SPEC 13.22), and
    // what was dropped must then be read again: the list read is forgotten along with what it held,
    // and a list read that spans the gap does not count.
    if (runtime === undefined) {
      this.read = undefined;
      this.gaps++;
    }
  }

  /** Ask each held prompt while a turn runs, without waiting for the answers. Presence is read again
   *  first: a prompt of a process other than the one it shows now is dropped, not asked. One read
   *  from a list older than the counter presence shows now waits: the reader knows its snapshot is
   *  out of date, and the next list read says whether the prompt is still open (SPEC 13.22). */
  private release(): void {
    if (!this.inTurn()) return;
    const now = this.m.promptCounter(this.seat);
    this.dropOther(now?.runtime);
    if (!now) return;
    for (const [id, { prompt, seq }] of this.held) {
      if (seq < now.seq) continue;
      this.held.delete(id);
      this.asked.add(id);
      this.asking++;
      void this.ask(prompt)
        .catch((e: Error) => this.log(`${this.seat.name}: prompt ${id}: ${e.message}`))
        .finally(() => this.asking--);
    }
  }
}

/** Answer a prompt with one of its options and the digest of the content the bridge rendered. A
 *  prompt that closed meanwhile, such as one answered at the seat's terminal, is not an error. */
export async function answer(m: Mesh, seat: SeatRef, prompt: AgentPrompt, option: string, values?: Record<string, unknown>): Promise<string> {
  try {
    const out = (await m.agentCall(seat, AGENT_CMD_PROMPT_ANSWER, { id: prompt.id, digest: prompt.digest, option, ...(values ? { values } : {}) })) as { state: { kind: string } };
    return out.state.kind;
  } catch (e) {
    if (e instanceof AgentCallFailed && (e.code === "conflict" || e.code === "expired" || e.code === "not-found")) return `not taken (${e.code})`;
    throw e;
  }
}
