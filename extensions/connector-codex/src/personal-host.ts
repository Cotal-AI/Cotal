import { createCodexPersonalHost as createHost, type CodexPersonalHost, type CodexPersonalHostOptions } from "@cotal-ai/connector-core";
import { startCodexPersonalEvents } from "./personal-events.js";

export type { ApprovalNotice } from "@cotal-ai/connector-core";

/** The personal host with Codex's own rollout publisher. */
export function createCodexPersonalHost(o: Omit<CodexPersonalHostOptions, "events">): CodexPersonalHost {
  return createHost({ ...o, events: startCodexPersonalEvents });
}
