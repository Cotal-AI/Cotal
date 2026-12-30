import type { ControlReply } from "@cotal-ai/core";
import type { ExecutionConnector } from "./execution-connector.js";
import { isSessionHandle } from "./harness-sessions.js";
import type { StartAgentOpts } from "./seat-types.js";

/** Reject an unsupported resume before the reserve/mint, so it cannot provision creds + durables
 *  and then throw at buildLaunch. The launch builder remains the backstop. */
export function resumeRefusal(connector: ExecutionConnector, agent: string, resume: string | undefined): ControlReply | undefined {
  if (resume && !connector.supportsResume && !(connector.supportsSnapshotFork && isSessionHandle(resume)))
    return { ok: false, error: `${agent} connector does not support resuming an existing session (resume)` };
}

/** Why a runtime that starts seats outside this host (`delegatedBy`) cannot take `opts`: a choice
 *  only this host can honour. Undefined when there is none. */
export function hostOnlyChoice(opts: StartAgentOpts, delegatedBy: string): string | undefined {
  if (opts.resume) return `${delegatedBy}, so it cannot resume a session held on this host (resume)`;
  if (opts.autoName) return `${delegatedBy}, so it cannot label the seat from its first message (autoName)`;
  if (opts.resolved?.continuity === "exact") return `${delegatedBy}, so it cannot reopen a session held on this host (continuity: exact)`;
  if (typeof opts.cwd === "string" && opts.cwd !== "")
    return `${delegatedBy}, so it cannot run in a directory on this host's filesystem (cwd); the seat runs in its runtime resource's own directory`;
  return undefined;
}
