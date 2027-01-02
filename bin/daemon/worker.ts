import { join } from "node:path";
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import type { ServeOptions, ServerCounters } from "./server.js";
import type { createDiskFullState } from "./disk-state.js";
import { DAEMON_WORKER_PROTOCOLS, endsWithItsRequest, negotiateDaemonWorkerProtocol, type WorkerConnection, type WorkerRequest } from "./worker-protocol.js";
import { retainAdmission, RetainStopBusy } from "./retain-admission.js";
import type { AgentAppApproval, ConnectCheckResult, DaemonGenerationMeta, DaemonResponse, DaemonStatus, HostedManager, HostingCheckResult, RegisterResult, ServiceConnectionResult } from "./protocol.js";
import { createLoginCoordinator } from "./login.js";
import { connectCheck, hostingCheck } from "./connect.js";
import { serviceReconnectStatus, type ServiceConnections } from "./service.js";
import { serviceIdentityRepairSpaces } from "./service-records.js";
import { hasCheckableServiceRegistration } from "./register.js";
import { CommandFailure, isCommandFailure, isConnectRefusal, isDiskFull, isMeshRegistryError, managerMachineId, meshesDir, oneLine, shellPath, spaceSegment } from "@cotal-ai/workspace";
import { desktopSpaces } from "./desktop-state.js";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { createHostedManagers, HostedManagerRefusal } from "./manager.js";
import { HostedWorkflowsActive } from "./manager-children.js";
import { daemonStatusFrame, diskFullRefusal, updateDaemonSettings } from "./disk-state.js";
import { updateSettingsRefusalSentence } from "./update-settings-refusals.js";
import { writeDirectory } from "./write-observation.js";
import { registerHostAgain, serviceDisconnectReview, ServiceDisconnectAccountChanged, ServiceDisconnectReviewRequired, serviceRequest, startInTurn, takeBackSpace } from "./service-request.js";
import { createAccountReconciler } from "./account-reconcile.js";
import { SwitchUnknown } from "./space-switch.js";
import { resumeIndependentWithdrawals } from "./manager-unit-offline.js";
import { createAccountComputer } from "./account.js";
import { serviceCloudRepair } from "./cloud-repair-service.js";
import { logoutConsentRefusal, readDaemonLogoutReview, repairLogoutAccess, runDaemonLogout } from "./logout-computer.js";
import { accountPath, agentAppVersions, agentAppRequest, type AgentAppRequest } from "./desktop-agent-apps.js";
import { APP_CHANGE_RUNNING, AppChangeRunning, withAppChange } from "./agent-app-admission.js";
import { createSignInAttempts, watchSignInDisconnect } from "./agent-app-sign-in-attempts.js";
import { isCancelled } from "./cancelled.js";
import { ElsewhereSignInFailure } from "./agent-app-sign-in-elsewhere.js";
import { runningAgentCount } from "./agent-app-maintenance.js";
import { readSignOutInventory, type AppSignOutAgents } from "./agent-app-sign-out.js";
import { watchOwnSignIns } from "./own-sign-ins.js";
import type { AppAccountAnswer } from "./remote-agent-app-account-contract.js";
import type { AppManagementAnswer } from "./remote-agent-app-contract.js";
import { manageHostedAgentApp, serveHostedAppAccount, type HostedAppChanges } from "./remote-agent-app-host.js";
import { endLeftSignIns, endOpenSignIns } from "./remote-agent-app-service.js";
import { processBirth } from "./lifetime.js";
import type { ManagerControl } from "./manager-unit.js";

type SignInAttempts = ReturnType<typeof createSignInAttempts>;

const AGENTS_WAIT_PREFIX = /^(?:waiting for \d+ seat\(s\) on |The new Cotal version is waiting for the running agents to finish\.|The background service will switch to the new version after the running agents finish\.)/;
const PREPARING_WAIT_REASONS = new Set([
  "preparing activation", "verifying the installed entry", "preparing the worker runtime",
  "worker runtime retained", "systemd started the worker process", "worker authenticated",
  "worker initialized", "Daemon worker verified retained Managers",
]);

function inferGenerationMeta(waiting: string, meta?: DaemonGenerationMeta): DaemonGenerationMeta {
  const agentsWaiting = meta?.agentsWaiting || AGENTS_WAIT_PREFIX.test(waiting) ? true : undefined;
  if (meta?.state) return { state: meta.state, ...(agentsWaiting ? { agentsWaiting } : {}) };
  if (agentsWaiting) return { agentsWaiting };
  if (waiting.startsWith("activation failed:")) return { state: "attempt-failed" };
  if (PREPARING_WAIT_REASONS.has(waiting)) return { state: "preparing" };
  return {};
}

type ManagerResult = DaemonStatus | HostedManager | ServiceConnectionResult | { argv: string[] };
export function managerResultError(op: string, error: unknown, log: (message: string) => void) {
  if (error instanceof ServiceDisconnectReviewRequired) return { code: "REVIEW_REQUIRED" as const, outcome: "refused" as const, message: error.message, review: error.review };
  if (error instanceof SwitchUnknown) return { code: "OPERATION_UNKNOWN" as const, outcome: "unknown" as const, message: error.message };
  if (error instanceof ServiceDisconnectAccountChanged) return { code: "DISCONNECT_ACCOUNT_CHANGED" as const, outcome: "refused" as const, message: error.message };
  if (isDiskFull(error)) return diskFullRefusal(op);
  const clean = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "").replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>").slice(0, 1000);
  const cause = clean(String(error instanceof Error ? error.message : error));
  log(`daemon: ${op} refused: ${cause}`);
  if (op === "status" && isMeshRegistryError(error)) {
    const file = oneLine(error.file);
    const folder = error.file === meshesDir();
    const notDirectory = (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR";
    const path = shellPath(error.file);
    return {
      code: "DEPENDENCY_UNAVAILABLE" as const,
      file: error.file,
      message: error.summary ? `${oneLine(error.summary)}.` : folder
        ? `The space registrations folder ${file} could not be read.` : `The space registration file ${file} could not be read.`,
      remedy: error.remedy ?? (folder && notDirectory
        ? `Restore the space registrations folder at ${path}, then try again.` : `Restore read access to ${path}, then try again.`),
    };
  }
  if (error instanceof HostedManagerRefusal) return { code: error.code, message: error.message.slice(0, 1500), remedy: error.remedy.slice(0, 1500) };
  // A refused update choice keeps this request's code and carries the app's plain sentence, never the raw cause.
  const settingsSentence = op === "update-settings" ? updateSettingsRefusalSentence(error) : undefined;
  if (settingsSentence !== undefined) return { code: "MANAGER_UNAVAILABLE" as const, message: settingsSentence };
  if (op !== "agent-stop" && op !== "agent-terminal") return managerUnavailable(op, cause);
  const failure = isConnectRefusal(error) ? error.failure() : error;
  if (!isCommandFailure(failure)) return managerUnavailable(op, cause);
  return { code: failure.code, message: clean(failure.message), ...(failure.remedy ? { remedy: clean(failure.remedy) } : {}),
    ...(failure.native?.code === "SPACE_ACCESS_UNCONFIRMED" ? { native: { code: failure.native.code } } : {}) };
}

function managerUnavailable(op: string, cause: string) {
  return { code: "MANAGER_UNAVAILABLE" as const, message: `the daemon could not complete ${op}: ${cause}`, remedy: "read \`cotal daemon status\`, restore the Manager connection if needed, then run the same command again" };
}

/** The first line of a change, which carries its name. A sign-in on another device sends its approval first instead. */
const STARTING = {
  "agent-app-sign-in": "Starting the sign-in", "agent-app-update": "Starting the update",
  "agent-app-remove": "Starting the removal", "agent-app-setup": "Starting the setup",
  "agent-app-sign-out": "Checking sign-out on this computer…",
} as const;

async function answerAgentApp(req: AgentAppRequest & { id: string; appVersion: string }, { opts, machineHome, managers, signIns }: WorkerRequestDependencies,
  { write, disconnect }: WorkerConnection): Promise<void> {
  const base = { v: DAEMON_PROTOCOL_VERSION, id: req.id } as const;
  // Every change has a name, so the app can stop it, and hear how it ended, while its request goes on.
  const attempt = req.op === "agent-apps" ? undefined : signIns.begin();
  const looks = req.op === "agent-app-sign-out" && "check" in req;
  const stopWatching = attempt && endsWithItsRequest(req) ? watchSignInDisconnect(disconnect, () => signIns.cancel(attempt.attempt)) : undefined;
  const elsewhere = req.op === "agent-app-sign-in" && req.elsewhere;
  try {
    if (req.appVersion !== opts.version) {
      await write({ ...base, ok: false, error: { code: "CONFLICT", message: "This app and the background service have different versions." } });
      return;
    }
    if (req.op === "agent-app-install") {
      // The bridge holds one admission from installation through any native service pickup.
      await write({ ...base, ok: false, error: { code: "UNKNOWN_OP", message: "The desktop app must run the installer through its bridge." } });
      return;
    }
    // The first progress frame names the attempt. It goes out before the change waits for its turn; for another device it waits
    // for the provider's first approval.
    let named = attempt === undefined;
    const progress = (line: string) => {
      void write({ ...base, ok: true, event: "agent-app-progress", line, ...(named ? {} : { attempt: attempt!.attempt }) });
      named = true;
    };
    if (req.op !== "agent-apps" && !elsewhere) progress(STARTING[req.op]);
    const run = async () => {
      const owner = await opts.stopAllowed?.();
      if (owner !== true && !(typeof owner === "object" && owner.state === "owned")) {
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The background service could not be confirmed. Nothing was changed.");
      }
      const approve = elsewhere && attempt ? (approval: AgentAppApproval) => {
        void write({ ...base, ok: true, event: "agent-app-progress", line: "Finish signing in on your other device.", attempt: attempt.attempt, approval });
      } : undefined;
      return agentAppRequest(req, "service", progress, {
        paths: opts.paths, signal: attempt?.signal,
        signOutAgents: agentsHere(machineHome, managers),
        runningAgents: async app => {
          const inventory = await readSignOutInventory({ home: machineHome, inventory: () => managers.agents(false) });
          return inventory.rows ? runningAgentCount(inventory.rows, app) : undefined;
        },
      }, attempt, approve);
    };
    const result = await (req.op === "agent-apps" || looks ? run() : withAppChange(opts.paths, req.name, run, attempt?.signal));
    await write({ ...base, ok: true, result });
  } catch (error) {
    if (req.op === "agent-app-sign-out" && isCommandFailure(error) && error.native?.code === "SIGN_OUT_INCOMPLETE") {
      await write({ ...base, ok: false, error: { code: error.code, message: error.message, detail: { cause: "SIGN_OUT_INCOMPLETE" } } });
      return;
    }
    if (error instanceof AppChangeRunning) {
      await write({ ...base, ok: false, error: { code: error.code, message: error.message, detail: { cause: APP_CHANGE_RUNNING } } });
      return;
    }
    if (isCancelled(error) || attempt && isCommandFailure(error) && error.native?.code === "TIMED_OUT") {
      if (isCancelled(error)) attempt?.stoppedByCancel();
      await write({ ...base, ok: false, error: { code: error.code, message: error.message, detail: { cause: error.native!.code } } });
      return;
    }
    if (elsewhere && error instanceof ElsewhereSignInFailure) {
      await write({ ...base, ok: false, error: { code: error.code, message: error.message } });
      return;
    }
    if ((req.op === "agent-app-update" || req.op === "agent-app-remove" || req.op === "agent-app-sign-out") && isCommandFailure(error)) {
      await write({ ...base, ok: false, error: { code: error.native?.code === "SEATS_ACTIVE" ? "SEATS_ACTIVE" : error.code, message: error.message,
        ...(error.remedy === undefined ? {} : { remedy: error.remedy }),
        ...(error.outcome === "unknown" ? { outcome: "unknown" as const } : {}) } });
      return;
    }
    if (isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED") {
      await write({ ...base, ok: false, error: { code: error.code, message: "The background service could not be confirmed. Nothing was changed." } });
      return;
    }
    if (req.op === "agent-app-setup" && isCommandFailure(error) && (error.code === "OPERATION_FAILED" || error.code === "TARGET_NOT_FOUND")) {
      await write({ ...base, ok: false, error: { code: error.code, message: error.message, ...(error.remedy === undefined ? {} : { remedy: error.remedy }) } });
      return;
    }
    // The maker's sign-out may have run before this, so only a look can say how it stands.
    await write({ ...base, ok: false, error: req.op === "agent-app-sign-out" ? { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "Cotal couldn't confirm the sign-out. Choose Check again." }
      : { code: "OPERATION_FAILED", message: "The agent app operation could not finish." } });
  } finally { stopWatching?.(); attempt?.settled(); }
}

async function cancelAgentAppSignIn(req: { id: string; appVersion: string; attempt: string }, opts: ServeOptions, write: (frame: DaemonResponse) => Promise<void>,
  signIns: SignInAttempts): Promise<void> {
  const base = { v: DAEMON_PROTOCOL_VERSION, id: req.id } as const;
  if (req.appVersion !== opts.version) {
    await write({ ...base, ok: false, error: { code: "CONFLICT", message: "This app and the background service have different versions." } });
    return;
  }
  await write({ ...base, ok: true, result: await signIns.cancel(req.attempt) });
}

type IdentityRequest = Extract<WorkerRequest, { op: "login-start" | "login-cancel" | "logout" | "logout-review" | "logout-repair" }>;
type ServiceRequest = Extract<WorkerRequest, { op: "connect-check" | "register" | "register-again" | "service-connect" | "service-disconnect" | "service-disconnect-review" | "service-status" }>;
type RunManagerResult = (run: () => ManagerResult | Promise<ManagerResult>) => void;

type WorkerRequestDependencies = {
  opts: ServeOptions;
  machineHome: string;
  services: ServiceConnections;
  diskFull: ReturnType<typeof createDiskFullState>;
  counters: ServerCounters;
  notifyStatusWatchers: () => void;
  login: ReturnType<typeof createLoginCoordinator>;
  managers: ReturnType<typeof createHostedManagers>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  account: ReturnType<typeof createAccountComputer>;
  status: () => DaemonStatus;
  snapshotStatus: (cachedAgents: boolean) => Promise<DaemonStatus>;
  observeRequest: (error: unknown, space?: string) => void;
  resumed: () => Promise<void>;
  signIns: SignInAttempts;
};

function identityRequests({ machineHome, services, counters, notifyStatusWatchers, login, managers, reconciler, account }: WorkerRequestDependencies) {
  let loginActive = false;
  let logoutActive = false;
  return (req: IdentityRequest, { write, replyTask, background, loginStarted, loginFinished }: WorkerConnection, refuse: (id: string, code: "LOGIN_IN_PROGRESS", message: string) => Promise<void>): void => {
    if (req.op === "login-cancel") {
      replyTask(login.cancel(req.attempt).then((result) => {
        counters.cancelsAnswered++;
        return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result });
      }));
      return;
    }
    if (req.op === "logout" || req.op === "logout-review" || req.op === "logout-repair") {
      const base = { v: DAEMON_PROTOCOL_VERSION, id: req.id } as const;
      const missing = req.op === "logout" ? logoutConsentRefusal(req) : undefined;
      if (missing) {
        counters.requestsRefused++;
        replyTask(write({ ...base, ok: false, error: missing }));
        return;
      }
      if (loginActive || logoutActive) { void refuse(req.id, "LOGIN_IN_PROGRESS", "an account operation is already in progress on this daemon; wait for its result"); return; }
      if (req.op === "logout-repair") {
        logoutActive = true;
        replyTask(reconciler.serial(async () => repairLogoutAccess(machineHome, req.idp, req.targets)).then(outcome => {
          if (!outcome.ok) counters.requestsRefused++;
          return outcome.ok ? write({ ...base, ok: true, result: outcome.result }) : write({ ...base, ok: false, error: outcome.error });
        }, () => write({ ...base, ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "Cotal couldn't check which files need access restored." } })).finally(() => { logoutActive = false; }));
        return;
      }
      if (req.op === "logout-review") {
        replyTask(readDaemonLogoutReview({ ...req, home: machineHome, managers, services, reconciler }).then(outcome => {
          if (!outcome.ok) counters.requestsRefused++;
          return outcome.ok ? write({ ...base, ok: true, result: outcome.result }) : write({ ...base, ok: false, error: outcome.error });
        }, () => {
          counters.requestsRefused++;
          return write({ ...base, ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", outcome: "refused", message: "Cotal couldn't review what signing out stops." } });
        }));
        return;
      }
      logoutActive = true;
      const onConversationCleanup = req.cleanupProgress ? () => { void write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, event: "logout-cleanup" }); } : undefined;
      replyTask(runDaemonLogout({ ...req, home: machineHome, managers, services, reconciler, account, notifyStatusWatchers, onConversationCleanup }).then(async (outcome) => {
        if (outcome.ok) { await write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result: outcome.result }); return; }
        counters.requestsRefused++;
        await write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: outcome.error });
      }, async () => {
        counters.requestsRefused++;
        await write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "the sign-out outcome could not be confirmed; no success is assumed" } });
      }).finally(() => { logoutActive = false; }));
      return;
    }
    if (req.op !== "login-start") {
      const { id } = req as WorkerRequest;
      counters.requestsRefused++;
      void write({ v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code: "UNKNOWN_OP", message: "unknown request operation" } });
      return;
    }
    if (logoutActive) { void refuse(req.id, "LOGIN_IN_PROGRESS", "a sign-out is already in progress on this daemon; wait for its result"); return; }
    const started = login.start({
      idp: req.idp,
      discoveryPins: req.discoveryPins,
      ...(req.clientId !== undefined ? { clientId: req.clientId } : {}),
      onPrompt: (attempt, prompt) => void write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, event: "login-prompt", attempt, prompt }),
      onResult: async (attempt, result) => {
        loginFinished(attempt);
        if (result.outcome === "signed-in") account.signedIn();
        await write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, event: "login-result", attempt, result });
      },
    });
    if (!started) {
      counters.loginsRefused++;
      void refuse(req.id, "LOGIN_IN_PROGRESS", "a sign-in is already in progress on this daemon; cancel it or wait for its result");
      return;
    }
    loginActive = true;
    void started.settled.finally(() => { loginActive = false; }).catch(() => {});
    background?.(started.settled);
    counters.loginsStarted++;
    loginStarted(started.attempt);
    managers.prepare(); // The person takes a while to approve, and the first space waits for less after it.
  };
}

function serviceRequests({ machineHome, services, diskFull, counters, notifyStatusWatchers, managers, reconciler, account, status, observeRequest }: WorkerRequestDependencies) {
  const observeDiskFull = diskFull.observe;
  const serviceDeps = { home: machineHome, services, managers, account, reconciler, observeDiskFull };
  const staysRemoved = (space: string) => reconciler.view().some(row => row.space === space && (row.observed === "removed on this computer" || (!row.desired && account.status().mode === "account")));
  return (req: ServiceRequest, connection: WorkerConnection, managerResult: RunManagerResult): void => {
    const { write, replyTask } = connection;
    if (req.op === "connect-check") {
      const check: Promise<ConnectCheckResult | HostingCheckResult> = req.hosting ? hostingCheck(req.space, machineHome) : connectCheck(req.space, machineHome, undefined, undefined, observeDiskFull);
      replyTask(check.catch((error: unknown): ConnectCheckResult => {
          observeRequest(error, req.space);
          return { outcome: "refused", space: req.space, message: isDiskFull(error) ? diskFullRefusal(req.op).message : "the daemon could not complete the check" };
        })
        .then((result) => {
          counters.connectChecksAnswered++;
          return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result });
        }));
      return;
    }
    // One kind of repair for each space: its service's own registration first, then its agent host's.
    const refused = req.op === "register" && req.repair && !status().serviceIdentityRepair?.some(({ space }) => space === req.space) ? managers.status(req.space).refusedInstance : undefined;
    if (refused !== undefined) {
      managerResult(async () => staysRemoved(req.space) ? managers.status(req.space) : registerHostAgain(req, refused, () => !connection.disconnect?.closed(), serviceDeps));
      return;
    }
    if (req.op === "register" || req.op === "register-again") {
      const register = () => withIdpSessionDir(machineHome, () => {
        if (req.op === "register-again") return reconciler.askAgain(req.space);
        if (req.repair && staysRemoved(req.space))
          return Promise.resolve<RegisterResult>({ outcome: "refused", space: req.space, message: "This space stays disconnected from this computer." });
        return services.register(req.space, req.repair);
      });
      replyTask((req.op === "register" && req.repair ? reconciler.serial(register) : register()).catch((error: unknown): RegisterResult => {
          observeRequest(error, req.space);
          return { outcome: "refused", space: req.space, message: isDiskFull(error) ? diskFullRefusal(req.op).message : "the daemon could not complete the registration request; nothing is connected" };
        })
        .then((result) => {
          counters.registersAnswered++;
          notifyStatusWatchers();
          return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result });
        }));
      return;
    }
    if (req.op === "service-disconnect-review") {
      replyTask(serviceDisconnectReview(req.space, managers, reconciler).then(result => write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result })));
      return;
    }
    if (req.op === "service-connect" || req.op === "service-disconnect" || req.op === "service-status") {
      managerResult(async () => { const result = await serviceRequest(req, serviceDeps); counters.serviceAnswered++; return result; });
      return;
    }
  };
}

async function readAppVersions(req: Extract<WorkerRequest, { op: "agent-app-versions" }>, { managers, opts }: WorkerRequestDependencies, connection: WorkerConnection) {
  const base = { v: DAEMON_PROTOCOL_VERSION, id: req.id } as const;
  const checkTarget = () => {
    const current = managers.status(req.space);
    if (connection.disconnect?.closed() || current.state !== "answering" || current.instanceId !== req.instanceId || current.pid !== req.pid || !managers.hasLiveChild(req.space))
      throw new Error("Manager is no longer current");
  };
  let result;
  try {
    checkTarget();
    const owner = await opts.stopAllowed?.();
    if (owner !== true && !(typeof owner === "object" && owner.state === "owned")) throw new Error("Service ownership is unconfirmed");
    checkTarget();
    result = await agentAppVersions(checkTarget);
    checkTarget();
  } catch {
    return connection.write({ ...base, ok: false, error: { code: "OPERATION_FAILED", message: "Application inventory unavailable." } });
  }
  return connection.write({ ...base, ok: true, result });
}

/** This computer in the record of app changes. One whose system has no id of its own goes without. */
function thisComputer(): string {
  try { return managerMachineId(); } catch { return ""; }
}

const agentsHere = (home: string, managers: WorkerRequestDependencies["managers"]): AppSignOutAgents =>
  ({ home, inventory: () => managers.agents(false), stop: (space, lifecycleUid) => managers.stopAgent(space, lifecycleUid) });

async function answerHostedAppRequest(req: Extract<WorkerRequest, { op: "agent-app-manage" | "agent-app-account" }>, { managers, opts, machineHome }: WorkerRequestDependencies,
  { peerLifetime, background, write }: WorkerConnection): Promise<void> {
  const { caller } = req, base = { v: DAEMON_PROTOCOL_VERSION, id: req.id } as const;
  const binding = { ...caller, computer: thisComputer() };
  const log = opts.log ?? (() => {});
  // The Manager checked its caller, and that the caller is the person it runs for. The service checks the Manager: the process that asks is
  // the one that serves this space here now.
  const serving = () => {
    if (!peerLifetime || processBirth(peerLifetime.pid) !== peerLifetime.birth) return false;
    const current = managers.status(binding.space);
    return current.state === "answering" && current.instanceId === binding.instance && current.pid === peerLifetime.pid && managers.hasLiveChild(binding.space);
  };
  const host: HostedAppChanges = {
    paths: opts.paths, agents: agentsHere(machineHome, managers), managers: managers.appSignOutManagers,
    async current() {
      if (!serving()) return false;
      const owner = await opts.stopAllowed?.();
      return (owner === true || typeof owner === "object" && owner.state === "owned") && serving();
    },
    background: task => { background?.(task); },
    async withStartsHeld(run) {
      const holder = JSON.stringify(["peer", process.getuid?.() ?? 0, process.pid, processBirth(process.pid), `agent-app-${req.request.operationId}`]);
      try { await managers.holdServiceAdmission(holder); } catch { return undefined; }
      try { return await run(); }
      finally { await managers.abortGenerationRestart(holder).catch((error: unknown) => log(`daemon: a Manager has not confirmed that it may start agents again after an agent app was changed: ${String(error)}`)); }
    },
  };
  const answer: Promise<AppManagementAnswer | AppAccountAnswer> = req.op === "agent-app-manage" ? manageHostedAgentApp(host, binding, req.request) : serveHostedAppAccount(host, binding, req.request);
  await answer.then(result => write({ ...base, ok: true, result }), (error: unknown) => {
    log(`daemon: an agent app request from Cotal Cloud got no answer: ${String(error)}`);
    return write({ ...base, ok: false, error: { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "The agent app request could not be answered." } });
  });
}

function workerRequests(deps: WorkerRequestDependencies) {
  const { opts, machineHome, diskFull, counters, notifyStatusWatchers, managers, reconciler, account, status, snapshotStatus, observeRequest, resumed, signIns } = deps;
  const log = opts.log ?? (() => {});
  const records = join(machineHome, "daemon");
  const handleIdentity = identityRequests(deps);
  const handleService = serviceRequests(deps);
  return (req: WorkerRequest, connection: WorkerConnection): void => {
    const { write, replyTask, restartOwner } = connection;
    const refuse = (id: string, code: "LOGIN_IN_PROGRESS", message: string) => {
      counters.requestsRefused++;
      return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code, message } });
    };
    if (req.op === "agent-app-versions") { replyTask(readAppVersions(req, deps, connection)); return; }
    if (req.op === "agent-app-manage" || req.op === "agent-app-account") { replyTask(answerHostedAppRequest(req, deps, connection)); return; }
    if (req.op === "agent-app-sign-in-cancel") { replyTask(cancelAgentAppSignIn(req, opts, write, signIns)); return; }
    if ("appVersion" in req) { replyTask(answerAgentApp(req, deps, connection)); return; }
    const managerResult = (run: () => ManagerResult | undefined | Promise<ManagerResult | undefined>) => {
      replyTask(Promise.resolve().then(run).then((result) => {
        if (result === undefined) return;
        if (req.op !== "status") notifyStatusWatchers();
        return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result });
      }, (error: unknown) => {
        if (req.op !== "name" && req.op !== "update-settings") observeRequest(error, "space" in req ? req.space : undefined);
        counters.requestsRefused++;
        return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: managerResultError(req.op, error, log) });
      }));
    };
    if (req.op === "manager-start" || req.op === "manager-status" || req.op === "manager-repair-cleanup") {
      const admitted = async (start: () => HostedManager | Promise<HostedManager>) => {
        // The owner decides remote admission. An in-process request has no permit
        // exchange, so check its socket as it reaches the same queue boundary.
        if (connection.admitManagerStart ? await connection.admitManagerStart() : !connection.disconnect?.closed()) return start();
        counters.requestsRefused++;
        return undefined;
      };
      managerResult(() => req.op === "manager-start" ? startInTurn(req, admitted, { home: machineHome, managers, reconciler }) : req.op === "manager-repair-cleanup" ? reconciler.repairRemoval(req.space, req.withdrawnOnly === true)
        : req.afterRemoval ? reconciler.serial(async () => managers.status(req.space)) : managers.refresh(req.space));
      return;
    }
    if (req.op === "managers-stop" || req.op === "connectors-repair") {
      managerResult(async () => { if (req.op === "connectors-repair") await (req.spaces ? managers.repairConnectorsFor(req.spaces) : managers.repairConnectors()); else await reconciler.serial(async () => { await Promise.all(managers.all().map((manager) => managers.disconnect(manager.space))); }); return status(); });
      return;
    }
    if (req.op === "managers-prepare-restart" || req.op === "managers-abort-restart") {
      managerResult(async () => {
        if (req.op === "managers-prepare-restart" && req.checkHostedHandoff) {
          await resumed();
          if (!await managers.prepareHandoff()) throw new Error("This service cannot retain all of its hosted Managers");
          try { return status(); } finally { managers.abortHandoff(); }
        }
        if (req.op === "managers-prepare-restart" && req.checkWorkflowsOnly) {
          await managers.generationSeats().catch(error => {
            if (error instanceof HostedWorkflowsActive) throw new HostedManagerRefusal("GENERATION_PENDING", error.message, error.message);
            throw error;
          });
          return status();
        }
        const owner = restartOwner();
        if (req.op === "managers-prepare-restart") {
          if (req.holdWorkflowsOnly) await resumed();
          await managers.prepareGenerationRestart(owner, req.holdWorkflowsOnly);
        }
        else await managers.abortGenerationRestart(owner);
        return status();
      });
      return;
    }
    if (req.op === "status") {
      counters.statusAnswered++;
      managerResult(() => { diskFull.recheck(); return snapshotStatus(false); });
      return;
    }
    if (req.op === "update-settings" || req.op === "update-check") {
      managerResult(async () => {
        if (req.op === "update-check") {
          if (!opts.updateCheck) throw new Error("Update checks are unavailable in this daemon.");
          await opts.updateCheck();
        } else updateDaemonSettings(diskFull, req);
        return status();
      });
      return;
    }
    if (req.op === "name") {
      const { name } = req;
      managerResult(async () => { if (name !== undefined) diskFull.guard(records, () => account.rename(name)); return status(); });
      return;
    }
    if (req.op === "spaces") {
      replyTask(desktopSpaces(machineHome, req.refresh === true).then((result) => {
        counters.spacesAnswered++;
        return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: true, result });
      }, (error: unknown) => {
        counters.requestsRefused++;
        if (isCommandFailure(error) && error.code === "DEPENDENCY_UNAVAILABLE")
          return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: error.code, message: error.message, remedy: error.remedy } });
        return write({ v: DAEMON_PROTOCOL_VERSION, id: req.id, ok: false, error: { code: "SPACES_UNAVAILABLE", message: "the daemon could not read its spaces" } });
      }));
      return;
    }
    if (req.op === "space-recover") {
      managerResult(async () => { await account.recover(req.space, req.candidate, req.holder); return status(); });
      return;
    }
    if (req.op === "space-intent" || req.op === "agent-stop" || req.op === "agent-terminal") {
      managerResult(() => req.op === "agent-terminal" ? managers.terminalAgent(req.space, req.lifecycleUid)
        : (req.op === "agent-stop" ? managers.stopAgent(req.space, req.lifecycleUid)
          : req.undoes !== undefined ? takeBackSpace(req.space, req.undoes, { home: machineHome, managers, reconciler })
            : account.intent(req.space, req.enabled, req.enabled ? req.id : undefined)).then(() => status()));
      return;
    }
    if (req.op === "connect-check" || req.op === "register" || req.op === "register-again" || req.op === "service-connect" || req.op === "service-disconnect" || req.op === "service-disconnect-review" || req.op === "service-status") {
      handleService(req, connection, managerResult);
      return;
    }
    handleIdentity(req, connection, refuse);
  };
}

export async function createDaemonWorker(ownerProtocols: readonly number[], { opts, machineHome, services, diskFull, counters, notifyStatusWatchers, control, deferWithdrawals, createManagers = createHostedManagers }: {
  opts: ServeOptions;
  machineHome: string;
  services: ServiceConnections;
  diskFull: ReturnType<typeof createDiskFullState>;
  counters: ServerCounters;
  notifyStatusWatchers: () => void;
  control?: ManagerControl;
  deferWithdrawals?: boolean;
  createManagers?: typeof createHostedManagers;
}) {
  negotiateDaemonWorkerProtocol(ownerProtocols, DAEMON_WORKER_PROTOCOLS);
  const log = opts.log ?? (() => {});
  const { paths } = opts;
  const records = join(machineHome, "daemon");
  const withdrawals = () => opts.independentManagerUnits ? resumeIndependentWithdrawals(paths, machineHome, log) : Promise.resolve([]);
  const remoteWithdrawals = deferWithdrawals ? undefined : await withdrawals();
  const observeDiskFull = diskFull.observe;
  const observeRequest = (error: unknown, space?: string) => {
    if (isDiskFull(error)) observeDiskFull(error, writeDirectory(error, space === undefined ? records : join(records, spaceSegment(space))));
  };
  const login = opts.login ?? createLoginCoordinator({ sessionDir: machineHome });
  const signIns = createSignInAttempts();
  const managers = createManagers(machineHome, opts.version, opts.sessionDir, () => notifyStatusWatchers(), { failed: observeDiskFull, wrote: diskFull.wrote }, opts.independentManagerUnits ? paths : undefined, control);
  const reconciler = createAccountReconciler(machineHome, services, managers, observeDiskFull, notifyStatusWatchers, log);
  const account = createAccountComputer(machineHome, opts.version, reconciler, () => notifyStatusWatchers(), serviceCloudRepair({ paths: opts.paths, daemonHome: opts.sessionDir, version: opts.version }, log, () => account), observeDiskFull, log);
  const startedAt = new Date();
  let generation: DaemonStatus["generation"];
  const status = (): DaemonStatus => ({ ...daemonStatusFrame({
    diskFull: diskFull.full(), update: opts.updateStatus, version: opts.version, startedAt, generation,
    vitals: account.vitals(), vitalsError: account.vitalsError(), computer: account.name(), computerNameWarning: account.nameWarning(),
    managers: managers.all(), account: account.status(),
  }), logoutCleanupProgress: true, ...serviceReconnectStatus(services), serviceIdentityRepair: serviceIdentityRepairSpaces(machineHome).filter(row => hasCheckableServiceRegistration(row.space, machineHome)).map(row => ({ ...row,
    ...(services.status(row.space).registrationRepairUnconfirmed ? { unconfirmed: true as const } : {}),
  })), ...(opts.runtimeNotice ? { runtimeNotice: opts.runtimeNotice } : opts.independentManagerUnits ? { hostedHandoff: true as const } : {}), ...(opts.serviceNodeNotice ? { serviceNodeNotice: opts.serviceNodeNotice() } : {}) });
  const snapshotStatus = async (cachedAgents: boolean): Promise<DaemonStatus> => {
    const [agents] = await Promise.all([managers.agents(cachedAgents), cachedAgents ? undefined : managers.refreshConnectors()]);
    const result = { ...status(), agents };
    if (!result.update) return result;
    // A hosted Manager that is starting or stopping cannot give restart evidence. Status still
    // answers, and an updater that needs the evidence refuses without it.
    let restartEvidence: Awaited<ReturnType<typeof managers.preparedGenerationEvidence>> | undefined;
    try { restartEvidence = await managers.preparedGenerationEvidence(); } catch { restartEvidence = undefined; }
    return { ...result, update: { ...result.update, ...(restartEvidence ? { restartEvidence } : {}) } };
  };


  let attached: Promise<void>;
  let resumed: Promise<void>;
  let ownSignIns: ReturnType<typeof watchOwnSignIns> | undefined;
  function start(isClosed: () => boolean, resumeServices: (progress?: (completed: number, total: number) => void) => Promise<void>): void {
    attached ??= managers.attachUnits();
    ownSignIns ??= watchOwnSignIns(machineHome, accountPath, log);
    // Also where nobody asks for it from Cotal Cloud again.
    endLeftSignIns(opts.paths.state).catch((error: unknown) => log(`daemon: an agent app's sign-in from before this start could not be looked for: ${String(error)}`));
    resumed = attached.then(() => account.start()).then(() => reconciler.serial(async () => {
      if (isClosed()) return;
      await Promise.all([
        (remoteWithdrawals ? Promise.resolve(remoteWithdrawals) : withdrawals()).then(groups => managers.resume(groups, reconciler.attemptedRemoval))
          .catch(() => { log("daemon: hosted Manager records could not be resumed; inspect daemon status and the hosting records"); }),
        resumeServices(),
      ]);
      if (process.platform === "win32" && opts.independentManagerUnits && managers.all().every(manager => !manager.hostingIntent || manager.state === "answering"))
        (await import("./update-windows-result.js")).confirmWindowsActivation(opts.version);
    }));
  }

  async function close(retainManagers: () => boolean, _committedHandover?: boolean, requested?: boolean): Promise<void> {
    ownSignIns?.close();
    await Promise.all([attached, endOpenSignIns()]);
    const managersClosed = managers.close(retainManagers, requested);
    // The owner cancels service work before awaiting the account, then login's stock fence settles.
    await account.close();
    await login.close();
    await managersClosed;
  }

  const admission = retainAdmission();
  const dispatch = workerRequests({ opts, machineHome, services, diskFull, counters, notifyStatusWatchers, login, managers,
    reconciler, account, status, snapshotStatus, observeRequest, resumed: () => resumed, signIns });
  return {
    start, close, settled: () => resumed, status, snapshotStatus,
    async holdRetainStopChanges() {
      admission.hold();
      if (managers.connectorWriteBusy()) { admission.release(); throw new RetainStopBusy("repairing connectors"); }
      if (account.retainStopBusy()) { admission.release(); throw new RetainStopBusy("syncing account spaces"); }
      try { await account.pause(); }
      catch (error) { admission.release(); account.resume(); throw error; }
      return async () => { account.resume(); admission.release(); };
    },
    async preflight() {
      attached ??= managers.attachUnits();
      await attached;
      if (!await managers.prepareHandoff()) throw new Error("Could not adopt the hosted Managers");
      return snapshotStatus(true);
    },
    async quiesce() {
      await resumed;
      await account.pause();
      if (!await managers.prepareHandoff()) throw new Error("Could not fence the hosted Managers");
    },
    resume() { managers.abortHandoff(); account.resume(); },
    releaseHandoff: managers.abortHandoff,
    handle: (request: WorkerRequest, connection: WorkerConnection) => admission.track(request, connection, dispatch),
    cancelLogin: login.cancel,
    cancelAgentAppSignIn: signIns.cancel,
    holdServiceAdmission: async (owner: string, isClosed: () => boolean) => {
      await resumed;
      if (isClosed()) throw new Error("the service request connection closed");
      await managers.holdServiceAdmission(owner);
    },
    generationSeats: managers.generationSeats,
    prepareHostedHandoff: async () => { await resumed; return managers.prepareHandoff(); },
    verifyHeldHandoff: () => managers.verifyHandoff(),
    holdHandoffSeats: () => managers.holdHandoffSeats(),
    releaseHandoffSeats: () => managers.releaseHandoffSeats(),
    abortHostedHandoff: managers.abortHandoff,
    generationPending(installed: string | undefined, waiting = "preparing activation", meta?: DaemonGenerationMeta) {
      if (!installed) { generation = undefined; notifyStatusWatchers(); return; }
      const resolved = inferGenerationMeta(waiting, meta);
      generation = {
        installed,
        running: opts.version,
        waiting,
        ...(resolved.state ? { state: resolved.state } : {}),
        ...(resolved.agentsWaiting ? { agentsWaiting: true } : {}),
      };
      notifyStatusWatchers();
    },
    async prepareGenerationRestart(owner: string) {
      await resumed;
      await managers.prepareGenerationRestart(owner);
      notifyStatusWatchers();
    },
    abortGenerationRestart: managers.abortGenerationRestart,
  };
}
