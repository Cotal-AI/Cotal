const namedOps = ["install", "update", "remove", "sign-in", "sign-out", "switch"] as const;
export type AgentAppAction = (typeof namedOps)[number];
export type AgentAppSessionRequest =
  | { readonly op: "list"; readonly refresh?: true }
  | { readonly op: Exclude<AgentAppAction, "update">; readonly app: string }
  | { readonly op: "update"; readonly app: string; readonly confirmedVersion?: string }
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
    const app = value.app;
    if (typeof app !== "string" || app.length > 64 || !/^[a-z0-9]/.test(app) || /[^a-z0-9_-]/.test(app)) return;
    if (value.op === "update" && only("app", "confirmedVersion")) {
      if (value.confirmedVersion === undefined) return { op: "update", app };
      const version = value.confirmedVersion;
      if (typeof version === "string" && version.length <= 64 && /^[0-9][0-9A-Za-z.-]*$/.test(version) && !/[^0-9A-Za-z.-]/.test(version)) return { op: "update", app, confirmedVersion: version };
    }
    if (value.op !== "update" && only("app")) return { op: value.op as Exclude<AgentAppAction, "update">, app };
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
