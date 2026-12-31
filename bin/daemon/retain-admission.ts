import type { WorkerConnection, WorkerRequest } from "./worker-protocol.js";
import type { ParsedDaemonRequest } from "./protocol.js";
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";

export class RetainStopBusy extends Error {
  constructor(readonly activity: string) { super(`The background service is ${activity}. Wait for it to finish, then try again.`); }
}

export function holdUpdateForRetainStop(updates: () => { holdRetainStop(): () => void } | undefined) {
  let held = false;
  return {
    held: () => held,
    hold() {
      const current = updates();
      if (!current) throw new RetainStopBusy("starting its update controller");
      const release = current.holdRetainStop();
      held = true;
      return () => { held = false; release(); };
    },
  };
}

export function automaticUpdateRetainHold(busy: () => boolean) {
  let held = false;
  return {
    held: () => held,
    hold() {
      if (held || busy()) throw new RetainStopBusy("working on an update");
      held = true;
      return () => { held = false; };
    },
  };
}

/** A Linux probe holds these domains until commit closes the service or abort gives them back. */
export async function holdRetainStopDomains(deps: {
  busy(): boolean;
  holdService(): () => void;
  holdUpdate?(): () => void;
  holdWorker(): Promise<() => Promise<void>>;
  gate(held: boolean): void;
}): Promise<() => Promise<void>> {
  const releases: (() => void | Promise<void>)[] = [];
  const release = async () => {
    let firstError: unknown;
    try { for (const giveBack of releases.reverse()) { try { await giveBack(); } catch (error) { firstError ??= error; } } }
    finally { deps.gate(false); }
    if (firstError !== undefined) throw firstError;
  };
  deps.gate(true);
  try {
    if (deps.busy()) throw new RetainStopBusy("working on another service change");
    releases.push(deps.holdService());
    if (deps.holdUpdate) releases.push(deps.holdUpdate());
    releases.push(await deps.holdWorker());
    return release;
  } catch (error) { await release(); throw error; }
}

const activities: Record<ParsedDaemonRequest["op"], string | null> = {
  status: null, "status-watch": null, ack: null, "daemon-handoff": null, "daemon-retain-stop": null,
  "agent-app-manage": null, "agent-app-account": null, "agent-app-versions": null, "agent-apps": null, "connect-check": null, "logout-review": null, spaces: null,
  "service-status": null, "service-disconnect-review": null,
  "daemon-stop": "stopping the background service", "restore-lifetime": "restoring the service record",
  "service-hold-admission": "preparing a service change",
  "login-start": "signing in", logout: "signing out", "logout-repair": "repairing sign-out",
  register: "registering a space", "register-again": "registering a space",
  "space-intent": "changing a space connection", "space-recover": "recovering a space connection",
  "service-connect": "connecting a space", "service-disconnect": "disconnecting a space",
  "connectors-repair": "repairing connectors", "manager-start": "starting an agent host",
  "manager-repair-cleanup": "repairing an agent host", "managers-stop": "stopping agent hosts",
  "managers-prepare-restart": "preparing to restart agent hosts", "managers-abort-restart": "releasing a restart hold",
  "agent-app-install": "installing an agent app", "agent-app-update": "updating an agent app",
  "agent-app-remove": "removing an agent app", "agent-app-sign-in": "signing in to an agent app",
  "agent-app-sign-out": "checking or signing out of an agent app",
  "agent-app-setup": "setting up an agent app", "agent-stop": "stopping an agent",
  "agent-app-sign-in-cancel": "cancelling an agent app sign-in", "login-cancel": "cancelling sign-in",
  "manager-status": "checking an agent host", "agent-terminal": "opening an agent terminal",
  "update-check": "checking for updates", "update-settings": "changing update settings", name: "changing the computer name",
};

export function retainedStopActivity(request: ParsedDaemonRequest): string | null {
  if (request.op === "spaces" && request.refresh) return "refreshing the account's spaces";
  if (request.op === "agent-apps" && request.refresh) return "refreshing agent apps";
  if (request.op === "agent-app-sign-out" && "check" in request) return null;
  if (request.op === "agent-app-manage" && request.request.op !== "read") return "changing an agent app for Cotal Cloud";
  if (request.op === "agent-app-account" && request.request.op !== "read") return "signing an agent app in or out for Cotal Cloud";
  if (request.op === "name" && request.name === undefined) return null;
  return activities[request.op];
}

/** Count work to settlement, rather than until a requester disconnects or times out. */
export function retainAdmission() {
  const active = new Map<object, string>();
  let held = false;
  return {
    hold() {
      const activity = active.values().next().value;
      if (activity) throw new RetainStopBusy(activity);
      if (held) throw new RetainStopBusy("preparing another service handover");
      held = true;
    },
    release() { held = false; },
    held: () => held,
    track(request: WorkerRequest, connection: WorkerConnection, dispatch: (request: WorkerRequest, connection: WorkerConnection) => void) {
      const activity = retainedStopActivity(request);
      if (!activity) { dispatch(request, connection); return; }
      if (held) {
        void connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false,
          error: { code: "HANDOFF_BUSY", message: "The background service is preparing a handover. Try again when it finishes." } });
        return;
      }
      const key = {};
      active.set(key, activity);
      const tasks: Promise<unknown>[] = [];
      try {
        dispatch(request, { ...connection, replyTask(task) { tasks.push(task); connection.replyTask(task); }, background(task) { tasks.push(task); } });
      } finally { void Promise.allSettled(tasks).then(() => active.delete(key)); }
    },
  };
}
