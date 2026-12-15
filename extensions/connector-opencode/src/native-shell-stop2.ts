import { NativeRefused, type NativeDispatcher, type NativeSettlement } from "@cotal-ai/connector-core";
import { object, time } from "./native-rows2.js";
import type { OpenCodeApi } from "./opencode2-http.js";
import type { OpenCode2Event } from "./opencode2-types.js";

// A stop must pin the server-minted shell ID that OpenCode also uses as this job's ID.
export function runningShellId(job: Record<string, unknown>): string | undefined {
  const id = job.id;
  return job.kind === "shell" && job.status === "running" && typeof id === "string" && id === job.shellID &&
    /^sh_[a-zA-Z0-9]{26}$/.test(id) ? id : undefined;
}

type Pin = { id: string; sessionID: string; directory: string };
type Pending = Pin & { startedAt: string; settle: (result: NativeSettlement) => void };
type Call = (path: string, method?: "GET" | "POST") => Promise<unknown>;
const CALL_MS = 3_000;

interface Deps {
  api: OpenCodeApi;
  signal: AbortSignal;
  session(): string | undefined;
  localDirectory?(): string | undefined;
}

async function shellReport(call: Call, pin: Pin) {
  const reply = object(await call(`/api/shell/${encodeURIComponent(pin.id)}`));
  const location = object(reply.location);
  const shell = object(reply.data);
  if (location.directory !== pin.directory || location.workspaceID !== undefined || shell.id !== pin.id ||
      object(shell.metadata).sessionID !== pin.sessionID) throw new Error("OpenCode did not confirm the command's location and session");
  const timings = object(shell.time);
  const startedAt = time(timings.started);
  const completedAt = time(timings.completed);
  if (!startedAt) throw new Error("OpenCode did not report the command's start time");
  const observedExit = Number.isSafeInteger(shell.exit) || (typeof shell.signal === "string" && shell.signal.length > 0);
  return { status: shell.status, startedAt, ended: observedExit && completedAt !== undefined && completedAt >= startedAt };
}

/** Offer one fixed native write on OpenCode 2.4.3. Only a pinned shell exit settles the owner key. */
export function nativeShellStop(deps: Deps, target: (get: Call, sessionID: string, resourceId: string) => Promise<string | undefined>):
  Required<Pick<NativeDispatcher, "actions" | "act">> & { event(ev: OpenCode2Event): void } {
  let pending: Pending | undefined;
  const stillOwned = (sessionID: string, directory: string) => !deps.signal.aborted &&
    deps.session() === sessionID && deps.localDirectory?.() === directory;
  const onLocation = (directory: string): Call => {
    const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(CALL_MS)]);
    return (path, method = "GET") => deps.api(path, { method, signal, redirect: "error", headers: { "x-opencode-directory": directory } }, CALL_MS, 2 * 1024 * 1024);
  };

  async function reconcile(held: Pending): Promise<void> {
    if (pending !== held || !stillOwned(held.sessionID, held.directory)) return;
    try {
      const report = await shellReport(onLocation(held.directory), held);
      if (pending !== held || !stillOwned(held.sessionID, held.directory) || report.startedAt !== held.startedAt || !report.ended) return;
      if (report.status !== "killed" && report.status !== "exited" && report.status !== "timeout") return;
      pending = undefined;
      held.settle(report.status === "killed" ? { status: "applied" } : {
        status: "refused", code: "failed-precondition", reason: "The command finished without a confirmed Stop.",
      });
    } catch { /* Missing or unconfirmed native evidence leaves the action unknown. */ }
  }

  return {
    actions: new Set(["task-stop"]),
    async act(request, settle) {
      if (request.action !== "task-stop") throw new NativeRefused("This action is not supported.", "unimplemented");
      if (pending) throw new NativeRefused("A background command stop is still unconfirmed.", "unavailable");
      const sessionID = deps.session(), directory = deps.localDirectory?.();
      if (!sessionID || !directory || !stillOwned(sessionID, directory)) throw new NativeRefused("The session is not ready.");
      let held: Pending;
      try {
        const get = onLocation(directory);
        const id = await target(get, sessionID, request.resourceId);
        if (!id) throw new NativeRefused("The selected background command is no longer running.");
        const pin = { id, sessionID, directory };
        const report = await shellReport(get, pin);
        if (report.status !== "running" || !stillOwned(sessionID, directory)) throw new NativeRefused("The selected command is no longer current.");
        held = { ...pin, startedAt: report.startedAt, settle };
      } catch (error) {
        if (error instanceof NativeRefused) throw error;
        throw new NativeRefused("OpenCode could not confirm the selected background command.", "unavailable");
      }
      pending = held;
      // Even a missing job gets a 204. A lost reply can also follow a real stop. In both cases,
      // read back the same process, and never send a second native write.
      try { await onLocation(directory)(`/api/experimental/job/${encodeURIComponent(held.id)}/cancel`, "POST"); }
      catch { /* Resolve only from the shell's terminal state. */ }
      await reconcile(held);
      if (pending === held) throw new Error("OpenCode did not confirm the command's exit.");
      return { status: "applying" };
    },
    event(ev) {
      const held = pending;
      if (held && ev.type === "shell.exited" && ev.data?.id === held.id && ev.location?.directory === held.directory &&
          ev.location.workspaceID === undefined) void reconcile(held);
    },
  };
}
