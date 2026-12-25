/** A thread item as the notifications carry it, with only the fields the host reads. */
export interface ThreadItem {
  type?: string;
  id?: string;
  text?: string;
  phase?: string;
  command?: string;
  exitCode?: number | null;
  tool?: string;
  status?: string;
  arguments?: unknown;
  [k: string]: unknown;
}

export type TurnStatus = "completed" | "interrupted" | "failed" | "unknown" | "inProgress";

export class AppServerRpcError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(message);
    this.name = "AppServerRpcError";
  }
}

/** JSON-RPC request rejections: invalid request, missing method, or invalid parameters. */
export function isRpcRequestRejection(error: AppServerRpcError): boolean {
  return error.code === -32600 || error.code === -32601 || error.code === -32602;
}

export interface CodexSkill {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
}

export interface CodexModel {
  model?: string;
  supportedReasoningEfforts?: { reasoningEffort?: string }[];
  defaultReasoningEffort?: string;
}

export interface ModelSelection {
  model: string;
  effort: string;
}

export const CODEX_COLLABORATION_MODES = ["default", "plan"] as const;
export type CodexCollaborationMode = (typeof CODEX_COLLABORATION_MODES)[number];

export interface CodexThreadSettings {
  mode: string;
  turnMode: string;
  model?: string;
  effort: string | null;
  approvalPolicy?: string;
  sandbox?: string;
}

export interface RemoteEndpoint {
  url: string;
  token: string;
  tokenFile: string;
}

export interface ServerRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  gen: number;
}
