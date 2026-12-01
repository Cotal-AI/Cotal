import { isCommandFailure } from "@cotal-ai/workspace";
import type { AgentApp, AgentAppResult, AppManagement, TypedAppInstall } from "./desktop-agent-apps.js";
import { AgentAppOperations, type AgentAppRequester, type OperationSnapshot } from "./agent-app-operations.js";
import type { AgentAppAction, AgentAppSessionRequest } from "./agent-app-session-request.js";

export interface AgentAppRow extends AgentApp {
  readonly actions: readonly AgentAppAction[];
  readonly nextAction?: "install" | "update" | "sign-in";
}

type ReasonCode = "not-found" | "unsupported" | "local-sign-in-required" | "prerequisite-missing" | "busy" | "conflict" | "confirmation-required" | "already-installed" | "pickup-unconfirmed" | "failed";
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
  /** `signal` is the caller's lifetime: a host that probes checks it before probing. */
  list(refresh?: true, signal?: AbortSignal): Promise<List>;
  install(app: string, stage: TypedAppInstall["stage"], signal: AbortSignal, confirmation?: string): Promise<Install>;
}

function refusal(code: ReasonCode, app?: AgentAppRow): AgentAppReply {
  return { kind: "refusal", reason: { code }, ...(app ? { app } : {}) };
}

function reply(snapshot: Snapshot | undefined): AgentAppReply {
  if (!snapshot) return refusal("not-found");
  return { kind: "operation", ...snapshot, events: snapshot.events.map(({ seq, event }) => ({ seq, ...event })) };
}

function publicApp(app: AgentApp, writable: boolean, caller: AgentAppRequester): AgentAppRow {
  const { signIn: _, install, ...fields } = app;
  // The legacy status command proves neither the launched profile nor stored-login origin.
  const state = caller.kind === "manager" && (app.state === "signed-in" || app.state === "signed-out") ? "installed" : app.state;
  // Desktop shows any third-party consent separately, and the host checks the same declaration again.
  const canInstall = writable && app.state === "missing" && !!app.install && !app.install.needs?.length &&
    caller.kind === "native" && (!app.package || !!app.install.confirmation);
  const disclosed = caller.kind === "native" ? install : install && { source: install.source, ...(install.needs ? { needs: install.needs } : {}) };
  return { ...fields, state, ...(disclosed ? { install: disclosed } : {}), ...(caller.kind === "native" && app.signIn ? { signIn: true } : {}), actions: canInstall ? ["install"] : [], ...(canInstall ? { nextAction: "install" } : {}) };
}

/** One instance per retained host. The transport supplies identity outside the request. */
export function createAgentAppRequest(host: Host) {
  const operations = new AgentAppOperations<AgentAppRow, Progress, Reason, InstallDetails>();
  // The list is a display/consent receipt only. Installation still checks ownership, declaration,
  // PATH and prerequisites under the mutation lock. One native pipe owns one latest list.
  let latest: { session: string; list: List } | undefined;
  const request = async (req: AgentAppSessionRequest, caller: AgentAppRequester, signal?: AbortSignal): Promise<AgentAppReply> => {
    if (signal?.aborted) return refusal("conflict");
    switch (req.op) {
      case "operation": return reply(operations.read(caller, req.operationId, req.after));
      case "cancel": return reply(operations.cancel(caller, req.operationId));
      case "answer":
        return operations.answer(caller, req.operationId, req.code)
          ? reply(operations.read(caller, req.operationId)) : refusal("not-found");
    }
    if (req.op !== "list" && caller.kind !== "native") return refusal("unsupported");
    if (req.op === "list" && caller.kind === "native") latest = undefined;
    const listing = req.op === "list" ? await host.list(caller.kind === "native" ? req.refresh : undefined, signal)
      : caller.kind === "native" && latest?.session === caller.session ? latest.list : undefined;
    if (!listing || signal?.aborted) return refusal("conflict");
    if (req.op === "list" && caller.kind === "native") latest = { session: caller.session, list: listing };
    const { apps, management, serviceOwner, serviceRefresh } = listing;
    const writable = management === "local" || management === "service";
    if (req.op === "list") return { kind: "list", apps: apps.map(app => publicApp(app, writable, caller)),
      ...(caller.kind === "native" ? { management, ...(serviceOwner ? { serviceOwner } : {}), ...(serviceRefresh ? { serviceRefresh } : {}) } : {}) };
    const observed = apps.find(app => app.name === req.app);
    if (!observed) return refusal("not-found");
    const app = publicApp(observed, writable, caller);
    if (!writable || signal?.aborted) return refusal("conflict", app);
    if (req.op === "sign-in" || req.op === "switch") return refusal("local-sign-in-required", app);
    if (req.op !== "install" || !observed.install || caller.kind !== "native") return refusal("unsupported", app);
    if ((observed.package || req.confirmation) && (!req.confirmation || req.confirmation !== observed.install.confirmation)) return refusal("confirmation-required", app);
    if (observed.install.needs?.length) return refusal("prerequisite-missing", app);
    if (!app.actions.includes("install")) return refusal("conflict", app);
    const started = operations.start(caller, app, 16 * 60_000, async work => {
      if (work.signal.aborted) return { state: "cancelled" };
      work.event({ stage: "started" });
      try {
        const { app: installed, pathAdded, serviceRefresh, serviceOwner } = await host.install(req.app, stage => work.event({ stage }), work.signal, req.confirmation);
        if (latest?.session === caller.session) latest = { session: caller.session, list: { ...latest.list,
          management: serviceOwner ? "other-copy" : latest.list.management,
          apps: latest.list.apps.map(row => row.name === installed.name ? installed : row),
        } };
        work.event({ stage: "finished" });
        const result = caller.kind === "native" && (pathAdded || serviceRefresh || serviceOwner) ? {
          ...(pathAdded ? { pathAdded } : {}), ...(serviceRefresh ? { serviceRefresh } : {}), ...(serviceOwner ? { serviceOwner } : {}),
        } : undefined;
        return { state: "succeeded", app: publicApp(installed, !serviceOwner, caller), ...(result ? { result } : {}) };
      } catch (error) {
        // A killed installer may have written before it exited. Never claim rollback.
        if (work.signal.aborted) return { state: "unknown" };
        const code = isCommandFailure(error) ? error.native?.code : undefined;
        if (code === "APP_MUTATION_BUSY") return { state: "refused", reason: { code: "busy" } };
        if (code === "INSTALLER_CONFIRMATION") return { state: "refused", reason: { code: "confirmation-required" } };
        if (code === "INSTALLER_ALREADY_INSTALLED") return { state: "refused", reason: { code: "already-installed" } };
        if (code === "INSTALLER_NEEDS") return { state: "refused", reason: { code: "prerequisite-missing" } };
        return { state: "failed", reason: { code: code === "INSTALLER_PICKUP" ? "pickup-unconfirmed" : "failed" } };
      }
    });
    return started ? reply(started) : refusal("busy", app);
  };
  return { request, disconnect: (caller: AgentAppRequester) => {
    if (caller.kind === "native" && latest?.session === caller.session) latest = undefined;
    operations.disconnect(caller);
  } };
}
