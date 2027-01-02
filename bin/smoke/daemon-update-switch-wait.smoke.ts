/**
 * AN UPDATE RUN WHILE THE BACKGROUND SERVICE IS CHANGING VERSIONS WAITS INSTEAD OF STOPPING.
 *
 * The running service polls the installed version and activates a newly installed one by itself.
 * While it does, its owner answers every change request with `DEPENDENCY_UNAVAILABLE` and says the
 * request was not started. A `cotal update` run right after a package manager replaced the files
 * lands in that window, and stopping on that refusal leaves the extensions on the old version.
 *
 * The suite serves a real `serveDaemon` on a real socket whose request router is the real
 * `routeRequests`, and drives the real update client (`whileWorkerSwitches` over
 * `pendingHostedWorkflow`, `managerViaDaemon`, and the real `prepareRestoreFence` entry point)
 * against it. What is real: the socket, the peer checks, the router, the change classification in
 * `workerRequestMutates`, the refusal frame, and every client helper on the update path. What is a
 * stand-in: why the router is fenced. A real owner sets its fence from inside `replace()`; here a
 * flag stands in for that, so the suite can hold the window open and close it on demand.
 * `pnpm smoke:daemon-worker-swap-failure` covers the real swap.
 *
 * Run: pnpm smoke:daemon-update-switch-wait
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { isCommandFailure } from "@cotal-ai/workspace";
import { RestoreAdmissionPending } from "@cotal-ai/cli/update";
import { managerViaDaemon, pendingHostedWorkflow } from "../daemon/client.js";
import { DAEMON_PROTOCOL_VERSION, daemonPaths, EndpointRefusal } from "../daemon/endpoint.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
import { checkHostedHandoff, prepareRestoreFence } from "../daemon/update-restore-fence.js";
import { receiveRequestFrame, routeRequests } from "../daemon/worker-owner.js";
import type { DaemonResponse, DaemonStatus } from "../daemon/protocol.js";
import type { OwnerToWorker } from "../daemon/worker-protocol.js";

if (process.platform === "win32") skipSuite("the update switch wait: a Unix daemon socket is required");

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "usw-"));
const RUNNING = "0.208.0";
const INSTALLED = "0.214.0";
/** The restore fence owns a thirty-second deadline, so its own wait stays well inside this. */
const RESTORE_DEADLINE_MS = 30_000;

type Peer = NonNullable<ReturnType<Parameters<typeof routeRequests>[0]["active"]>>;
type RefusalCode = Extract<DaemonResponse, { ok: false }>["error"]["code"];
type WorkerReply = { readonly ok: true } | { readonly ok: false; readonly code: RefusalCode; readonly message: string };

/** One daemon whose router is fenced on demand and whose worker answers with a scripted reply. */
async function fixture(name: string) {
  const dir = join(root, name);
  const home = join(dir, "h"), runtime = join(dir, "r");
  mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const paths = daemonPaths({ XDG_RUNTIME_DIR: runtime }, home);
  let fence = true;
  let answer: WorkerReply = { ok: true };
  const seen: string[] = [];
  const startedAt = new Date().toISOString();
  const base: DaemonStatus = { state: "ready", protocol: DAEMON_PROTOCOL_VERSION, pid: process.pid, version: RUNNING, startedAt, uptimeMs: 0 };
  // A real owner publishes this generation while it switches, and clears it when it has finished.
  const status = (): DaemonStatus => (fence
    ? { ...base, generation: { installed: INSTALLED, running: RUNNING, waiting: "switching daemon worker", state: "switching" } }
    : base);

  const running = await serveDaemon({
    paths, sessionDir: home, version: RUNNING, independentManagerUnits: true,
    worker: async (_opts, _machineHome, services): Promise<DaemonRequestWorker> => {
      const peer = {
        version: 2,
        pending: new Map(),
        channel: {
          send(frame: object) {
            const message = frame as OwnerToWorker;
            if (message.kind !== "request") return true;
            seen.push(message.request.op);
            const reply: DaemonResponse = answer.ok
              ? { v: DAEMON_PROTOCOL_VERSION, id: message.request.id, ok: true, result: status() }
              : { v: DAEMON_PROTOCOL_VERSION, id: message.request.id, ok: false, error: { code: answer.code, message: answer.message } };
            setImmediate(() => {
              receiveRequestFrame(peer, { kind: "reply", version: message.version, id: message.id, frame: reply }, snapshot => snapshot);
              receiveRequestFrame(peer, { kind: "request-settled", version: message.version, id: message.id }, snapshot => snapshot);
            });
            return true;
          },
          close() {},
        },
      } as unknown as Peer;
      return {
        status,
        snapshotStatus: async () => status(),
        handle: routeRequests({ active: () => peer, fenced: () => fence, ready: () => true, retiring: new Set(), services, status }),
        cancelLogin: async attempt => ({ outcome: "not-found" as const, attempt }),
        holdServiceAdmission: async () => {},
        generationSeats: async () => [],
        prepareHostedHandoff: async () => true,
        abortHostedHandoff: () => {},
        generationPending: () => {},
        prepareGenerationRestart: async () => {},
        abortGenerationRestart: async () => {},
        start: () => {},
        close: async () => {},
        settled: async () => {},
      };
    },
  });
  return {
    paths,
    requests: () => [...seen],
    lift: () => { fence = false; },
    liftAfter: (ms: number) => { void delay(ms).then(() => { fence = false; }); },
    replies: (reply: WorkerReply) => { answer = reply; },
    close: async () => { await running.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Run `work` with the update's own output captured, so a printed line can be graded. */
async function capture<T>(work: () => Promise<T>): Promise<{ lines: string[]; value?: T; error?: unknown; ms: number }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  const started = performance.now();
  try { return { lines, value: await work(), ms: performance.now() - started }; }
  catch (error) { return { lines, error, ms: performance.now() - started }; }
  finally { console.log = original; }
}

const code = (error: unknown): string => (isCommandFailure(error) ? error.native?.code ?? error.code : error instanceof Error ? error.name : "none");
const waitLines = (lines: readonly string[]): string[] => lines.filter(line => line.startsWith("machine daemon: waiting for the background service"));
const absent = (name: string): void => check(name, false, { reason: "the shared switch wait does not exist" });

try {
  const shared = await import("../daemon/update-switch-wait.js").catch(() => undefined);

  // R1: the refusal arrives, the switch ends, and the same request is started and answered.
  {
    const run = await fixture("lifts");
    try {
      if (!shared) { absent("a request refused during the switch is retried and answered once the switch ends"); absent("the update prints the waiting line once"); }
      else {
        run.liftAfter(600);
        const observed = await capture(() => shared.whileWorkerSwitches(run.paths, () => pendingHostedWorkflow(run.paths)));
        check("a request refused during the switch is retried and answered once the switch ends",
          observed.error === undefined && observed.value === undefined && run.requests().length === 1 && observed.ms >= 600,
          { code: code(observed.error), requests: run.requests(), ms: Math.round(observed.ms) });
        check("the update prints the waiting line once", waitLines(observed.lines).length === 1, { lines: observed.lines });
      }
    } finally { await run.close(); }
  }

  // R2: the switch never ends, so the wait fails on its bound and says what the service reports.
  {
    const run = await fixture("bound");
    try {
      if (!shared) {
        absent("a switch that never ends fails on the wait's bound, near the bound");
        absent("the bounded failure names the switch, the bound and the service's pending generation");
        absent("the bounded failure offers `cotal daemon status` as the next step");
      } else {
        const bound = 1500;
        const observed = await capture(() => shared.whileWorkerSwitches(run.paths, () => pendingHostedWorkflow(run.paths), bound));
        const message = observed.error instanceof Error ? observed.error.message : "";
        check("a switch that never ends fails on the wait's bound, near the bound",
          isCommandFailure(observed.error) && observed.ms >= bound && observed.ms < bound + 8000 && run.requests().length === 0,
          { code: code(observed.error), ms: Math.round(observed.ms), requests: run.requests() });
        check("the bounded failure names the switch, the bound and the service's pending generation",
          message.includes("still switching versions or its worker is unavailable after 2s")
          && message.includes(INSTALLED) && message.includes("switching daemon worker"),
          { message });
        check("the bounded failure offers `cotal daemon status` as the next step",
          isCommandFailure(observed.error) && (observed.error.remedy ?? "").includes("cotal daemon status"),
          { remedy: isCommandFailure(observed.error) ? observed.error.remedy : undefined });
      }
    } finally { await run.close(); }
  }

  // R3: every other refusal stands, unretried and unannounced.
  const others: readonly { code: RefusalCode; message: string }[] = [
    { code: "SEATS_ACTIVE", message: "hosted Manager for alpha holds 1 active seat(s): agent-1" },
    { code: "GENERATION_PENDING", message: "a newer Cotal is already being activated" },
  ];
  for (const refusal of others) {
    const run = await fixture(`passes-${refusal.code}`);
    try {
      run.lift();
      run.replies({ ok: false, ...refusal });
      const send = () => managerViaDaemon({ paths: run.paths, timeoutMs: 12_000 }, { op: "managers-prepare-restart" });
      const observed = await capture(() => (shared ? shared.whileWorkerSwitches(run.paths, send) : send()));
      check(`${refusal.code} is passed through unchanged and is not retried`,
        code(observed.error) === refusal.code && run.requests().length === 1 && waitLines(observed.lines).length === 0 && observed.ms < 10_000,
        { code: code(observed.error), requests: run.requests().length, lines: observed.lines, ms: Math.round(observed.ms) });
    } finally { await run.close(); }
  }

  // R4: the rollback fence is a real update entry point, so it waits out a switch that ends.
  {
    const run = await fixture("restore-lifts");
    try {
      run.liftAfter(600);
      const observed = await capture(() => prepareRestoreFence(run.paths));
      check("the restore fence waits out a switch that ends and reserves the fence",
        observed.error === undefined && observed.value === true && run.requests().length === 1 && observed.ms < RESTORE_DEADLINE_MS,
        { error: code(observed.error), value: observed.value, requests: run.requests(), ms: Math.round(observed.ms) });
    } finally { await run.close(); }
  }

  // R5: that caller owns its own deadline, and a permanent switch must not extend it.
  {
    const run = await fixture("restore-held");
    try {
      const observed = await capture(() => prepareRestoreFence(run.paths));
      check("the restore fence keeps its own refusal within its own deadline",
        observed.error instanceof RestoreAdmissionPending && observed.ms >= RESTORE_DEADLINE_MS - 5000 && observed.ms < RESTORE_DEADLINE_MS * 2,
        { error: code(observed.error), ms: Math.round(observed.ms) });
    } finally { await run.close(); }
  }

  // R6: an update that is taken back does not need the service of the release that did not start.
  {
    const dir = join(root, "no-service");
    mkdirSync(join(dir, "h", "daemon"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "r"), { recursive: true, mode: 0o700 });
    const paths = daemonPaths({ XDG_RUNTIME_DIR: join(dir, "r") }, join(dir, "h"));
    const back = await capture(() => checkHostedHandoff(paths, true));
    check("with no service running, taking an update back goes on", back.error === undefined, { error: String(back.error) });
    const forward = await capture(() => checkHostedHandoff(paths, false));
    check("with no service running, an update that goes forward stops", forward.error instanceof EndpointRefusal && forward.error.code === "NOT_RUNNING", { error: String(forward.error) });
  }

  // R7: a service that answers and can't keep its Managers still stops both.
  {
    const run = await fixture("cannot-keep");
    try {
      run.lift();
      run.replies({ ok: false, code: "MANAGER_UNAVAILABLE", message: "This service cannot retain all of its hosted Managers" });
      const observed = await capture(() => checkHostedHandoff(run.paths, true));
      check("a service that can't keep its Managers stops the way back", code(observed.error) === "MANAGER_UNAVAILABLE" && run.requests().length === 1, { error: String(observed.error), requests: run.requests() });
    } finally { await run.close(); }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  finish();
}
