const namedOps = ["install", "update", "remove", "sign-in", "sign-out", "switch"] as const;
export type AgentAppAction = (typeof namedOps)[number];
export type AgentAppSessionRequest =
  | { readonly op: "list"; readonly refresh?: true }
  | { readonly op: "install"; readonly app: string; readonly confirmation?: string }
  | { readonly op: Exclude<AgentAppAction, "install">; readonly app: string }
  | { readonly op: "operation"; readonly operationId: string; readonly after?: number }
  | { readonly op: "cancel"; readonly operationId: string }
  | { readonly op: "answer"; readonly operationId: string; readonly code: string };

/** Project the app-owned pipe's input onto the narrow operation vocabulary before host dispatch. */
export function decodeAgentAppSessionRequest(input: unknown): AgentAppSessionRequest | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  const only = (...fields: string[]) => Object.keys(value).every(key => key === "op" || fields.includes(key));
  if (value.op === "list" && only("refresh")) {
    if (value.refresh === undefined) return { op: "list" };
    if (value.refresh === true) return { op: "list", refresh: true };
  }
  if ((namedOps as readonly unknown[]).includes(value.op)) {
    if (typeof value.app !== "string" || value.app.length > 64 || !/^[a-z0-9]/.test(value.app) || /[^a-z0-9_-]/.test(value.app)) return;
    if (value.op === "install" && only("app", "confirmation")) {
      if (value.confirmation === undefined) return { op: "install", app: value.app };
      if (typeof value.confirmation === "string" && value.confirmation.length === 64 && !/[^a-f0-9]/.test(value.confirmation)) return { op: "install", app: value.app, confirmation: value.confirmation };
    } else if (value.op !== "install" && only("app")) return { op: value.op as Exclude<AgentAppAction, "install">, app: value.app };
    return;
  }
  const id = value.operationId;
  if (typeof id !== "string" || !id.length || id.length > 64 || /[^A-Za-z0-9_-]/.test(id)) return;
  if (value.op === "cancel" && only("operationId")) return { op: "cancel", operationId: id };
  if (value.op === "operation" && only("operationId", "after")) {
    const after = value.after;
    if (after === undefined) return { op: "operation", operationId: id };
    if (typeof after === "number" && Number.isSafeInteger(after) && after >= 0) return { op: "operation", operationId: id, after };
  }
  if (value.op === "answer" && only("operationId", "code") && typeof value.code === "string" &&
      value.code.length > 0 && value.code.length <= 512 && !/[^!-~]/.test(value.code) && !value.code.includes("://")) {
    return { op: "answer", operationId: id, code: value.code };
  }
}
