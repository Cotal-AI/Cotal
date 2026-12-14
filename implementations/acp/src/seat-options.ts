/**
 * A running seat's own settings (SPEC 13.22 `options` and `set-option`, revision 10) as ACP session
 * config options, after the bridge's launch options.
 *
 * ACP's config option is a select or a boolean with a current value. A seat option carries more: when
 * it applies, a `pending` value for its next turn, an `unsettled` write, and a `locked` reason. The
 * projection:
 *
 * - The id is the seat's own id with a `seat.` prefix, so it never meets a launch option's id.
 * - A select stays a select. Its current value is `pending` when one is set, since that is what the
 *   next turn runs and what a client that just chose it expects to see, and its description says the
 *   change applies from the next turn. Without `pending` it is `value`.
 * - A boolean is offered only to a client that advertised `session.configOptions.boolean`. Any
 *   other client is left without it, since a boolean has no select form ACP allows.
 * - A locked option is offered with only its current choice, so it shows and cannot change, and its
 *   description gives the seat's reason. A boolean that is locked is left out.
 * - An `unsettled` write keeps the option at its value and says in the description that the write
 *   is not confirmed yet. An unlisted write is not shown.
 * - A select with more choices than a client shows is left out, as a launch list is.
 *
 * `set_config_option` on a `seat.` id is sent to the seat as `set-option`, and the reply's options are
 * shown. A refusal whose outcome is `not-executed` is invalid params: the seat changed nothing. Any
 * other failure is an internal error that says the change may have applied.
 */
import { RequestError, type ClientCapabilities, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { AGENT_CMD_OPTIONS, AGENT_CMD_SET_OPTION } from "@cotal-ai/core";
import { AgentCallFailed, type Mesh, type SeatRef } from "@cotal-ai/workspace/owner-session";
import { MAX_CHOICES } from "./options.js";
import { awaitServed } from "./seat-card.js";

/** The prefix of a seat option's config id. */
export const SEAT_OPTION_PREFIX = "seat.";

/** One seat option as `options` and `set-option` carry it (SPEC 13.22). */
export type SeatOption = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly applies: "now" | "next-turn";
  readonly locked?: string;
} & (
  | { readonly type: "select"; readonly value: string; readonly pending?: string; readonly unsettled?: string; readonly choices: readonly { readonly value: string; readonly name: string; readonly description?: string }[] }
  | { readonly type: "boolean"; readonly value: boolean; readonly pending?: boolean; readonly unsettled?: boolean }
);

/** What `options` and `set-option` answer, in the part the bridge reads. */
export interface OptionsReply {
  readonly supported?: boolean;
  readonly runtime?: { readonly id?: string };
  readonly seq?: number;
  readonly options?: readonly SeatOption[];
}

/** Whether the client said it takes boolean config options. */
export const takesBooleans = (caps: ClientCapabilities | undefined): boolean =>
  caps?.session?.configOptions?.boolean !== undefined && caps.session.configOptions.boolean !== null;

/** What a seat option's description adds after the seat's own: when it applies, a write not yet
 *  confirmed, and the lock. */
function notes(o: SeatOption): string {
  const parts: string[] = [];
  if (o.description) parts.push(o.description);
  if (o.applies === "next-turn" && o.pending !== undefined && o.pending !== o.value) parts.push(`Applies from the next turn; this turn runs ${String(o.value)}.`);
  else if (o.applies === "next-turn") parts.push("Applies from the next turn.");
  if (o.unsettled !== undefined) parts.push(`A change to ${String(o.unsettled)} is not confirmed yet.`);
  if (o.locked) parts.push(`Locked: ${o.locked}`);
  return parts.join(" ");
}

/** One seat option as an ACP config option, or undefined when this client is not offered it. */
export function projectOption(o: SeatOption, booleans: boolean): SessionConfigOption | undefined {
  const base = { id: SEAT_OPTION_PREFIX + o.id, name: o.name, ...(o.category ? { category: o.category } : {}) };
  const description = notes(o);
  if (o.type === "boolean") {
    if (!booleans || o.locked) return undefined;
    return { ...base, type: "boolean", currentValue: o.pending ?? o.value, ...(description ? { description } : {}) };
  }
  const current = o.pending ?? o.value;
  const named = (v: string) => o.choices.find((c) => c.value === v) ?? { value: v, name: v };
  const choices = o.locked ? [named(current)] : o.choices.some((c) => c.value === current) ? [...o.choices] : [named(current), ...o.choices];
  if (choices.length >= MAX_CHOICES) return undefined;
  return {
    ...base, type: "select", currentValue: current,
    options: choices.map((c) => ({ value: c.value, name: c.name, ...(c.description ? { description: c.description } : {}) })),
    ...(description ? { description } : {}),
  };
}

/** The seat's options as ACP config options. */
export function projectOptions(options: readonly SeatOption[], booleans: boolean): SessionConfigOption[] {
  return options.flatMap((o) => projectOption(o, booleans) ?? []);
}

/**
 * One seat's settings, followed while the thread drives the seat: read once when it starts, again
 * each time the seat's presence counter (`options.seq` under its runtime) moves past the last read,
 * and shown through `show`. A seat that shows no counter is read once. A read that fails is logged
 * and tried again at the next move.
 */
export class OptionWatch {
  private last?: { runtime: string; seq: number };
  private reading = false;
  private stopped = false;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly m: Mesh,
    private readonly seat: SeatRef,
    private readonly show: (options: readonly SeatOption[]) => void,
    private readonly log: (line: string) => void,
    everyMs: number,
  ) {
    void this.read(undefined);
    this.timer = setInterval(() => this.check(), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** A `set-option` reply listed the seat's options: a read for a counter at or below its own shows
   *  nothing newer. */
  saw(reply: OptionsReply): void {
    if (reply.runtime?.id !== undefined && typeof reply.seq === "number") this.note(reply.runtime.id, reply.seq);
  }

  /** Take `seq` under `runtime` as read. False when a later read of that runtime was taken already. */
  private note(runtime: string, seq: number): boolean {
    if (this.last && this.last.runtime === runtime && this.last.seq > seq) return false;
    this.last = { runtime, seq };
    return true;
  }

  private check(): void {
    if (this.reading || this.stopped) return;
    const now = this.m.optionsCounter?.(this.seat);
    if (!now) return;
    if (this.last && this.last.runtime === now.runtime && this.last.seq >= now.seq) return;
    void this.read(now);
  }

  private async read(at: { runtime: string; seq: number } | undefined): Promise<void> {
    this.reading = true;
    try {
      if (this.m.served(this.seat)?.options !== true) return;
      let out: OptionsReply;
      try {
        out = (await this.m.agentCall(this.seat, AGENT_CMD_OPTIONS, {})) as OptionsReply;
      } catch (e) {
        this.log(`${this.seat.name}'s options not read: ${(e as Error).message}`);
        return;
      }
      if (this.stopped) return;
      // The reply names its own runtime and counter, which fence the read even when presence lags.
      const runtime = out.runtime?.id ?? at?.runtime;
      const seq = typeof out.seq === "number" ? out.seq : at?.seq;
      if (runtime !== undefined && seq !== undefined && !this.note(runtime, seq)) return;
      this.show(out.supported === true ? out.options ?? [] : []);
    } finally {
      this.reading = false;
    }
  }
}

/**
 * Send one `set_config_option` on a seat option to the seat, and resolve with its reply, whose options
 * are the seat's own after the write. `value` is what the client sent: a select's value id or a boolean.
 */
export async function setSeatOption(m: Mesh, seat: SeatRef, configId: string, value: string | boolean): Promise<OptionsReply> {
  const id = configId.slice(SEAT_OPTION_PREFIX.length);
  const card = await awaitServed(m, seat);
  if (card === undefined) throw RequestError.invalidParams(undefined, `${seat.name} is still starting, so this setting cannot be changed yet. Try again in a moment.`);
  if (card.setOption !== true) throw RequestError.invalidParams(undefined, `${seat.name} does not take changes to its settings from here`);
  try {
    return (await m.agentCall(seat, AGENT_CMD_SET_OPTION, { id, value })) as OptionsReply;
  } catch (e) {
    const code = e instanceof AgentCallFailed ? e.code : undefined;
    const outcome = e instanceof AgentCallFailed ? e.outcome : undefined;
    // Only a refusal that names `not-executed` proves the seat changed nothing.
    if (code !== undefined && outcome === "not-executed") throw RequestError.invalidParams(undefined, `${seat.name} did not change ${id}: ${(e as Error).message}`);
    throw new RequestError(-32603, `${seat.name} may or may not have changed ${id}: ${(e as Error).message}`);
  }
}
