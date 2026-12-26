/**
 * An update that moves an older stack asks its Manager to prepare a preserving stop and gives up after a while. The
 * Manager cannot drop the attempt while a start it accepted is still running, so the update has to ask again. A Manager
 * that keeps the attempt refuses every new agent. The update and the Manager are the shipped ones; the holds on the
 * seats and the request between the two are stood in for. No broker. Run with: pnpm smoke:update-gives-up-preserving
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth } from "@cotal-ai/core";
import { runLocalLegacyBoundaryCutover, type LocalLegacyCutoverDeps } from "../../implementations/cli/src/commands/update-legacy-cutover.js";
import { Manager } from "../../implementations/manager/src/manager.js";

const root = mkdtempSync(join(tmpdir(), "update-gives-up-"));
let cells = 0, failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => { cells++; console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const auth = await createSpaceAuth("gives-up");
const seat = { name: "alpha", principal: "local.alpha", lifecycleUid: "a".repeat(26), sessionId: "session", connector: "codex" };
type Inner = { maintenanceState: string; beginLifecycle: () => (() => void) | undefined };

/** An update while `startMs` of a start remain. `lost` makes the request itself fail instead of giving up on it.
 *  `rejects` is how many requests to take the attempt back fail; the release of one seat's hold then fails as well. */
const update = async (label: string, startMs: number, { lost = false, rejects = 0 } = {}) => {
  const workspaceRoot = join(root, label);
  mkdirSync(join(workspaceRoot, ".cotal"), { recursive: true, mode: 0o700 });
  const manager = new Manager({ space: "gives-up", runtime: "pty", workspaceRoot }), inner = manager as unknown as Inner;
  const started = inner.beginLifecycle()!;
  const starting = after(startMs).then(started);
  let delivery = "stopped", time = 0, released = false, asked = 0;
  // As the real loop does, a second release finds nothing left to release.
  const release = async () => { const ok = released || rejects === 0; released = true; return { ok, failed: ok ? [] : [seat] as never[] }; };
  const refuse = async (): Promise<never> => { throw new Error("the update may not get this far"); };
  const deps: LocalLegacyCutoverDeps = {
    openHoldLoop: async () => ({ holdSeat: async () => ({ paused: true, pauseUntilMs: 1 }), liftAll: release, abandon: release,
      capAtMs: Number.MAX_SAFE_INTEGER, capReached: false, heldSeats: new Set<string>(), close: async () => {} }),
    verifyEntry: () => {}, isSeedCurrent: () => true, checkSeatIdle: async () => true,
    preparePreservation: async (attemptId) => {
      const answer = manager.preparePreservation(attemptId).then(() => ({ ok: true }), () => ({ ok: false, reason: "refused" }));
      const outcome = await Promise.race([answer, after(50).then(() => ({ ok: false, reason: "gave up" }))]);
      if (lost) throw new Error("the connection was lost");
      return outcome;
    },
    abortPreservation: (attemptId) => {
      // The first failure is a throw, the later ones are rejections.
      if (asked++ < rejects) { const gone = new Error("the connection was lost"); if (asked === 1) throw gone; return Promise.reject(gone); }
      try { manager.abortPreservation(attemptId); return Promise.resolve(true); } catch { return Promise.resolve(false); }
    },
    fenceDelivery: async () => async () => { delivery = "running"; },
    commitPreservation: refuse, stopSourceManager: refuse, startCandidateManager: refuse, resumeCandidate: refuse, commitResume: refuse, finalizeResume: refuse,
    now: () => time, sleep: async (ms) => { time += ms; await after(Math.min(ms, 20)); },
  };
  const outcome = await runLocalLegacyBoundaryCutover({ space: "gives-up", root: workspaceRoot, servers: "nats://127.0.0.1:1", mode: "auth", auth, oldVersion: "0.1.0", targetVersion: "0.2.0", stackKind: "controller", seats: [seat], deps });
  const state = inner.maintenanceState;
  await starting;
  return { kind: outcome.kind, reason: outcome.kind === "stayed" ? outcome.reason : undefined, released: outcome.lift?.ok, detail: outcome.detail, line: outcome.userLine, aborts: outcome.abortCalls, waited: time, delivery, state, admits: inner.beginLifecycle() !== undefined };
};

try {
  const given = await update("start-ends", 300);
  check("the Manager takes new agents again after an update gave up during a start", given.kind === "stayed" && given.state === "active" && given.admits && given.delivery === "running" && !given.line?.includes("refuse"), given);
  const lost = await update("request-lost", 300, { lost: true });
  check("and also after the request to it was lost", lost.kind === "stayed" && lost.state === "active" && lost.admits && lost.delivery === "running", lost);
  const kept = await update("start-hangs", 4_000);
  check("an update says so when the Manager still holds the attempt after a minute", kept.kind === "stayed" && kept.state === "preserving" && kept.waited >= 60_000 && kept.delivery === "running" && kept.line === "The agent host for gives-up stays on 0.1.0. It may refuse new agents until it restarts.", kept);
  const again = await update("take-back-lost-once", 300, { rejects: 1 });
  check("a request to take the attempt back that fails is asked again, and a failed release of a hold stays visible", again.reason === "aborted-post-prepare" && again.state === "active" && again.released === false && !again.line?.includes("refuse"), again);
  for (const lost of [false, true]) {
    const never = await update(`take-back-lost-${lost}`, 300, { lost, rejects: Infinity }).catch((error: Error) => ({ thrown: error.message }));
    check(`the update ends after one minute when every such request fails${lost ? ", also after a lost request to prepare" : ""}`,
      !("thrown" in never) && never.reason === (lost ? "refused" : "aborted-post-prepare") && never.released === false && never.waited >= 60_000 && never.waited < 62_000 && never.line?.includes("It may refuse new agents until it restarts.") === true, never);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells - failed} failed=${failed}`);
process.exit(failed ? 1 : 0);
