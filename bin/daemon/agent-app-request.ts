import type { AgentApp, AgentAppResult } from "./desktop-agent-apps.js";
import { AgentAppOperations, type AgentAppRequester, type OperationSnapshot } from "./agent-app-operations.js";
import type { AgentAppAction, AgentAppSessionRequest } from "./agent-app-session-request.js";

export interface AgentAppRow extends Omit<AgentApp, "signIn"> {
  readonly actions: readonly AgentAppAction[];
  readonly nextAction?: "install" | "update" | "sign-in";
}

type ReasonCode = "not-found" | "unsupported" | "local-sign-in-required" | "prerequisite-missing" | "busy" | "conflict" | "failed";
type Reason = { readonly code: ReasonCode };
type Progress = { readonly stage: "started" | "checking" | "downloading" | "applying" | "verifying" | "finished" };
type Snapshot = OperationSnapshot<AgentAppRow, Progress, Reason>;
export type AgentAppReply =
  | { readonly kind: "list"; readonly apps: readonly AgentAppRow[] }
  | { readonly kind: "operation"; readonly operationId: string; readonly app: AgentAppRow; readonly state: Snapshot["state"]; readonly events: readonly (Progress & { readonly seq: number })[]; readonly lostBefore?: number; readonly reason?: Reason }
  | { readonly kind: "refusal"; readonly reason: Reason; readonly app?: AgentAppRow };

interface Host {
  list(): Promise<Extract<AgentAppResult, { apps: readonly AgentApp[] }>>;
  install(app: string, stage: (stage: "downloading" | "verifying") => void, signal: AbortSignal): Promise<Extract<AgentAppResult, { app: AgentApp }>>;
}

function refusal(code: ReasonCode, app?: AgentAppRow): AgentAppReply {
  return { kind: "refusal", reason: { code }, ...(app ? { app } : {}) };
}

function reply(snapshot: Snapshot | undefined): AgentAppReply {
  if (!snapshot) return refusal("not-found");
  return { kind: "operation", ...snapshot, events: snapshot.events.map(({ seq, event }) => ({ seq, ...event })) };
}

function publicApp(app: AgentApp, writable: boolean, caller: AgentAppRequester): AgentAppRow {
  const { signIn: _, ...fields } = app;
  // The legacy status command proves neither the launched profile nor stored-login origin.
  const state = caller.kind === "manager" && (app.state === "signed-in" || app.state === "signed-out") ? "installed" : app.state;
  // Desktop has a separate, explicit install confirmation for third-party declarations.
  const canInstall = writable && app.state === "missing" && !!app.install && !app.install.needs?.length &&
    (caller.kind === "native" || !app.package);
  return { ...fields, state, actions: canInstall ? ["install"] : [], ...(canInstall ? { nextAction: "install" } : {}) };
}

/** One instance per retained host. The transport supplies identity outside the request. */
export function createAgentAppRequest(host: Host) {
  const operations = new AgentAppOperations<AgentAppRow, Progress, Reason>();
  const request = async (req: AgentAppSessionRequest, caller: AgentAppRequester, signal?: AbortSignal): Promise<AgentAppReply> => {
    if (signal?.aborted) return refusal("conflict");
    switch (req.op) {
      case "operation": return reply(operations.read(caller, req.operationId, req.after));
      case "cancel": return reply(operations.cancel(caller, req.operationId));
      case "answer":
        return operations.answer(caller, req.operationId, req.code)
          ? reply(operations.read(caller, req.operationId)) : refusal("not-found");
    }
    const { apps, management } = await host.list();
    const writable = management === "local" || management === "service";
    if (req.op === "list") return { kind: "list", apps: apps.map(app => publicApp(app, writable, caller)) };
    const observed = apps.find(app => app.name === req.app);
    if (!observed) return refusal("not-found");
    const app = publicApp(observed, writable, caller);
    if (!writable || signal?.aborted) return refusal("conflict", app);
    if (req.op === "sign-in" || req.op === "switch") return refusal("local-sign-in-required", app);
    if (req.op !== "install" || !observed.install || (caller.kind === "manager" && observed.package)) return refusal("unsupported", app);
    if (observed.install.needs?.length) return refusal("prerequisite-missing", app);
    if (!app.actions.includes("install")) return refusal("conflict", app);
    const started = operations.start(caller, app, 16 * 60_000, async work => {
      if (work.signal.aborted) return { state: "cancelled" };
      work.event({ stage: "started" });
      try {
        const result = await host.install(req.app, stage => work.event({ stage }), work.signal);
        work.event({ stage: "finished" });
        return { state: "succeeded", app: publicApp(result.app, true, caller) };
      } catch {
        // A killed installer may have written before it exited. Never claim rollback.
        return work.signal.aborted ? { state: "unknown" } : { state: "failed", reason: { code: "failed" } };
      }
    });
    return started ? reply(started) : refusal("busy", app);
  };
  return { request, disconnect: (caller: AgentAppRequester) => operations.disconnect(caller) };
}
