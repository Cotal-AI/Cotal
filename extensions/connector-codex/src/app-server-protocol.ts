/** The app-server v2 shapes {@link AppServerDriver} reads and answers, apart from the driver itself.
 *  The two files hold every protocol shape this connector depends on. */

/** A thread item as the notifications carry it — only the fields the host reads. */
export interface ThreadItem {
  type?: string;
  id?: string;
  text?: string;
  /** agentMessage: `commentary` (preamble) or `final_answer`. */
  phase?: string;
  /** commandExecution */
  command?: string;
  exitCode?: number | null;
  /** mcpToolCall */
  tool?: string;
  status?: string;
  arguments?: unknown;
  [k: string]: unknown;
}

/** Terminal turn statuses (`inProgress` is the only non-terminal one). `unknown` is not a status
 *  the wire sends; it is what a missing or unrecognized `turn.status` maps to, kept distinct from
 *  `interrupted` so the host can treat an operator's Escape (a real interrupt) and a protocol
 *  surprise (an unknown outcome) differently at the ack boundary. */
export type TurnStatus = "completed" | "interrupted" | "failed" | "unknown" | "inProgress";

/** An error the app-server answered to a request, as distinct from a request it never answered. */
export class AppServerRpcError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(message);
    this.name = "AppServerRpcError";
  }
}

/** One skill as `skills/list` reports it (measured on codex-cli 0.170.0). */
export interface CodexSkill {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
}

/** One model as `model/list` reports it, with only the fields the model switch reads. */
export interface CodexModel {
  model?: string;
  supportedReasoningEfforts?: { reasoningEffort?: string }[];
  defaultReasoningEffort?: string;
}

/** The model and reasoning effort a thread runs from its next turn. */
export interface ModelSelection {
  model: string;
  effort: string;
}

/** The collaboration modes Codex lists in `collaborationMode/list` (codex-cli 0.170.0: Plan and
 *  Default). Its protocol accepts more names, which it does not list, so the seat offers these two. */
export const CODEX_COLLABORATION_MODES = ["default", "plan"] as const;
export type CodexCollaborationMode = (typeof CODEX_COLLABORATION_MODES)[number];

/** What the seat reads of a thread's settings. `mode` is a string because a TUI on the same thread
 *  can choose a mode the seat does not offer. */
export interface CodexThreadSettings {
  /** The mode Codex reports for the thread: what its next turn starts with. */
  mode: string;
  /** The mode the thread's last turn started with, or the thread's first mode before any turn: what
   *  is in force now. */
  turnMode: string;
  model?: string;
  effort: string | null;
  /** `untrusted`, `on-request`, `never`, or `granular` for Codex's per-kind policy. */
  approvalPolicy?: string;
  /** The sandbox policy's `type`: `readOnly`, `workspaceWrite`, `dangerFullAccess` or `externalSandbox`. */
  sandbox?: string;
}

/** An approval policy's name: the string, or `granular` for the object form. */
export function approvalName(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "granular" in v) return "granular";
  return undefined;
}

/** One decoded line off the app-server: a response, a notification, or a server→client request. */
export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** A request the app-server sent this host, such as an approval. `gen` is the incarnation that
 *  sent it: an answer reaches only that one. */
export interface ServerRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  gen: number;
}
