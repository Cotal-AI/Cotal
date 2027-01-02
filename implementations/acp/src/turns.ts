/**
 * A prompt to a seat that already runs, and what the seat reports of its usage.
 *
 * Each seat gets one path, chosen from its presence before anything is sent: where the seat says it
 * serves `turn` on its `agent` endpoint (SPEC §6, 13.22), a prompt is a `turn`, the owner's own words
 * and images queued on the seat's command lane; otherwise it is typed into the seat through its
 * manager's `input`, which takes text only. A path that fails is reported, never retried another way.
 */
import { AGENT_CMD_COMMAND_CANCEL, AGENT_CMD_COMMAND_STATE, AGENT_CMD_SENT_ITEM, AGENT_CMD_TURN, AGENT_CMD_USAGE, AGENT_TURN_IMAGE_TYPES, sentItemDefect, type CommandState, type SentItemOutput, type TurnImage, type UsageOutput } from "@cotal-ai/core";
import { RequestError, type ContentBlock, type SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentCallFailed, type Mesh, type SeatCondition, type SeatRef } from "@cotal-ai/workspace/owner-session";

const POLL_MS = 250;

/** A prompt's blocks as the text and images a seat receives. A link names its target; other kinds
 *  are refused by the capabilities `initialize` declares. */
export function promptParts(blocks: readonly ContentBlock[]): { text: string; images: TurnImage[] } {
  const texts: string[] = [];
  const images: TurnImage[] = [];
  for (const b of blocks) {
    if (b.type === "text") texts.push(b.text);
    else if (b.type === "resource_link") texts.push(b.name && b.name !== b.uri ? `[${b.name}](${b.uri})` : b.uri);
    else if (b.type === "image") {
      if (!b.data) throw RequestError.invalidParams(undefined, "an image must carry its data");
      if (!(AGENT_TURN_IMAGE_TYPES as readonly string[]).includes(b.mimeType))
        throw RequestError.invalidParams(undefined, `${b.mimeType} images are not supported; send ${AGENT_TURN_IMAGE_TYPES.join(", ")}`);
      images.push({ mimeType: b.mimeType as TurnImage["mimeType"], data: b.data });
    } else throw RequestError.invalidParams(undefined, `${b.type} content is not supported`);
  }
  return { text: texts.join("\n\n").trim(), images };
}

/** Wait until the seat started a queued command or turn. A queued one waits behind the seat's running
 *  turn with no time bound (SPEC 13.22), and so does this. An aborted `signal` takes it out of the
 *  queue with `command-cancel`; one the seat already took goes on to start. `since` is a time before
 *  it was sent. Resolves with the last time it was still seen waiting, so its run starts after that.
 *  Rejects, naming why, when it did not start. */
export async function awaitTaken(m: Mesh, seat: SeatRef, id: string, label: string, since: number, signal?: AbortSignal): Promise<number> {
  let cancelled = false;
  for (;;) {
    const sent = Date.now();
    const cancel: boolean = signal?.aborted === true && !cancelled;
    cancelled ||= cancel;
    const state = await (cancel ? cancelQueued(m, seat, id) : stateOf(m, seat, id)).catch((e: unknown) => {
      // The seat stopped or left: a stopping seat refuses its queue, and one that exits takes it along.
      throw e instanceof AgentCallFailed && e.code === "unavailable" ? new Error(`${seat.name} left before it took ${label}: ${e.message}`) : e;
    });
    if (state.kind === "started") return since;
    if (state.kind === "refused" || state.kind === "unknown") throw new Error(`${seat.name} did not run ${label}: ${state.message}`);
    if (state.kind === "cancelled") throw new Error(`${label} was cancelled before ${seat.name} started it`);
    since = sent;
    await pause(POLL_MS, cancelled ? undefined : signal);
  }
}

/** How long after a command started the bridge looks for its answer on `sent-item`. A connector may
 *  report the answer once the harness gave it, after the command reads `started`. */
export const ANSWER_MS = 3_000;

/**
 * What a seat command answered, as the seat keeps it for its owner on `sent-item` (SPEC 13.22): its
 * `output`, with a line saying how much of it is shown when the seat cut it. Undefined when the seat
 * keeps no read-back copy (`sent` false), the command answered nothing within {@link ANSWER_MS}, or
 * the read failed (`log` hears why). It never reads the event channel, which every reader of the
 * seat sees.
 */
export async function commandAnswer(m: Mesh, seat: SeatRef, id: string, log: (line: string) => void, waitMs = ANSWER_MS): Promise<string | undefined> {
  if (m.served(seat)?.sent !== true) return undefined;
  for (const end = Date.now() + waitMs; ; await pause(POLL_MS)) {
    let out: SentItemOutput;
    try {
      out = (await m.agentCall(seat, AGENT_CMD_SENT_ITEM, { id })) as SentItemOutput;
    } catch (e) {
      log(`${seat.name}: the answer of command ${id} not read: ${(e as Error).message}`);
      return undefined;
    }
    const defect = sentItemDefect(out, id);
    if (defect) {
      log(`${seat.name}: the answer of command ${id} not used: ${defect}`);
      return undefined;
    }
    if (out.output !== undefined && out.output !== "") {
      const cut = out.cut?.output;
      return cut ? `${out.output}\n\n(${seat.name} answered ${cut.of} bytes; ${cut.kept} are shown.)` : out.output;
    }
    if (Date.now() >= end) return undefined;
  }
}

async function stateOf(m: Mesh, seat: SeatRef, id: string): Promise<CommandState> {
  return ((await m.agentCall(seat, AGENT_CMD_COMMAND_STATE, { id })) as { state: CommandState }).state;
}

/** Take a queued command out of the queue. One the seat took already is `conflict`, and its state is
 *  read instead. */
async function cancelQueued(m: Mesh, seat: SeatRef, id: string): Promise<CommandState> {
  try {
    return ((await m.agentCall(seat, AGENT_CMD_COMMAND_CANCEL, { id })) as { state: CommandState }).state;
  } catch (e) {
    if (!(e instanceof AgentCallFailed && e.code === "conflict")) throw e;
    return stateOf(m, seat, id);
  }
}

/** Wait `ms`, or until `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Give a running seat a prompt on the one path its presence picks now: a `turn`, or its manager's
 *  `input`. Images go only where the seat says it takes them with a turn, and are refused before
 *  anything is sent otherwise. A turn resolves once the seat started it, with the time
 *  {@link awaitTaken} gives, and `signal` cancels it while it waits in the seat's queue. Rejects,
 *  naming why, when that path refuses it. */
export async function takeTurn(m: Mesh, seat: SeatRef, text: string, images: readonly TurnImage[], signal?: AbortSignal): Promise<number | void> {
  const served = m.served(seat);
  if (images.length) {
    const why = served?.turn && served.images ? undefined : `${seat.name} does not take images with a turn now`;
    if (why) throw new Error(why);
  }
  if (!served?.turn) return m.input(seat, text);
  const since = Date.now();
  const { id } = (await m.agentCall(seat, AGENT_CMD_TURN, { text, ...(images.length ? { images } : {}) })) as { id: string };
  return awaitTaken(m, seat, id, "the prompt", since, signal);
}

/** The only message a connector's `RUN_ERROR` carries on the event plane. It says nothing the failure
 *  does not, so a prompt's error leaves it out. */
const FIXED_RUN_ERROR = "run failed";

/** A prompt's error for a failed run of its turn: the condition's sentence and, in parentheses, the
 *  harness's kind, from the seat's condition, with the condition in the error's data. A condition that is a wait on
 *  the person, an approval or an input, is no reason for the failure. With no condition, the run's own
 *  message stands in, and with neither the error still says the turn failed. */
export function turnFailure(name: string, condition: SeatCondition | undefined, said?: string): RequestError {
  const reason = condition && condition.code !== "approval" && condition.code !== "input" ? condition : undefined;
  const text = reason?.message ?? (said && said !== FIXED_RUN_ERROR ? said : undefined);
  const kind = reason?.source ?? (reason && reason.code !== "failed" ? reason.code : undefined);
  return new RequestError(-32603, `${name}'s turn failed${text ? `: ${text}` : ""}${kind ? ` (${kind})` : ""}`, reason ? { condition: reason } : undefined);
}

/** The seat's context usage as an ACP `usage_update`, or undefined when its presence does not say it
 *  serves `usage` or the harness has reported no context yet. */
export async function usageUpdate(m: Mesh, seat: SeatRef): Promise<SessionUpdate | undefined> {
  if (!m.served(seat)?.usage) return undefined;
  const out = (await m.agentCall(seat, AGENT_CMD_USAGE, {})) as UsageOutput;
  if (!out.supported || !out.context) return undefined;
  return { sessionUpdate: "usage_update", used: out.context.used, size: out.context.size, ...(out.cost ? { cost: out.cost } : {}) };
}
