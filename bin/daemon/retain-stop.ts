/**
 * `daemon-retain-stop`: a stop that leaves the hosted Managers running for the next service to adopt.
 *
 * The first request checks the hosted handoff and holds it on its own connection. The commit, on that same
 * connection only, re-verifies the held handoff and closes the service with the Managers retained. One
 * connection holds at a time. Every refusal leaves the service running, and nothing falls back to a plain
 * close: a requester that cannot keep the Managers is told so and decides itself.
 */
import { DAEMON_PROTOCOL_VERSION } from "./endpoint.js";
import type { DaemonResponse, DaemonStatus } from "./protocol.js";

/**
 * How long a held handoff waits for its commit. The setup helper's steps between the hold and the commit
 * (the process census, the state write and disabling the task) are each bounded by its 30 s task timeout,
 * so 90 s at worst, plus margin. A closed connection releases the hold at once, so this bounds only a
 * requester that is stuck but still connected.
 */
export const RETAIN_HOLD_MS = 120_000;

/** How long the commit's re-check of the held handoff may run before the commit is refused. Setup waits 25 s for the
 *  commit's reply, so the refusal reaches it while it still waits; the re-check only reads, so abandoning it is safe. */
export const RETAIN_COMMIT_BOUND_MS = 20_000;

/** How long the probe's check may run before its requester is answered. Setup waits 70 s for the probe's reply. The
 *  check itself is never abandoned: it holds the handoff fence until it settles, and only then is the fence given back. */
export const RETAIN_PROBE_BOUND_MS = 60_000;

type Observation = boolean | { state: "owned" | "not-owned" | "unknown" } | undefined;
type Code = "DEPENDENCY_UNAVAILABLE" | "HANDOFF_UNAVAILABLE" | "HANDOFF_NOT_HELD" | "HANDOFF_CHANGED";

interface Deps {
  /** The real handoff check; it releases its own fence when it answers false or throws. */
  prepare(): Promise<boolean>;
  /** Re-verifies an already held handoff, or is absent when this worker cannot. */
  verify: (() => Promise<boolean>) | undefined;
  abort(): void;
  /** Closes the service with the hosted Managers retained. */
  close(): Promise<void>;
  status(): DaemonStatus;
  refused(): void;
  log(line: string): void;
  /** Injected bounds; each defaults to its constant above. */
  holdMs?: number;
  commitBoundMs?: number;
  probeBoundMs?: number;
}

const TIMED_OUT = Symbol("timed out");

/** The value, or TIMED_OUT once `ms` pass first. The work itself keeps running. */
function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), ms); })])
    .finally(() => clearTimeout(timer));
}

const seconds = (ms: number) => {
  const n = Math.max(1, Math.ceil(ms / 1000));
  return `${n} second${n === 1 ? "" : "s"}`;
};

export function createRetainStop(deps: Deps) {
  const holdMs = deps.holdMs ?? RETAIN_HOLD_MS;
  const commitBoundMs = deps.commitBoundMs ?? RETAIN_COMMIT_BOUND_MS;
  const probeBoundMs = deps.probeBoundMs ?? RETAIN_PROBE_BOUND_MS;
  let holder: object | undefined;
  let probing = false;
  let committed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (!holder) return;
    holder = undefined;
    clearTimeout(expiry);
    deps.abort();
  };
  return {
    /** The op's handling for one connection; `closed` must be called when that connection closes. */
    connection(key: object, observe: () => Promise<Observation>, gone: () => boolean, write: (frame: DaemonResponse) => Promise<void>) {
      const refuse = (id: string, code: Code, message: string) => {
        deps.refused();
        return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: false, error: { code, message } });
      };
      const probe = async (id: string) => {
        const observation = await observe();
        if (!(typeof observation === "object" ? observation.state === "owned" : observation === true))
          return refuse(id, "DEPENDENCY_UNAVAILABLE", typeof observation === "object" && observation.state === "unknown"
            ? "the daemon native launch provenance is still unknown; it was not stopped"
            : "the daemon has no verified native launch provenance; it was not stopped");
        if (!deps.verify) return refuse(id, "HANDOFF_UNAVAILABLE", "this service cannot re-verify a held handoff; it was not stopped");
        if (probing) return refuse(id, "HANDOFF_UNAVAILABLE", "an earlier check has not finished; it was not stopped");
        if (committed || holder) return refuse(id, "HANDOFF_UNAVAILABLE", "another request holds this service's handoff; it was not stopped");
        probing = true;
        // The check keeps the fence until it settles, whoever stopped waiting for it; `answered` is the requester's side.
        let answered = false;
        const checked = deps.prepare().then(held => {
          probing = false;
          // A late or orphaned `true` is given back here, once, by the check that took the fence.
          if (held && (answered || gone())) { deps.abort(); return undefined; }
          return held;
        }, (error: unknown) => {
          probing = false;
          if (answered) return undefined;
          return error instanceof Error ? error : new Error(String(error));
        });
        // The requester is answered at the bound or when the check settles, whichever comes first.
        const held = await new Promise<Awaited<typeof checked> | typeof TIMED_OUT>(resolve => {
          const timer = setTimeout(() => { answered = true; resolve(TIMED_OUT); }, probeBoundMs);
          void checked.then(value => {
            if (answered) return;
            clearTimeout(timer);
            answered = true;
            resolve(value);
          });
        });
        if (held === TIMED_OUT) return refuse(id, "HANDOFF_UNAVAILABLE", `the check of the hosted Managers did not finish in ${seconds(probeBoundMs)}; it was not stopped`);
        if (held === undefined) return;
        if (held instanceof Error) return refuse(id, "HANDOFF_UNAVAILABLE", `${held.message}; it was not stopped`);
        if (!held) return refuse(id, "HANDOFF_UNAVAILABLE", "this service cannot keep all of its hosted Managers running; it was not stopped");
        holder = key;
        expiry = setTimeout(release, holdMs);
        expiry.unref();
        return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: deps.status() });
      };
      const commit = async (id: string) => {
        if (holder !== key) return refuse(id, "HANDOFF_NOT_HELD", "this connection holds no handoff; it was not stopped");
        let reason = "the hosted Managers changed since the handoff was held";
        let outcome: boolean | typeof TIMED_OUT;
        try { outcome = await within(deps.verify!(), commitBoundMs); }
        catch (error) { outcome = false; reason = error instanceof Error ? error.message : String(error); }
        if (holder !== key) return refuse(id, "HANDOFF_NOT_HELD", "the handoff was released before its commit; it was not stopped");
        if (outcome === TIMED_OUT) {
          release();
          return refuse(id, "HANDOFF_CHANGED", `the check of the hosted Managers did not finish in ${seconds(commitBoundMs)}; it was not stopped`);
        }
        if (!outcome) { release(); return refuse(id, "HANDOFF_CHANGED", `${reason}; it was not stopped`); }
        // The retained close owns the fence from here; the connection closing with it must not release it.
        committed = true;
        holder = undefined;
        clearTimeout(expiry);
        await write({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: deps.status() });
        await deps.close();
      };
      return {
        handle(req: { id: string; commit?: boolean }): void {
          void (req.commit ? commit(req.id) : probe(req.id)).catch(error => deps.log(`daemon: retaining stop failed: ${String(error)}`));
        },
        closed(): void { if (holder === key) release(); },
      };
    },
  };
}
