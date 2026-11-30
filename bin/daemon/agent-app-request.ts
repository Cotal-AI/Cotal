import type { AgentApp, AgentAppResult, AppManagement } from "./desktop-agent-apps.js";
import { AgentAppOperations, type AgentAppRequester, type OperationSnapshot } from "./agent-app-operations.js";
import type { AgentAppAction, AgentAppSessionRequest } from "./agent-app-session-request.js";
import type { MaintenanceContext, MaintenanceOutcome, MaintenanceProbe } from "./agent-app-maintenance/index.js";

export interface AgentAppRow extends AgentApp {
  readonly actions: readonly AgentAppAction[];
  readonly nextAction?: "install" | "update" | "sign-in";
}

type ReasonCode = "not-found" | "unsupported" | "local-sign-in-required" | "prerequisite-missing" | "busy" | "conflict" | "failed";
type Reason = { readonly code: ReasonCode };
type Progress = { readonly stage: "started" | "checking" | "downloading" | "applying" | "verifying" | "finished" };
type List = Extract<AgentAppResult, { apps: readonly AgentApp[] }>;
type Install = Extract<AgentAppResult, { app: AgentApp }>;
type InstallDetails = Omit<Install, "app">;
type Snapshot = OperationSnapshot<AgentAppRow, Progress, Reason, InstallDetails>;
export type AgentAppReply =
  | { readonly kind: "list"; readonly apps: readonly AgentAppRow[]; readonly management?: AppManagement; readonly serviceRefresh?: List["serviceRefresh"]; readonly serviceOwner?: List["serviceOwner"] }
  | { readonly kind: "operation"; readonly operationId: string; readonly app: AgentAppRow; readonly state: Snapshot["state"]; readonly events: readonly (Progress & { readonly seq: number })[]; readonly lostBefore?: number; readonly reason?: Reason; readonly result?: InstallDetails }
  | { readonly kind: "refusal"; readonly reason: Reason; readonly app?: AgentAppRow };

interface Host {
  list(refresh?: true): Promise<List>;
  install(app: string, stage: (stage: "downloading" | "verifying") => void, signal: AbortSignal): Promise<Install>;
  maintenance?(names: readonly string[], signal: AbortSignal): Promise<readonly (readonly [string, MaintenanceProbe | undefined])[]>;
  update?(name: string, version: string, stage: NonNullable<MaintenanceContext["stage"]>, signal: AbortSignal): Promise<MaintenanceOutcome & { app?: AgentApp }>;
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
  return { ...fields, state, ...(caller.kind === "native" && app.signIn ? { signIn: true } : {}), actions: canInstall ? ["install"] : [], ...(canInstall ? { nextAction: "install" } : {}) };
}

/** One instance per retained host. The transport supplies identity outside the request. */
export function createAgentAppRequest(host: Host) {
  const operations = new AgentAppOperations<AgentAppRow, Progress, Reason, InstallDetails>();
  const request = async (req: AgentAppSessionRequest, caller: AgentAppRequester, signal?: AbortSignal): Promise<AgentAppReply> => {
    if (signal?.aborted) return refusal("conflict");
    switch (req.op) {
      case "operation": return reply(operations.read(caller, req.operationId, req.after));
      case "cancel": return reply(operations.cancel(caller, req.operationId));
      case "answer":
        return operations.answer(caller, req.operationId, req.code)
          ? reply(operations.read(caller, req.operationId)) : refusal("not-found");
    }
    const { apps, management, serviceOwner, serviceRefresh } = await host.list(caller.kind === "native" && req.op === "list" ? req.refresh : undefined);
    const writable = management === "local" || management === "service";
    if (req.op === "list") {
      const native = caller.kind === "native";
      const names = native && writable ? apps.filter(app => app.state !== "missing" && !app.package && (app.name === "claude" || app.name === "codex")).map(app => app.name) : [];
      const probes = new Map(names.length ? await host.maintenance?.(names, signal ?? new AbortController().signal) : undefined);
      return { kind: "list", apps: apps.map(app => {
        const row = publicApp(app, writable, caller);
        const checked = probes.get(app.name);
        if (!checked) return row;
        const available = host.update && checked.update.state === "available" && checked.actions.includes("update");
        return { ...row, update: checked.update, ...(available ? { actions: ["update"] as const, nextAction: "update" as const } : {}) };
      }), ...(native ? { management, ...(serviceOwner ? { serviceOwner } : {}), ...(serviceRefresh ? { serviceRefresh } : {}) } : {}) };
    }
    const observed = apps.find(app => app.name === req.app);
    if (!observed) return refusal("not-found");
    const app = publicApp(observed, writable, caller);
    if (!writable || signal?.aborted) return refusal("conflict", app);
    if (req.op === "sign-in" || req.op === "switch") return refusal("local-sign-in-required", app);
    if (req.op === "update" && caller.kind === "native" && host.update && app.state !== "missing" && !app.package) {
      const version = req.confirmedVersion;
      if (!version) return refusal("conflict", app);
      const update = host.update;
      const started = operations.start(caller, app, 16 * 60_000, async work => {
        if (work.signal.aborted) return { state: "cancelled" };
        work.event({ stage: "started" });
        try {
          const outcome = await update(req.app, version, stage => work.event({ stage }), work.signal);
          if (outcome.state !== "succeeded") return { state: outcome.state, reason: { code: outcome.code } };
          if (!outcome.app) return { state: "unknown" };
          work.event({ stage: "finished" });
          return { state: "succeeded", app: publicApp(outcome.app, true, caller) };
        } catch { return { state: "unknown" }; }
      });
      return started ? reply(started) : refusal("busy", app);
    }
    if (req.op !== "install" || !observed.install || (caller.kind === "manager" && observed.package)) return refusal("unsupported", app);
    if (observed.install.needs?.length) return refusal("prerequisite-missing", app);
    if (!app.actions.includes("install")) return refusal("conflict", app);
    const started = operations.start(caller, app, 16 * 60_000, async work => {
      if (work.signal.aborted) return { state: "cancelled" };
      work.event({ stage: "started" });
      try {
        const { app: installed, pathAdded, serviceRefresh, serviceOwner } = await host.install(req.app, stage => work.event({ stage }), work.signal);
        work.event({ stage: "finished" });
        const result = caller.kind === "native" && (pathAdded || serviceRefresh || serviceOwner) ? {
          ...(pathAdded ? { pathAdded } : {}), ...(serviceRefresh ? { serviceRefresh } : {}), ...(serviceOwner ? { serviceOwner } : {}),
        } : undefined;
        return { state: "succeeded", app: publicApp(installed, !serviceOwner, caller), ...(result ? { result } : {}) };
      } catch {
        // A killed installer may have written before it exited. Never claim rollback.
        return work.signal.aborted ? { state: "unknown" } : { state: "failed", reason: { code: "failed" } };
      }
    });
    return started ? reply(started) : refusal("busy", app);
  };
  return { request, disconnect: (caller: AgentAppRequester) => operations.disconnect(caller) };
}
