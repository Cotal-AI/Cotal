import { createHmac, randomBytes } from "node:crypto";
import { NativeRefused, type NativeActResult, type NativeSettlement } from "@cotal-ai/connector-core";
import type { NativeTaskRow } from "@cotal-ai/core";
import type { ClaudeBackground } from "./session-gate.js";
import { record } from "./structured-transport.js";

const MAX_TASKS = 256;
const boundedId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;
const rowId = (salt: Buffer, task: string, run: unknown): string =>
  createHmac("sha256", salt).update(JSON.stringify([task, run])).digest("base64url");

const SCHEDULES = new Set(["CronCreate", "ScheduleWakeup"]);
/** Whether Claude asks for a scheduled wake-up in this frame. */
function schedules(frame: Record<string, unknown>): boolean {
  const content = frame.type === "assistant" ? record(frame.message)?.content : undefined;
  return Array.isArray(content) && content.some((part) => part?.type === "tool_use" && SCHEDULES.has(part.name));
}

interface Snapshot { items: NativeTaskRow[]; targets: Map<string, string> }

function project(value: unknown, salt: Buffer, titleFor: (id: string) => string): Snapshot | undefined {
  if (!Array.isArray(value) || value.length > MAX_TASKS) return undefined;
  const items: NativeTaskRow[] = [], targets = new Map<string, string>(), seen = new Set<string>();
  for (const raw of value) {
    const task = record(raw);
    if (!task || !boundedId(task.task_id) || (task.run_id !== undefined && !boundedId(task.run_id)) || !boundedId(task.task_type)) return undefined;
    if (seen.has(task.task_id)) return undefined;
    seen.add(task.task_id);
    const id = rowId(salt, task.task_id, task.run_id);
    const agent = task.task_type === "local_agent";
    // Native stop accepts only task_id. Resumable agents can reuse it for another run; do not offer them.
    if (task.task_type === "local_bash" && boundedId(task.run_id) && task.parent_task_id == null && (task.ambient === undefined || task.ambient === false))
      targets.set(id, task.task_id);
    const title = targets.has(id) ? titleFor(id) : agent ? "Background agent" : "Background task";
    items.push({ id, title, scope: "session", taskType: agent ? "agent" : "background",
      state: "running", actions: targets.has(id) ? [{ action: "task-stop", availability: "enabled" }] : [] });
  }
  return { items: items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), targets };
}

/** A new process starts with no live tasks. The native stream then replaces the whole running set. */
export function structuredTasks(threadId: string) {
  const salt = randomBytes(32);
  let snapshot: Snapshot | undefined = { items: [], targets: new Map() };
  let changed: (() => void) | undefined;
  let lastNumber = 0;
  let scheduled = false;
  let pending: { id: string; finish: (outcome: NativeSettlement) => void } | undefined;
  function terminal(frame: Record<string, unknown>): void {
    const { task_id, run_id, status } = frame;
    if (!boundedId(task_id) || !boundedId(run_id) || (status !== "stopped" && status !== "completed" && status !== "failed")) return;
    const id = rowId(salt, task_id, run_id);
    if (snapshot?.targets.delete(id)) {
      snapshot.items = snapshot.items.filter(row => row.id !== id);
      changed?.();
    }
    if (pending?.id !== id) return;
    const { finish } = pending;
    pending = undefined;
    finish(status === "stopped" ? { status: "applied" }
      : { status: "refused", code: "failed-precondition", reason: "The task ended without being stopped." });
  }
  return {
    get items() { return snapshot?.items; },
    /** The native task set holds no scheduled wake-up, so after a request for one this can't be known. */
    background(): ClaudeBackground {
      if (snapshot?.items.length) return snapshot.items.some((row) => row.taskType === "background") ? "command" : "task";
      return snapshot && !scheduled ? "none" : "unknown";
    },
    watch(listener: () => void) { changed = listener; },
    observe(frame: Record<string, unknown>) {
      scheduled ||= schedules(frame);
      if (frame.type !== "system" || frame.session_id !== threadId || frame.parent_tool_use_id != null) return;
      if (frame.subtype === "task_notification") return terminal(frame);
      if (frame.subtype !== "background_tasks_changed") return;
      const previous = snapshot?.items;
      const existing = new Map(previous?.filter(row => row.actions.length).map(row => [row.id, row.title]));
      snapshot = project(frame.tasks, salt, (id) => existing.get(id) ?? `Background command ${++lastNumber}`);
      if (JSON.stringify(previous) !== JSON.stringify(snapshot?.items)) changed?.();
    },
    async stop(id: string, request: (nativeId: string) => Promise<unknown>, settle: (outcome: NativeSettlement) => void): Promise<NativeActResult> {
      const task = snapshot?.targets.get(id);
      if (!task) throw new NativeRefused("The background task is no longer available to stop.");
      if (pending) throw new NativeRefused("A background task stop is still pending.", "unavailable");
      // Acknowledgements for missing and already-ended tasks also succeed. Only the matching native
      // terminal event settles this write, including when it arrives before the control reply.
      return new Promise((resolve, reject) => {
        pending = { id, finish: (outcome) => { settle(outcome); resolve({ status: "applying" }); } };
        void request(task).catch(reject);
      });
    },
  };
}
