import { createHmac, randomBytes } from "node:crypto";
import type { NativeTaskRow } from "@cotal-ai/core";
import { record } from "./structured-transport.js";

const MAX_TASKS = 256;
const boundedId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

function project(value: unknown, salt: Buffer): NativeTaskRow[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TASKS) return undefined;
  const rows: NativeTaskRow[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const task = record(raw);
    if (!task || !boundedId(task.task_id) || (task.run_id !== undefined && !boundedId(task.run_id)) || !boundedId(task.task_type)) return undefined;
    const id = createHmac("sha256", salt).update(JSON.stringify([task.task_id, task.run_id])).digest("base64url");
    if (seen.has(id)) return undefined;
    seen.add(id);
    const agent = task.task_type === "local_agent";
    rows.push({ id, title: agent ? "Background agent" : "Background task", scope: "session", taskType: agent ? "agent" : "background",
      state: "running", actions: [] });
  }
  return rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** A new process starts with no live tasks. The native stream then replaces the whole running set. */
export function structuredTasks(threadId: string) {
  const salt = randomBytes(32);
  let items: readonly NativeTaskRow[] | undefined = [];
  let changed: (() => void) | undefined;
  return {
    get items() { return items; },
    watch(listener: () => void) { changed = listener; },
    observe(frame: Record<string, unknown>) {
      if (frame.type !== "system" || frame.subtype !== "background_tasks_changed" || frame.session_id !== threadId || frame.parent_tool_use_id != null) return;
      const next = project(frame.tasks, salt);
      if (JSON.stringify(items) === JSON.stringify(next)) return;
      items = next;
      changed?.();
    },
  };
}
