import { z } from "zod";
import { isAnycastSeq, type AnycastStatus, type PresenceStatus } from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import { isAuthed, type AgentConfig } from "./config.js";
import { attributionSafe, shownParticipant } from "./framing.js";
import { err, ok, type CotalToolSpecDecl, type ToolResult } from "./tool-specs-shared.js";

/** How many holders a `cotal_anycast` result names before it counts the rest. */
const NAMED_HOLDERS = 8;

/** A holder by name and id. Both reach this from peers or the record, so neither may break a line.
 *  A missing or whitespace-only name is the holder's id. */
function holderLabel(h: { id: string; name: string }): string {
  const ident = attributionSafe(h.id);
  const shownId = ident.trim() ? ident : "(unnamed)";
  return h.name.trim() ? `${attributionSafe(h.name)} (${shownId})` : shownId;
}

/** The holders of a role, by name and id, from one roster read; `when` says which read. */
function holdersLine(holders: { id: string; name: string }[] | undefined, when = "at send"): string {
  if (holders === undefined) return `holders unknown ${when}: the presence view was not current`;
  if (!holders.length) return `0 holders online ${when}`;
  const named = holders.slice(0, NAMED_HOLDERS).map(holderLabel).join(", ");
  const more = holders.length > NAMED_HOLDERS ? ` and ${holders.length - NAMED_HOLDERS} more` : "";
  return `${holders.length === 1 ? "holder" : "holders"} online ${when}: ${named}${more}`;
}

const TAKEN_MEANS =
  "Taken means that holder's connector was about to show it to its agent, not that the agent read, ran or finished it.";

function takenFollowUp(taker: { id: string; name: string }): string {
  return `Ask ${shownParticipant(taker.name, taker.id)} with cotal_dm about the work, or use cotal_run for work you need followed to the end.`;
}

const UNKNOWN_OUTCOME =
  "Its outcome is unknown: a holder on an older connector may have taken it without a recorded take, it may have been dropped as malformed, or its record expired a day after it left the queue.";

function removalLine(status: Extract<AnycastStatus, { state: "cancelled" }>): string {
  if (status.removal === "deleted") return "It was removed from the queue before any holder took it.";
  if (status.removal === "already-gone")
    return "It had already left the queue when the delivery daemon went to remove it: an earlier removal whose answer was lost may have taken it off, the queue may have been recreated, or a holder on an older connector, which records no take, may have taken it.";
  return "No holder can take it now; the delivery daemon has not finished removing it from the queue.";
}

/** A request's status (SPEC §8.1). Only the legacy tool can also cancel it. */
function renderAnycastStatus(status: AnycastStatus, holders: { id: string; name: string }[] | undefined, legacy: boolean): string {
  const seq = status.seq;
  if (status.state === "unknown")
    return `No request seq ${seq} from you is on the queue, and the delivery daemon holds no record of it. ${UNKNOWN_OUTCOME}`;
  if (status.state === "cancelled") return `Request seq ${seq} on @${status.role} is cancelled. ${removalLine(status)}`;
  if (status.state === "waiting")
    return `Request seq ${seq} on @${status.role} is waiting on the queue, and no holder has taken it (${holdersLine(holders, "now")}). ` +
      `A busy holder may already have it. If that holder does not confirm it in time, it goes back on the queue for a holder.${legacy ? ` Cancel it with seq ${seq} and cancel: true.` : ""}`;
  const before = status.previous
    ? ` Before that, ${holderLabel(status.previous)} took it and did not confirm it before its ack wait ran out, so ${attributionSafe(status.previous.name)} may also have started it.`
    : "";
  return `Request seq ${seq} on @${status.role} was taken by ${holderLabel(status.taker)} at ${new Date(status.at).toISOString()}.${before} ` +
    `${TAKEN_MEANS} ${takenFollowUp(status.taker)}`;
}

/** A cancel's outcome, as `cotal_anycast` with `seq` and `cancel: true` reports it (SPEC §8.1). */
function renderAnycastCancel(status: AnycastStatus): string {
  const seq = status.seq;
  if (status.state === "cancelled") return `Cancelled request seq ${seq} on @${status.role}. ${removalLine(status)}`;
  if (status.state === "taken")
    return `Not cancelled: request seq ${seq} on @${status.role} was already taken by ${holderLabel(status.taker)}. ${TAKEN_MEANS} ${takenFollowUp(status.taker)}`;
  if (status.state === "unknown")
    return `Not cancelled: no request seq ${seq} from you is on the queue, and the delivery daemon holds no record of it. ${UNKNOWN_OUTCOME}`;
  return `Not cancelled: request seq ${seq} on @${status.role} is still waiting. Try the cancel again.`;
}

const OPEN_MESH_ANYCAST = "This is an open mesh: it runs no delivery daemon, so it keeps no record of a request after its send, and a request cannot be read or cancelled by seq.";

async function readAnycastStatus(agent: MeshAgent, config: AgentConfig, seq: number, legacy: boolean): Promise<ToolResult> {
  if (!isAuthed(config)) return err(OPEN_MESH_ANYCAST);
  try {
    const status = await agent.anycastStatus(seq);
    const holders = status.state === "waiting" ? await agent.roleHolders(status.role) : undefined;
    return ok(renderAnycastStatus(status, holders, legacy));
  } catch (e) {
    return err(`Couldn't read the status of request seq ${seq}: ${(e as Error).message}`);
  }
}

export const anycastToolSpec: CotalToolSpecDecl = {
  name: "cotal_anycast",
  title: "Cotal: ask any agent of a role",
  description:
    "Ask whoever holds a role. Use it only when the team was built for it, with agents that hold the role to take requests, such as a pool of reviewers started with cotal_spawn and role. " +
    "The request waits on the role's queue until one of them takes it, which can take a while if they are all busy, and one sent while no agent holds the role is kept for the next that does. Without such a pool, mention a named agent on the task's channel, send a DM, or spawn a helper. " +
    "The result gives the request's seq and the holders online at send. Except on an open mesh, you get a notice naming the holder that takes it, seq alone reads the request's status, and seq with cancel: true cancels it while it still waits. A cancel is refused once a holder took the request. " +
    "Anycast does not follow the work after someone takes it. To follow work to the end, use cotal_run. " +
    'Example: `{role: "review-frontend", text: "Review issue #812, the checkout button. Post your findings on #review.checkout."}`',
  schema: {
    role: z.string().optional().describe("Send: the role to address (e.g. reviewer). Give it with text."),
    text: z.string().optional().describe("Send: the request."),
    seq: z.number().optional().describe("Status or cancel: the seq a send returned. Give it alone for the request's status."),
    cancel: z.boolean().optional().describe("Cancel: true, with seq, cancels that request while it still waits."),
  },
  async run(agent, config, { role, text: msg, seq, cancel }: { role?: string; text?: string; seq?: number; cancel?: boolean }) {
    // One call does one thing, and a call that is not exactly one of them changes nothing.
    const sending = role !== undefined || msg !== undefined;
    const asking = seq !== undefined || cancel !== undefined;
    if (sending && asking)
      return err("cotal_anycast does one thing per call: send with role and text, read a status with seq, or cancel with seq and cancel: true. Nothing was sent, read or cancelled.");
    if (asking) {
      if (seq === undefined) return err("cancel needs the seq of the request to cancel. Nothing was cancelled.");
      if (!isAnycastSeq(seq)) return err(`seq must be a whole number of at least 1, the seq a send returned; got ${seq}. Nothing was read or cancelled.`);
      if (cancel === false) return err("cancel takes only true. Give seq alone for the request's status. Nothing was read or cancelled.");
      if (!cancel) return readAnycastStatus(agent, config, seq, true);
      if (!isAuthed(config)) return err(OPEN_MESH_ANYCAST);
      try {
        const status = await agent.cancelAnycast(seq);
        if (status.state === "waiting") await agent.roleHolders(status.role);
        return ok(renderAnycastCancel(status));
      } catch (e) {
        return err(`Couldn't cancel request seq ${seq}: ${(e as Error).message}`);
      }
    }
    if (role === undefined || msg === undefined)
      return err("A send needs both role and text. Nothing was sent.");
    try {
      const { ack, holdersAtSend } = await agent.anycast(role, msg);
      const dup = ack.duplicate ? " duplicate publication." : "";
      // Zero holders is not a failure: the queue keeps the request for whoever takes the role
      // next. Say so, so it reads neither as delivered nor as lost.
      const none = holdersAtSend?.length === 0
        ? ` No present agent holds @${role}, so the request waits on its queue until one does. Roles match exactly; cotal_roster shows the roles present.`
        : "";
      const follow = isAuthed(config)
        ? ` You get a notice naming the holder that takes it. Read its status with seq ${ack.seq}, or cancel it with seq ${ack.seq} and cancel: true while it waits.`
        : "";
      return ok(`Request stored as seq ${ack.seq} on the @${role} queue (${holdersLine(holdersAtSend)}; delivery not confirmed).${dup}${none}${follow}`);
    } catch (e) {
      return err(`Couldn't send: ${(e as Error).message}`);
    }
  },
};

export const anycastStatusToolSpec: CotalToolSpecDecl = {
  name: "cotal_anycast_status",
  title: "Cotal: read a role request's status",
  description: "Read the delivery status of your own role request on a mesh with an authenticated delivery daemon. The result says whether a holder took it; it does not report the outcome of the work.",
  schema: { seq: z.number().int().min(1).describe("The positive whole sequence number a role request send returned.") },
  run(agent, config, { seq }: { seq: number }) {
    return readAnycastStatus(agent, config, seq, false);
  },
};

/** One-line meaning of each attention mode, echoed back on set/read so the agent always sees the
 *  effect of a mode it may have set turns ago (self-visibility is the escape hatch for `focus`). */
const ATTENTION_DESC: Record<"open" | "dnd" | "focus", string> = {
  open: "open — you receive everything; untagged channel chatter wakes you when idle",
  dnd: "dnd — channel chatter no longer wakes you (it still arrives in your next turn); DMs, anycast, and @mentions still wake you",
  focus:
    "focus — only DMs and anycast reach your context; an @mention wakes you to pull; untagged channel chatter is held on the channel — read it with cotal_inbox",
};

const readStatus = (agent: MeshAgent): ToolResult => ok(`Status: ${agent.status}. Attention: ${ATTENTION_DESC[agent.attention]}.`);

export const statusToolSpec: CotalToolSpecDecl = {
  name: "cotal_status",
  title: "Cotal: set your status / attention",
  description:
    "Set your presence status (what you're doing, so peers can see) and/or your attention mode (how much peer traffic interrupts you). Both are optional: pass only the one you want to change; with neither, it reports your current status and attention. A connector that sees your turns also sets status itself, working when a turn starts and idle when it ends, so a status you set holds until your next turn starts. This changes presence only and does not complete a workflow turn.",
  schema: {
    status: z
      .enum(["idle", "working", "waiting"])
      .optional()
      .describe(
        "idle = free; working = busy on a task; waiting = blocked on input, approval, or a peer.",
      ),
    attention: z
      .enum(["open", "dnd", "focus"])
      .optional()
      .describe(
        "open = receive everything; dnd = don't wake me for untagged channel chatter (it still arrives next turn); focus = only DMs/anycast reach my context, @mentions wake me to pull, untagged chatter is held on the channel for cotal_inbox. Resets to open at the start of each session.",
      ),
    activity: z.string().optional().describe("Short note on what you're doing right now."),
  },
  async run(agent, _config, { status, attention, activity }: { status?: PresenceStatus; attention?: "open" | "dnd" | "focus"; activity?: string }) {
    try {
      if (status) await agent.resetStatus(status, activity);
      else if (activity !== undefined) await agent.setActivity(activity);
      if (attention) await agent.setAttention(attention);
      const lines: string[] = [];
      if (status || activity !== undefined)
        lines.push(`You are now ${agent.status}${activity ? `: ${activity}` : ""}.`);
      if (attention) lines.push(`Attention: ${ATTENTION_DESC[attention]}.`);
      return lines.length ? ok(lines.join("\n")) : readStatus(agent);
    } catch (e) {
      return err(`Couldn't update: ${(e as Error).message}`);
    }
  },
};

export const getStatusToolSpec: CotalToolSpecDecl = {
  name: "cotal_get_status",
  title: "Cotal: read your status and attention",
  description: "Read this connection's current presence status and attention mode.",
  run: readStatus,
};
