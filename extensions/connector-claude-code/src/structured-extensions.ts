import type { NativeRows } from "@cotal-ai/core";
import { STRUCTURED_VERSIONS, record } from "./structured-transport.js";

const MAX_NAMES = 256;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9_.-]*$/i;
const SKILL_NAME = /^(?:[a-z0-9][a-z0-9_.-]*:)?[a-z0-9][a-z0-9_.-]*$/i;
type ExtensionItem = Omit<NativeRows["extensions"], "id">;

function safeName(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && value.length <= 120 && pattern.test(value) && !/[\r\n]/.test(value);
}

/** Retain a bounded, top-level init for this seat. A possible reload retires the old inventory. */
export function structuredExtensions(threadId: string, cwd: string) {
  let items: readonly ExtensionItem[] | undefined;
  let changed: (() => void) | undefined;
  return {
    get items() { return items; },
    watch(listener: () => void) { changed = listener; },
    invalidate() {
      if (!items) return;
      items = undefined;
      changed?.();
    },
    observe(frame: Record<string, unknown>) {
      if (items || frame.type !== "system" || frame.subtype !== "init" || frame.session_id !== threadId ||
          frame.parent_tool_use_id != null || frame.cwd !== cwd || typeof frame.claude_code_version !== "string" || !STRUCTURED_VERSIONS.includes(frame.claude_code_version)) return;
      const { plugins, skills } = frame;
      if (!Array.isArray(plugins) || !Array.isArray(skills) || plugins.length + skills.length > MAX_NAMES) return;
      const snapshot: ExtensionItem[] = [];
      const seen = new Set<string>();
      const add = (category: "plugin" | "skill", title: unknown) => {
        if (!safeName(title, category === "plugin" ? PLUGIN_NAME : SKILL_NAME)) return;
        const key = `${category}\0${title}`;
        if (seen.has(key)) return;
        seen.add(key);
        snapshot.push({ category, title, scope: "session", description: "Reported at session initialization.", actions: [] });
      };
      for (const plugin of plugins) add("plugin", record(plugin)?.name);
      for (const skill of skills) add("skill", skill);
      if (snapshot.length === 0 && plugins.length + skills.length !== 0) return;
      items = snapshot;
      changed?.();
    },
  };
}
