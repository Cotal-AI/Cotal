/**
 * `daemon-retain-stop`: a stop that leaves the hosted Managers running for the next service to adopt.
 *
 * The first request checks the hosted handoff and holds it on its own connection. The commit, on that same
 * connection only, re-verifies the held handoff and closes the service with the Managers retained. One
 * connection holds at a time. Every refusal leaves the service running, and nothing falls back to a plain
 * close: a requester that cannot keep the Managers is told so and decides itself.
 *
 * On macOS the requester ends the service, by unloading its LaunchAgent. The commit there re-verifies the handoff
 * and then keeps it for as long as the connection is open.
 */
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import type { DaemonResponse, DaemonStatus } from "./protocol.js";
import { RetainStopBusy } from "./retain-admission.js";

/**
 * How long a held handoff waits for its commit. The setup helper's steps between the hold and the commit
 * (the process census, the state write and disabling the task) are each bounded by its 30 s task timeout,
 * so 90 s at worst, plus margin. A closed connection releases the hold at once, so this bounds only a
 * requester that is stuck but still connected. It never bounds a committed hold on macOS: a requester that was
 * delayed there could otherwise unload a service that takes changes again.
 */
export const RETAIN_HOLD_MS = 120_000;

/** How long the commit's re-check of the held handoff may run before the commit is refused. Setup waits 25 s for the
 *  commit's reply, so the refusal reaches it while it still waits; the re-check only reads, so abandoning it is safe. */
export const RETAIN_COMMIT_BOUND_MS = 20_000;

/** How long the probe may run before its requester is answered: the launch provenance read and the check of the
 *  Managers together. Setup waits 70 s for the probe's reply. The check itself is never abandoned: it holds the handoff
 *  fence until it settles, and only then is the fence given back. */
export const RETAIN_PROBE_BOUND_MS = 60_000;

/** How long an ordinary stop's probe may look at the launch provenance before its requester is answered. One look takes up
 *  to 65 s, and a second requester waits for the first one's look before its own. Every requester waits 70 s. */
export const STOP_PROBE_BOUND_MS = 67_000;

type Observation = boolean | { state: "owned" | "not-owned" | "unknown" } | undefined;
type Code = "DEPENDENCY_UNAVAILABLE" | "HANDOFF_UNAVAILABLE" | "HANDOFF_NOT_HELD" | "HANDOFF_CHANGED" | "HANDOFF_BUSY";
type Refusal = [code: Code, message: string];

interface Deps {
  /** The real handoff check; it releases its own fence when it answers false or throws. */
  prepare(): Promise<boolean>;
  /** Re-verifies an already held handoff, or is absent when this worker cannot. */
  verify: (() => Promise<boolean>) | undefined;
  /** Holds every hosted Manager's new seats for the update, after the check; gives back what it placed if it throws.
   *  Absent, with `releaseSeats`, when this worker cannot, and the probe is refused. */
  holdSeats: (() => Promise<void>) | undefined;
  /** Gives back the seat holds; a hold a Manager does not confirm ending is asked again by the service. */
  releaseSeats: (() => Promise<void>) | undefined;
  /** Repair's move must exclude daemon work as well as Manager seat starts. */
  holdChanges?(): Promise<() => Promise<void>>;
  abort(): void;
  committing?(): void;
  /** Closes the service with the hosted Managers retained. */
  close(): Promise<void>;
  status(): DaemonStatus;
  refused(): void;
  log(line: string): void;
  /** Injected bounds; each defaults to its constant above. */
  holdMs?: number;
  commitBoundMs?: number;
  probeBoundMs?: number;
  /** The platform the service runs on; defaults to this process's. */
  platform?: string;
}

export const TIMED_OUT = Symbol("timed out");

/** The value, or TIMED_OUT once `ms` pass first. The work itself keeps running. */
export function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), ms); })])
    .finally(() => clearTimeout(timer));
}

export const seconds = (ms: number) => {
  const n = Math.max(1, Math.ceil(ms / 1000));
  return `${n} second${n === 1 ? "" : "s"}`;
};

export function createRetainStop(deps: Deps) {
  const holdMs = deps.holdMs ?? RETAIN_HOLD_MS;
  const commitBoundMs = deps.commitBoundMs ?? RETAIN_COMMIT_BOUND_MS;
  const probeBoundMs = deps.probeBoundMs ?? RETAIN_PROBE_BOUND_MS;
  const platform = deps.platform ?? process.platform;
  let holder: object | undefined;
  let probing = false;
  let committed = false;
  let committing = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let releaseChanges: (() => Promise<void>) | undefined;
  // The seat holds are asked to end in the background; one a Manager does not confirm is asked again by the service.
  // Reached only for seats the probe held, which it does only with both seat callbacks.
  const giveBack = async () => {
    const changes = releaseChanges;
    releaseChanges = undefined;
    const releaseSeats = deps.releaseSeats;
    if (!changes) {
      if (releaseSeats) void Promise.resolve().then(releaseSeats).catch(error => deps.log(`daemon: retaining stop could not release a seat hold: ${String(error)}`));
      deps.abort();
      return;
    }
    try { await releaseSeats?.(); }
    catch (error) { deps.log(`daemon: retaining stop could not release a seat hold: ${String(error)}`); }
    finally { deps.abort(); await changes?.(); }
  };
  const release = () => {
    if (!holder) return;
    holder = undefined;
    clearTimeout(expiry);
    probing = true;
    void giveBack().catch(error => deps.log(`daemon: retaining stop could not release admission: ${String(error)}`)).finally(() => { probing = false; });
  };
  /** A check that held nothing gives admission back before another may start. */
  const endCheck = async () => { const changes = releaseChanges; releaseChanges = undefined; await changes?.(); probing = false; };
  // The retained close owns the fence from here; the connection closing with it must not release it.
  const keep = () => { committed = true; deps.committing?.(); holder = undefined; clearTimeout(expiry); };
  return {
    /** The service closes with its Managers retained. A held handover is then committed: closing its connection gives nothing back. */
    closing(): void { if (holder) keep(); },
    /** The op's handling for one connection; `closed` must be called when that connection closes. */
    connection(key: object, observe: () => Promise<Observation>, gone: () => boolean, write: (frame: DaemonResponse) => Promise<void>) {
      const refuse = (id: string, code: Code, message: string) => {
        deps.refused();
        return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code, message } });
      };
      // One bound covers the launch provenance read and the check of the Managers. The requester is answered at the
      // bound or when the work settles, whichever comes first; the check itself keeps its fence until it settles.
      const probe = async (id: string, exclusive: boolean) => {
        let answered = false;
        let stage: "provenance" | "check" = "provenance";
        const work = async (): Promise<Refusal | "held" | undefined> => {
          if (exclusive && !deps.holdChanges) return ["HANDOFF_UNAVAILABLE", "this service cannot hold changes; it was not stopped"];
          const observation = await observe();
          // Answered at the bound while the read ran: the check never starts.
          if (answered || gone()) return undefined;
          if (!(typeof observation === "object" ? observation.state === "owned" : observation === true))
            return ["DEPENDENCY_UNAVAILABLE", typeof observation === "object" && observation.state === "unknown"
              ? "the daemon native launch provenance is still unknown; it was not stopped"
              : "the daemon has no verified native launch provenance; it was not stopped"];
          if (!deps.verify) return ["HANDOFF_UNAVAILABLE", "this service cannot re-verify a held handoff; it was not stopped"];
          const holdSeats = deps.holdSeats;
          if (!holdSeats || !deps.releaseSeats) return ["HANDOFF_UNAVAILABLE", "this service cannot hold its hosted Managers' new seats; it was not stopped"];
          if (probing) return [exclusive ? "HANDOFF_BUSY" : "HANDOFF_UNAVAILABLE", "an earlier check has not finished; it was not stopped"];
          if (committed || holder) return [exclusive ? "HANDOFF_BUSY" : "HANDOFF_UNAVAILABLE", "another request holds this service's handoff; it was not stopped"];
          probing = true;
          stage = "check";
          let held: boolean;
          try {
            if (exclusive) releaseChanges = await deps.holdChanges!();
            held = !answered && !gone() && await deps.prepare();
          }
          catch (error) {
            await endCheck();
            return answered ? undefined : error instanceof RetainStopBusy ? ["HANDOFF_BUSY", error.message] : ["HANDOFF_UNAVAILABLE", `${error instanceof Error ? error.message : String(error)}; it was not stopped`];
          }
          // A late or orphaned `true` is given back here, once, by the check that took the fence.
          if (!held || answered || gone()) {
            if (held) deps.abort();
            await endCheck();
            return answered || gone() ? undefined : ["HANDOFF_UNAVAILABLE", "this service cannot keep all of its hosted Managers running; it was not stopped"];
          }
          try {
            await holdSeats();
            if (exclusive && !await deps.verify!()) throw new Error("the hosted Managers changed while their seats were held");
          }
          catch (error) {
            try { await giveBack(); } finally { probing = false; }
            return answered ? undefined : ["HANDOFF_UNAVAILABLE", `${error instanceof Error ? error.message : String(error)}; it was not stopped`];
          }
          if (answered || gone()) { try { await giveBack(); } finally { probing = false; } return undefined; }
          probing = false;
          return "held";
        };
        const outcome = await new Promise<Refusal | "held" | undefined | typeof TIMED_OUT>(resolve => {
          const settle = (value: Refusal | "held" | undefined | typeof TIMED_OUT) => {
            if (answered) return;
            answered = true;
            clearTimeout(timer);
            resolve(value);
          };
          const timer = setTimeout(() => settle(TIMED_OUT), probeBoundMs);
          void work().then(settle, (error: unknown) => settle(["HANDOFF_UNAVAILABLE", `${error instanceof Error ? error.message : String(error)}; it was not stopped`]));
        });
        if (outcome === TIMED_OUT) return stage === "provenance"
          ? refuse(id, "DEPENDENCY_UNAVAILABLE", `the check of this service's launch provenance did not finish in ${seconds(probeBoundMs)}; it was not stopped`)
          : refuse(id, "HANDOFF_UNAVAILABLE", `the check of the hosted Managers did not finish in ${seconds(probeBoundMs)}; it was not stopped`);
        if (outcome === undefined) return;
        if (outcome !== "held") return refuse(id, ...outcome);
        holder = key;
        expiry = setTimeout(release, holdMs);
        expiry.unref();
        return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: deps.status() });
      };
      const commit = async (id: string) => {
        if (holder !== key) return refuse(id, "HANDOFF_NOT_HELD", "this connection holds no handoff; it was not stopped");
        if (committing) return refuse(id, "HANDOFF_BUSY", "The handover is already being checked. Wait for its result.");
        committing = true;
        let reason = "the hosted Managers changed since the handoff was held";
        let outcome: boolean | typeof TIMED_OUT;
        try { outcome = await within(deps.verify!(), commitBoundMs); }
        catch (error) { outcome = false; reason = error instanceof Error ? error.message : String(error); }
        finally { committing = false; }
        if (holder !== key) return refuse(id, "HANDOFF_NOT_HELD", "the handoff was released before its commit; it was not stopped");
        if (gone()) { release(); return; }
        if (outcome === TIMED_OUT) {
          release();
          return refuse(id, "HANDOFF_CHANGED", `the check of the hosted Managers did not finish in ${seconds(commitBoundMs)}; it was not stopped`);
        }
        if (!outcome) { release(); return refuse(id, "HANDOFF_CHANGED", `${reason}; it was not stopped`); }
        // launchd starts a service that ends by itself again from the old definition, so there the requester unloads it.
        const unloaded = platform === "darwin";
        if (unloaded) clearTimeout(expiry); else keep();
        await write({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: deps.status() });
        if (!unloaded) await deps.close();
      };
      return {
        // Windows setup only replaces files, so there a requester that changes the service asks for the wider hold.
        handle(req: { id: string; commit?: boolean; holdChanges?: true }): void {
          void (req.commit ? commit(req.id) : probe(req.id, platform !== "win32" || req.holdChanges === true)).catch(error => deps.log(`daemon: retaining stop failed: ${String(error)}`));
        },
        closed(): void { if (holder === key) release(); },
      };
    },
  };
}
