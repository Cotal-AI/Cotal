import { invoke } from "@tauri-apps/api/core";
import { appManagementMessages, parseApps, serviceOwnerOf, unknownAppChange, type AgentApp, type AppManagement, type ServiceOwner, type ServiceRefresh } from "./agent-apps-model";
import { DaemonRefusal } from "./model";

export interface AppResult { app?: AgentApp; apps?: AgentApp[]; management?: AppManagement; serviceOwner?: ServiceOwner; serviceRefresh?: ServiceRefresh; pathAdded?: string }

const phases = {
  started: "Preparing the installation.", checking: "Checking the installation.", downloading: "Downloading the installer from its maker.",
  applying: "Installing the application.", verifying: "Checking the installed application.", finished: "Installation finished.",
};

function details(value: Record<string, unknown>): AppResult {
  const refresh = value.serviceRefresh as Partial<ServiceRefresh> | undefined;
  return {
    serviceOwner: serviceOwnerOf(value.serviceOwner),
    ...(refresh?.state === "refreshed" ? { serviceRefresh: { state: "refreshed" } } : refresh?.state === "pending" ? {
      serviceRefresh: { state: "pending", reason: refresh.reason === "agents-running" ? "agents-running" : "unconfirmed" },
    } : {}),
    ...(typeof value.pathAdded === "string" && value.pathAdded.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value.pathAdded) ? { pathAdded: value.pathAdded } : {}),
  };
}

export async function retainedAppList(refresh: boolean): Promise<AppResult> {
  const reply = await invoke<Record<string, unknown>>("agent_app_request", { request: { op: "list", ...(refresh ? { refresh: true } : {}) } });
  const management = reply?.management;
  if (reply?.kind !== "list" || (management !== "local" && management !== "service" && (typeof management !== "string" || !Object.hasOwn(appManagementMessages, management)))) {
    throw new Error("Cotal could not confirm how this copy can manage agent apps.");
  }
  return { ...details(reply), management: management as AppManagement, apps: parseApps(reply) };
}

type AppChange = { op: "install"; app: string } | { op: "update"; app: string; confirmedVersion: string };

export async function retainedAppChange(change: AppChange, onProgress: (line: string) => void): Promise<AppResult> {
  const { op, app: name } = change;
  const unknown = () => new DaemonRefusal("OPERATION_UNKNOWN", unknownAppChange);
  const call = async (request: object) => {
    try { return await invoke<Record<string, unknown>>("agent_app_request", { request }); }
    catch { throw unknown(); }
  };
  const failure = op === "update" ? "The update did not finish" : "The installer did not finish";
  let reply = await call(change);
  if (reply?.kind === "refusal") {
    const reason = (reply.reason as { code?: unknown } | undefined)?.code;
    if (reason === "conflict" || reason === "not-found") throw unknown();
    const message = reason === "busy" ? "Another change is still running" : reason === "prerequisite-missing" ? "A required application is missing" : failure;
    throw new DaemonRefusal("OPERATION_FAILED", message);
  }
  const operationId = reply?.operationId;
  if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(operationId)) throw unknown();
  let after = 0;
  while (reply?.kind === "operation" && reply.operationId === operationId && Array.isArray(reply.events)) {
    for (const event of reply.events) {
      if (!event || !Number.isSafeInteger(event.seq) || event.seq <= after) continue;
      after = event.seq;
      if (typeof event.stage === "string" && Object.hasOwn(phases, event.stage)) {
        const text = op === "update" && event.stage === "started" ? "Preparing the update." : phases[event.stage as keyof typeof phases];
        onProgress(text);
      }
    }
    if (reply.state === "succeeded") {
      try {
        const app = parseApps({ apps: [reply.app] })[0];
        if (app?.name !== name || app.state === "missing") throw unknown();
        return { ...details(reply.result as Record<string, unknown> ?? {}), app };
      } catch { throw unknown(); }
    }
    if (reply.state === "refused" && op === "update") throw unknown();
    if (reply.state === "failed" || reply.state === "refused") throw new DaemonRefusal("OPERATION_FAILED", failure);
    if (reply.state !== "running") break;
    await new Promise(resolve => window.setTimeout(resolve, 300));
    reply = await call({ op: "operation", operationId, after });
  }
  throw unknown();
}
