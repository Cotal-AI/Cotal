import { invoke } from "@tauri-apps/api/core";
import { appManagementMessages, parseApps, serviceOwnerOf, unknownAppChange, type AgentApp, type AppManagement, type ServiceOwner, type ServiceRefresh } from "./agent-apps-model";
import { DaemonRefusal } from "./model";

export interface AppResult { app?: AgentApp; apps?: AgentApp[]; management?: AppManagement; serviceOwner?: ServiceOwner; serviceRefresh?: ServiceRefresh; pathAdded?: string }

const phases = {
  started: "Preparing the installation.", checking: "Checking where this computer looks for apps.", downloading: "Downloading and running the maker’s installer.",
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

export async function retainedAppInstall(name: string, onProgress: (line: string) => void, confirmation?: string): Promise<AppResult> {
  const unknown = () => new DaemonRefusal("OPERATION_UNKNOWN", unknownAppChange);
  const refusal = (reason: unknown): DaemonRefusal => {
    const code = (reason as { code?: unknown } | undefined)?.code;
    if (code === "already-installed") return new DaemonRefusal("OPERATION_UNKNOWN", "The application is already installed. Choose Check again to see it.");
    if (code === "confirmation-required") return new DaemonRefusal("OPERATION_UNKNOWN", "The installer information is missing or changed. Choose Check again before installing.");
    if (code === "pickup-unconfirmed") return new DaemonRefusal("OPERATION_UNKNOWN", "The installer ran, but Cotal couldn’t find the app. It may have left files or changed your application search path. Choose Check again.");
    if (code === "failed") return new DaemonRefusal("OPERATION_UNKNOWN", "Cotal couldn’t finish the installation. The installer may have left files or changed your application search path. Choose Check again.");
    if (code === "conflict" || code === "not-found") return unknown();
    const message = code === "busy" ? "Another change is still running. Wait for it to finish" : code === "prerequisite-missing" ? "A required application is missing" : "This application cannot be installed here";
    return new DaemonRefusal("OPERATION_FAILED", message);
  };
  const call = async (request: object) => {
    try { return await invoke<Record<string, unknown>>("agent_app_request", { request }); }
    catch { throw unknown(); }
  };
  let reply = await call({ op: "install", app: name, ...(confirmation ? { confirmation } : {}) });
  if (reply?.kind === "refusal") throw refusal(reply.reason);
  const operationId = reply?.operationId;
  if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(operationId)) throw unknown();
  let after = 0;
  while (reply?.kind === "operation" && reply.operationId === operationId && Array.isArray(reply.events)) {
    for (const event of reply.events) {
      if (!event || !Number.isSafeInteger(event.seq) || event.seq <= after) continue;
      after = event.seq;
      if (typeof event.stage === "string" && Object.hasOwn(phases, event.stage)) onProgress(phases[event.stage as keyof typeof phases]);
    }
    if (reply.state === "succeeded") {
      try {
        const app = parseApps({ apps: [reply.app] })[0];
        if (app?.name !== name || app.state === "missing") throw unknown();
        return { ...details(reply.result as Record<string, unknown> ?? {}), app };
      } catch { throw unknown(); }
    }
    if (reply.state === "failed" || reply.state === "refused") throw refusal(reply.reason);
    if (reply.state !== "running") break;
    await new Promise(resolve => window.setTimeout(resolve, 300));
    reply = await call({ op: "operation", operationId, after });
  }
  throw unknown();
}
