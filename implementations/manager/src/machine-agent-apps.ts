/**
 * The Manager's half of the `agent-apps` command: the served handler forwards one validated request
 * to the machine daemon that hosts this Manager, over the private parent channel, and returns the
 * daemon's reply unchanged. The Manager runs no installer, sign-in or maker command itself.
 *
 * The forwarded frame carries the broker-authenticated caller (owner and actor) and the request.
 * It carries no instance: the daemon pins each frame to its own record of this child. A Manager
 * with no machine parent (a folder Manager, a foreground run, a delegated one) has nobody to ask
 * and refuses before anything runs.
 */
import { randomUUID } from "node:crypto";
import { EpEnvelopeError, type EpServeContext } from "@cotal-ai/core";
import type { AgentAppsRequest } from "./agent-apps-contract.js";

/** The parent channel a hosted Manager writes to; `process` in production. */
export interface MachineParentChannel {
  readonly connected: boolean;
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  off(event: "message", listener: (message: unknown) => void): unknown;
  once(event: "disconnect", listener: () => void): unknown;
  off(event: "disconnect", listener: () => void): unknown;
}

/** A longer bound than the daemon's own: an install answers with an operation id at once, and a
 *  follow-up read answers from memory, so only a stuck parent reaches it. */
const PARENT_ANSWER_MS = 60_000;

/** Ask the parent for one answer. Rejects with a not-executed refusal when the parent cannot be
 *  asked, and with an `unknown` outcome when it was asked and never answered. */
export function askMachineAgentApps(parent: MachineParentChannel, caller: { owner: string; actor: string }, request: AgentAppsRequest, timeoutMs = PARENT_ANSWER_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!parent.connected) {
      reject(new EpEnvelopeError("unavailable", "this computer's Cotal service is not reachable from its Manager right now; try again in a moment", undefined, "not-executed"));
      return;
    }
    const attemptId = randomUUID();
    let settled = false;
    const finish = (outcome: { value: unknown } | { error: EpEnvelopeError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parent.off("message", receive);
      parent.off("disconnect", lost);
      "value" in outcome ? resolve(outcome.value) : reject(outcome.error);
    };
    const lost = () => finish({ error: new EpEnvelopeError("unavailable", "this computer's Cotal service stopped answering before it replied; read the app list again before you retry", undefined, "unknown") });
    const receive = (raw: unknown) => {
      const frame = raw as { kind?: unknown; attemptId?: unknown; ok?: unknown; reply?: unknown } | null;
      if (!frame || frame.kind !== "machine-agent-apps-result" || frame.attemptId !== attemptId) return;
      if (frame.ok === true && frame.reply && typeof frame.reply === "object") finish({ value: frame.reply });
      else finish({ error: new EpEnvelopeError("unavailable", "this computer's Cotal service could not answer for its agent apps; try again in a moment", undefined, "not-executed") });
    };
    const timer = setTimeout(lost, timeoutMs);
    parent.on("message", receive);
    parent.once("disconnect", lost);
    try {
      parent.send({ kind: "machine-agent-apps", attemptId, caller: { owner: caller.owner, actor: caller.actor }, request }, (error) => {
        if (error) finish({ error: new EpEnvelopeError("unavailable", "this computer's Cotal service is not reachable from its Manager right now; try again in a moment", undefined, "not-executed") });
      });
    } catch {
      finish({ error: new EpEnvelopeError("unavailable", "this computer's Cotal service is not reachable from its Manager right now; try again in a moment", undefined, "not-executed") });
    }
  });
}

/** Copy only the request's own fields, so nothing the validator let through by accident reaches
 *  the parent. The input contract is closed, so this is the same value. */
function requestOf(args: Record<string, unknown>): AgentAppsRequest {
  switch (args.op) {
    case "list": return { op: "list" };
    case "operation": return { op: "operation", operationId: String(args.operationId), ...(typeof args.after === "number" ? { after: args.after } : {}) };
    case "cancel": return { op: "cancel", operationId: String(args.operationId) };
    case "answer": return { op: "answer", operationId: String(args.operationId), code: String(args.code) };
    case "install": case "update": case "remove": case "sign-in": case "sign-out": case "switch":
      return { op: args.op, app: String(args.app) };
    default: throw new EpEnvelopeError("bad-request", "agent-apps names an operation it does not know", undefined, "not-executed");
  }
}

/** The served handler. `parent` is absent unless the machine daemon started this Manager. */
export function serveAgentApps(ctx: EpServeContext, parent: MachineParentChannel | undefined): Promise<unknown> {
  // The grant is minted for one exact instance only; a request on any other rail is refused even
  // when a future credential carried such a row.
  if (ctx.subject.route !== "inst")
    return Promise.reject(new EpEnvelopeError("failed-precondition", "agent-apps answers only a request pinned to this exact Manager instance", undefined, "not-executed"));
  if (!parent)
    return Promise.reject(new EpEnvelopeError("failed-precondition", "this Manager is not run by this computer's Cotal service, so it cannot manage the computer's agent apps. Use the Manager the service runs for this account", undefined, "not-executed"));
  const args = (ctx.request.args ?? {}) as Record<string, unknown>;
  return askMachineAgentApps(parent, { owner: ctx.subject.caller.owner, actor: ctx.subject.caller.actor }, requestOf(args));
}
