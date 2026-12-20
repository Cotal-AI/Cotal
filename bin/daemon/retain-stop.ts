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
}

export function createRetainStop(deps: Deps) {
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
        if (committed || holder || probing) return refuse(id, "HANDOFF_UNAVAILABLE", "another request holds this service's handoff; it was not stopped");
        probing = true;
        let held: boolean;
        try { held = await deps.prepare(); }
        catch (error) { return refuse(id, "HANDOFF_UNAVAILABLE", `${error instanceof Error ? error.message : String(error)}; it was not stopped`); }
        finally { probing = false; }
        if (!held) return refuse(id, "HANDOFF_UNAVAILABLE", "this service cannot keep all of its hosted Managers running; it was not stopped");
        if (gone()) { deps.abort(); return; }
        holder = key;
        expiry = setTimeout(release, RETAIN_HOLD_MS);
        expiry.unref();
        return write({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: deps.status() });
      };
      const commit = async (id: string) => {
        if (holder !== key) return refuse(id, "HANDOFF_NOT_HELD", "this connection holds no handoff; it was not stopped");
        let verified: boolean;
        let reason = "the hosted Managers changed since the handoff was held";
        try { verified = await deps.verify!(); }
        catch (error) { verified = false; reason = error instanceof Error ? error.message : String(error); }
        if (holder !== key) return refuse(id, "HANDOFF_NOT_HELD", "the handoff was released before its commit; it was not stopped");
        if (!verified) { release(); return refuse(id, "HANDOFF_CHANGED", `${reason}; it was not stopped`); }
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
