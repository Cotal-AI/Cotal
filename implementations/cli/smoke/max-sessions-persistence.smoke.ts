/**
 * The manager live-session ceiling survives a manager replacement.
 *
 * `ManagerOptions.maxSessions` is documented as deployment-configurable, but nothing in the CLI
 * used to set it, so every live manager sat at 64. Once `--max-sessions` exists, the number is an
 * operator DECISION the same way `--host` is: a same-root repair, a preserved-state resume, and a
 * `spawn -f` that stands a manager up have no flag of their own unless the operator typed one.
 * `recordMesh` writes the entry WHOLE, so omitting the field on re-record silently drops a raised
 * ceiling back to 64 while the broker and every agent stay up. The next console pane past 64 is
 * then refused for a reason the operator already fixed.
 *
 * What this pins:
 *   - the decision round-trips through the mesh registry;
 *   - an explicit ceiling on the current invocation still wins;
 *   - a mesh that never asked records nothing and resolves to undefined, so the plane keeps 64 —
 *     the fix must not invent a chosen number;
 *   - re-recording an entry the way a repair/resume does keeps the field;
 *   - a live manager's supervise argv is the applied ceiling, so a refresh that asked for a
 *     different number must refuse rather than persist an unapplied setting;
 *   - a ceiling changed on the running manager holds for each start that names none or the number its
 *     start named, and ends with a start that names another one.
 *
 * The end-to-end wiring (argv + the live plane) is covered by session-cap + flag-inventory; this
 * pins the resolution rule the wiring depends on.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "cotal-max-sessions-"));
mkdirSync(join(home, ".cotal"), { mode: 0o700 });
process.env.COTAL_HOME = home; // sandbox the registry BEFORE the modules that read it load

const { recordMesh, findMesh, parsePositiveIntegerFlag, canonicalLocalProcessPath, forgetManagerMaxSessions, MANAGER_MAX_SESSIONS_RECORD, readManagerMaxSessions, recordManagerMaxSessions, startedMaxSessions } = await import("@cotal-ai/workspace");
const { maxSessionsFor } = await import("../src/commands/up.js");
const { liveManagerWouldApplyMaxSessions, maxSessionsFromSuperviseArgv } = await import("../src/lib/manager-proc.js");

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown): void {
  console.log(`${cond ? "✓" : "✗"} ${label}${cond || extra === undefined ? "" : ` — ${JSON.stringify(extra)}`}`);
  if (!cond) failures++;
}

const base = { server: "nats://127.0.0.1:4225", root: home, mode: "auth" as const, ts: new Date().toISOString() };

try {
  check("absent --max-sessions stays undefined (the plane's default, not a recorded 64)", parsePositiveIntegerFlag("--max-sessions", undefined) === undefined);
  check("a positive integer parses", parsePositiveIntegerFlag("--max-sessions", "256") === 256);
  let bad = false;
  try { parsePositiveIntegerFlag("--max-sessions", "0"); } catch (e) { bad = (e as Error).message.includes("--max-sessions"); }
  check("zero is refused by name", bad);
  bad = false;
  try { parsePositiveIntegerFlag("--max-sessions", "nope"); } catch (e) { bad = (e as Error).message.includes("--max-sessions"); }
  check("a non-integer is refused by name", bad);

  recordMesh({ ...base, space: "sized", maxSessions: 256 });
  check("a sized mesh round-trips its ceiling", findMesh("sized")?.maxSessions === 256, findMesh("sized")?.maxSessions);
  check("a later launch with no --max-sessions reads the recorded decision", maxSessionsFor("sized") === 256, maxSessionsFor("sized"));
  check("an explicit ceiling on THIS invocation wins", maxSessionsFor("sized", 128) === 128, maxSessionsFor("sized", 128));

  recordMesh({ ...base, space: "defaulted", server: "nats://127.0.0.1:4226" });
  check("a mesh that never asked records NO ceiling", findMesh("defaulted")?.maxSessions === undefined, findMesh("defaulted")?.maxSessions);
  check("...and resolves to undefined, so the plane keeps 64", maxSessionsFor("defaulted") === undefined, maxSessionsFor("defaulted"));
  check("an unknown space resolves to undefined", maxSessionsFor("no-such-space") === undefined, maxSessionsFor("no-such-space"));

  // THE REGRESSION. `recordMesh` writes the entry WHOLE, so a repair/resume that re-records without
  // carrying the field forward erases the decision — which is exactly how a replacement manager
  // would drop a raised ceiling back to 64.
  const carried = maxSessionsFor("sized");
  recordMesh({ ...base, space: "sized", ...(carried !== undefined ? { maxSessions: carried } : {}) });
  check("re-recording the way a repair does KEEPS the ceiling", findMesh("sized")?.maxSessions === 256, findMesh("sized")?.maxSessions);
  recordMesh({ ...base, space: "sized" });
  check("...and dropping it on re-record is what silently demoted the cap to 64", findMesh("sized")?.maxSessions === undefined);

  // THE SECOND REGRESSION. A refresh of an already-running manager cannot apply a new ceiling, and
  // recording one anyway is a durable lie: MeshEntry said 1 while the live argv had none.
  const liveBare = "/usr/bin/node /opt/cotal/bin/dist/cotal.js supervise --space sized --server nats://127.0.0.1:35715";
  const liveSized = `${liveBare} --max-sessions 3`;
  check("absent --max-sessions on a live supervisor is the plane default, not a recorded 64", maxSessionsFromSuperviseArgv(liveBare) === undefined);
  check("a live supervisor argv reports the applied ceiling", maxSessionsFromSuperviseArgv(liveSized) === 3);
  check("equals-form argv reports the applied ceiling", maxSessionsFromSuperviseArgv(`${liveBare} --max-sessions=3`) === 3);
  const context = { root: home, space: "sized" };
  check("a matching refresh may proceed", liveManagerWouldApplyMaxSessions(liveSized, 3, context) === true);
  check("a different requested ceiling on a live manager is unapplied", liveManagerWouldApplyMaxSessions(liveBare, 1, context) === false);
  check("an unreadable command line cannot prove a match, so persist would guess", liveManagerWouldApplyMaxSessions(undefined, 1, context) === false);

  // A ceiling changed on the running manager. Its start line and the registration keep the number they had.
  recordManagerMaxSessions(context, { maxSessions: 9, start: 3 });
  check("the change round-trips", JSON.stringify(readManagerMaxSessions(context)) === JSON.stringify({ maxSessions: 9, start: 3 }));
  check("a start that still names the earlier number, or none, serves the changed one", startedMaxSessions(context, 3) === 9 && startedMaxSessions(context, undefined) === 9);
  check("a start that names another ceiling is served as it says", startedMaxSessions(context, 4) === 4);
  check("another space of the same root is not touched", startedMaxSessions({ root: home, space: "defaulted" }, 3) === 3);
  check("a refresh that names the changed ceiling may proceed, and the earlier one is refused",
    liveManagerWouldApplyMaxSessions(liveSized, 9, context) && !liveManagerWouldApplyMaxSessions(liveSized, 3, context));
  recordManagerMaxSessions(context, { maxSessions: 9, start: null });
  check("a change over the default holds for a start without a ceiling", startedMaxSessions(context, undefined) === 9 && startedMaxSessions(context, 64) === 64 && liveManagerWouldApplyMaxSessions(liveBare, 9, context));
  const path = canonicalLocalProcessPath(MANAGER_MAX_SESSIONS_RECORD, context);
  for (const damaged of ["{broken", JSON.stringify({ version: 1, maxSessions: 0, start: null }), JSON.stringify({ version: 2, maxSessions: 9, start: null }), JSON.stringify({ version: 1, maxSessions: 9 })]) {
    writeFileSync(path, damaged, { mode: 0o600 });
    let named = false;
    try { startedMaxSessions(context, undefined); } catch (e) { named = (e as Error).message.includes(path); }
    check(`a damaged record is refused and named: ${damaged}`, named);
  }
  forgetManagerMaxSessions(context); forgetManagerMaxSessions(context);
  check("forgetting it leaves the start's own ceiling, also when nothing is saved", startedMaxSessions(context, 3) === 3 && readManagerMaxSessions(context) === undefined);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failures ? `\n✗ ${failures} failure(s)` : "\n✓ max-sessions persistence smoke passed");
process.exit(failures ? 1 : 0);
