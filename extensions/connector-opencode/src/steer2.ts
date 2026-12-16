import { SteerRefused, type DisplayedRun, type SteerDispatcher, type SteerSettled } from "@cotal-ai/connector-core";
import { activeSessionsOf } from "./native-idle.js";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";
import type { OpenCode2Event } from "./opencode2-types.js";
import { ownerMessageId } from "./sent-runs.js";

interface Target extends DisplayedRun { execution: number }
interface Pending {
  target: Target;
  finish(outcome: SteerSettled | Error): void;
}

/** Pin the displayed run and execution on admission. The native inbox is session-scoped, so the
 *  prompt does not wake an idle session. Only delivery in the pinned execution settles it. */
export function opencodeSteer2(api: OpenCodeApi, signal: AbortSignal, current: () => Target | undefined, execution: () => number | undefined): {
  dispatcher: SteerDispatcher<Target>;
  event(event: OpenCode2Event): void;
  ended(sessionID: string): void;
} {
  const pending = new Map<string, Pending>();
  const live = (target: Target) => {
    const now = current();
    return !signal.aborted && now?.threadId === target.threadId && now.runId === target.runId && now.execution === target.execution;
  };
  const path = (id: string) => `/api/session/${encodeURIComponent(id)}`;
  const call = (ms: number) => ({ redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) } as const);
  const cancel = (sessionID: string, id: string) =>
    api(`${path(sessionID)}/inbox/${encodeURIComponent(id)}`, { ...call(3000), method: "DELETE" }, undefined, 64 * 1024).catch(() => undefined);

  function watch(id: string, target: Target): Promise<SteerSettled> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void cancel(target.threadId, id);
        finish(new Error("OpenCode did not confirm steer delivery."));
      }, 30_000);
      timer.unref?.();
      const stopped = () => finish(new Error("OpenCode stopped before confirming steer delivery."));
      const finish: Pending["finish"] = (outcome) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
        pending.delete(id);
        if (outcome instanceof Error) reject(outcome);
        else resolve(outcome);
      };
      pending.set(id, { target, finish });
      signal.addEventListener("abort", stopped, { once: true });
    });
  }

  return {
    dispatcher: {
      reach: "next-request",
      as: "user",
      steerTarget(run) {
        const target = current();
        if (!target || target.threadId !== run.threadId || target.runId !== run.runId) throw new SteerRefused("The displayed run is no longer active.");
        return target;
      },
      async steer(target, words) {
        const active = await api("/api/session/active", call(3000), undefined, 2 * 1024 * 1024).then(activeSessionsOf, () => undefined);
        if (!active || !(target.threadId in active) || !live(target)) throw new SteerRefused("OpenCode did not confirm the displayed execution is still active.");
        const id = ownerMessageId(words.id);
        const settling = watch(id, target);
        // Delivery can precede the HTTP answer. Follow the event even if the answer is lost.
        void settling.catch(() => {});
        try {
          await api(`${path(target.threadId)}/prompt`, {
            ...call(5000), method: "POST", body: JSON.stringify({ id, text: words.text, delivery: "steer", resume: false }),
          }, undefined, 256 * 1024);
        } catch (error) {
          if (error instanceof OpenCodeHttpError && [400, 401, 403, 404].includes(error.status)) {
            pending.get(id)?.finish({ outcome: "dropped" });
            throw new SteerRefused("OpenCode refused the steer.");
          }
        }
        if (pending.has(id) && execution() !== target.execution) void cancel(target.threadId, id);
        return { pending: settling };
      },
    },
    event(ev) {
      if (ev.type !== "session.inbox.delivered" && ev.type !== "session.inbox.cancelled") return;
      const { inboxID, sessionID } = ev.data ?? {};
      if (typeof inboxID !== "string") return;
      const item = pending.get(inboxID);
      if (!item || sessionID !== item.target.threadId || ev.durable?.aggregateID !== sessionID) return;
      item.finish(ev.type === "session.inbox.cancelled" ? { outcome: "dropped" }
        : execution() === item.target.execution ? { outcome: "appended" }
          : new Error("OpenCode delivered the steer outside its requested execution."));
    },
    ended(sessionID) {
      for (const [id, item] of pending) if (item.target.threadId === sessionID) void cancel(sessionID, id);
    },
  };
}
