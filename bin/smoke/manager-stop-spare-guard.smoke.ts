/**
 * After #964, a plain `Manager.stop()` detaches managed seats. A smoke that spawns a real
 * PTY child and then spare-stops leaks that child unless something else reaps it.
 *
 * This guard reddens a live-PTY smoke teardown that still calls `.stop()` without
 * `{ withAgents: true }`. Suites that ASSERT the spare path are named below; they are
 * the coverage, not the leak. A planted fixture proves the search can still see the
 * banned form: a grep that finds nothing and a grep that cannot find anything print
 * the same zero.
 *
 * livePty() inclusion (disclosed, measured at 7b88fb3bfe82b3642037d885df03fc8b50573f37):
 * a file is EXAMINED only when it has a literal `new Manager(` plus one of seven spawn
 * shapes (`.startAgent(`, `spawnSeat(`, `cmd("spawn")`, `spawnTool.run(`, `MeshHandler`,
 * `.startByName(`, `invokeService("manager", "spawn"`), is not `kind: "fake"`, and has
 * `runtime: "pty"` or `pty.spawn(`. That admitted 26 of 74 `new Manager(` smokes and
 * skipped 32 live-PTY files, 29 of which carry the banned spare-stop form. The spawn-shape
 * gate is kept; silence is not. Every skipped live-PTY file that still carries a candidate
 * stop is named in the suite output AND must appear on the frozen #1343 inventory below.
 * A new skipped candidate-stop path reds. A stale inventory path reds so the list can only
 * shrink. Truncating the examined set below the measured floor reds. The receiver set is
 * derived per file from every identifier bound to a `new Manager(` / `new <Name>Manager(`
 * expression, unioned with the conventional name list (#1310); a destructured or
 * helper-returned handle stays outside it.
 *
 * Run: pnpm smoke:manager-stop-spare-guard
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";

const ROOT = join(import.meta.dirname, "..", "..");
const SELF = "bin/smoke/manager-stop-spare-guard.smoke.ts";
const SKIP = new Set(["node_modules", "dist", ".git", ".changeset", "coverage", "build", ".internal"]);
const DEREGISTER = "implementations/manager/smoke/manager-deregister.smoke.ts";
/** Measured examined live-PTY population after the #964 cleanup migration. A later shrink reds. */
const EXAMINED_FLOOR = 19;
/** Measured `new Manager(` population after the #964 cleanup migration. A later walk truncation reds. */
const NEW_MANAGER_FLOOR = 67;

/** Suites whose job is to prove the spare path. Each is named, not found by silence. */
const SPARE_COVERAGE = new Set([
  "bin/smoke/manager-stop-reaps-agents.smoke.ts",
  "implementations/manager/smoke/start-model-preflight.smoke.ts",
  "implementations/manager/smoke/preserve-state.smoke.ts",
  "implementations/manager/smoke/lease-loss-keeps-serving.smoke.ts",
  // Its default stop runs over a seat still waiting for readiness and asserts that the PTY exited.
  "implementations/manager/smoke/shutdown-custody.smoke.ts",
  // Cell d stops with `{ withAgents: false }` so the sleeping seat survives the Manager restart;
  // teardown in `finally` stops with `{ withAgents: true }`.
  "implementations/manager/smoke/claude-session-binding.smoke.ts",
  // Cells 2 and 3 call `first.stop()` so the sleeping Codex seat survives for the second Manager to wake;
  // teardown in `finally` stops both Managers with `{ withAgents: true }`.
  "implementations/manager/smoke/codex-wake-after-restart.smoke.ts",
  // Its control calls `first.stop()` so the custodied Codex seat is released for the second Manager to adopt;
  // teardown in `finally` stops with `{ withAgents: true }`.
  "implementations/manager/smoke/codex-live-move.smoke.ts",
  // Its cells call `first.stop()` so the sleeping Pi seat's record survives for the second Manager to wake;
  // teardown in `finally` stops both Managers with `{ withAgents: true }`.
  "implementations/manager/smoke/pi-wake-after-restart.smoke.ts",
]);

/**
 * Tracked deferral of skipped live-PTY files that still carry a candidate spare-stop.
 * Owned by issue #1343. These are not SPARE_COVERAGE and are not safe: livePty() never
 * examines them, so a spare-stop there stays green unless this inventory notices growth.
 * Do not add new paths here. Audit the file, admit it through the spawn-shape gate, or
 * change its teardown to `{ withAgents: true }` and delete the stale entry.
 */
const FROZEN_DROPPED = [
  "implementations/cli/smoke/scatter-pinned-probe.smoke.ts",
  "implementations/manager/smoke/boot-self-heal-gate.smoke.ts",
  "implementations/manager/smoke/manager-deregister.smoke.ts",
  "implementations/manager/smoke/manager-restart-live.smoke.ts",
] as const;

const { check, finish, passed, failed } = createSuite();

function smokeSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) smokeSources(p, out);
    else if (p.endsWith(".ts") && /(^|\/)smoke\//.test(relative(ROOT, p)) && !relative(ROOT, p).startsWith("bin/smoke/fixtures/") && relative(ROOT, p) !== SELF) out.push(p);
  }
  return out;
}

/** Identifiers the smokes' conventions already use for a Manager handle. Kept so the derived
 *  set can only grow the receivers seen today; delivery/broker/ep stops are not this hazard. */
const CONVENTIONAL_RECEIVERS = "manager|mgr|mgr[0-9A-Z]|m[0-9]|adopting|openMgr|hung|first|next|live|corpse|booting|replacement";

/** Every identifier bound to a `new Manager(` or `new <Name>Manager(` expression in the text:
 *  `const x =`, `let x =`, a bare `x =`, or a property/class-field assignment of that shape
 *  (`this.x = new Manager(`). #1310: the receiver set is derived from these bindings, not
 *  allowlisted. A destructured or helper-returned handle is the disclosed residual. */
function managerBindings(text: string): Set<string> {
  const bound = new Set<string>();
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*new\s+(?:[A-Za-z_$][\w$]*)?Manager\s*\(/g)) {
    bound.add(m[1]);
  }
  return bound;
}

/** A `<receiver>?.stop(` call whose argument list does not pass `withAgents: true`. Receivers:
 *  every identifier this text binds to a Manager constructor, plus the conventional names.
 *  Derived receivers match on identifier boundaries so `subervisor` never matches inside
 *  `mysupervisor`. */
function spareStops(text: string): string[] {
  const derived = [...managerBindings(text)]
    .map((name) => `${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    .map((name) => `(?<![\w$])${name}(?![\w$])`);
  const receivers = derived.length ? `${derived.join("|")}|${CONVENTIONAL_RECEIVERS}` : CONVENTIONAL_RECEIVERS;
  const spareStop = new RegExp(
    `(?:await\\s+)?(?:${receivers})\\??\\.stop\\(\\s*(?:\\{\\s*(?!.*withAgents\\s*:\\s*true)[^}]*\\}\\s*)?\\)`,
    "g",
  );
  return [...text.matchAll(spareStop)].map((m) => m[0].replace(/\s+/g, " ").trim());
}

const SPAWN_SHAPES = [
  /\.startAgent\s*\(/,
  /\bspawnSeat\s*\(/,
  /cmd\(\s*"spawn"\s*\)/,
  /\bspawnTool\.run\s*\(/,
  /\bMeshHandler\b/,
  /\.startByName\s*\(/,
  /invokeService\(\s*"manager"\s*,\s*"spawn"/,
] as const;

function hasNewManager(text: string): boolean {
  return /\bnew\s+Manager\s*\(/.test(text);
}
function hasEnumeratedSpawn(text: string): boolean {
  return SPAWN_SHAPES.some((re) => re.test(text));
}
function isFakeKind(text: string): boolean {
  return /\bkind:\s*"fake"/.test(text);
}
function hasLivePtyRuntime(text: string): boolean {
  return /\bruntime:\s*"pty"/.test(text) || /\bpty\.spawn\s*\(/.test(text);
}
function livePty(text: string): boolean {
  return hasNewManager(text) && hasEnumeratedSpawn(text) && !isFakeKind(text) && hasLivePtyRuntime(text);
}
function livePtySkippedBySpawnShape(text: string): boolean {
  return hasNewManager(text) && hasLivePtyRuntime(text) && !isFakeKind(text) && !hasEnumeratedSpawn(text);
}

const files = smokeSources(ROOT);
check("the walk finds a non-trivial population of smoke sources", files.length >= 50, `found ${files.length}`);

const planted = join(ROOT, "bin", "smoke", "fixtures", "manager-stop-spare.planted.ts");
const plantedText = readFileSync(planted, "utf8");
check("the planted control looks like a live-PTY Manager smoke", livePty(plantedText), plantedText.slice(0, 120));
check("the planted control carries a spare stop and the regex sees it", spareStops(plantedText).length > 0, spareStops(plantedText));

const supervisorText = plantedText.replace(/\bmanager\b/g, "supervisor");
check("a supervisor-named receiver spare-stop is seen", spareStops(supervisorText).length > 0, spareStops(supervisorText));
const bossText = plantedText.replace(/\bmanager\b/g, "boss").replace("boss?.stop().catch", "boss?.stop({}).catch");
check("a boss-named receiver with an empty-object stop is seen", spareStops(bossText).length > 0, spareStops(bossText));
const brokerText = plantedText.replace("await manager?.stop()", "await broker?.stop()");
check("a receiver never bound to a Manager yields no spare stop", spareStops(brokerText).length === 0, spareStops(brokerText));

const hits: string[] = [];
const examined: string[] = [];
const newManagerFiles: string[] = [];
const droppedWithStop: string[] = [];
for (const f of files) {
  const rel = relative(ROOT, f);
  // `_probe-*` files are diagnostic instruments, not shipped smoke suites. They deliberately stage
  // obsolete shapes while investigating a guard and must not be treated as accepted cleanup policy.
  if (rel.startsWith("implementations/manager/smoke/_probe-")) continue;
  const text = readFileSync(f, "utf8");
  if (hasNewManager(text)) newManagerFiles.push(rel);
  if (livePty(text)) examined.push(rel);
  if (livePtySkippedBySpawnShape(text) && spareStops(text).length && !SPARE_COVERAGE.has(rel)) {
    droppedWithStop.push(`${rel}: ${spareStops(text).join(" | ")}`);
  }
  if (SPARE_COVERAGE.has(rel)) continue;
  if (!livePty(text)) continue;
  const found = spareStops(text);
  if (found.length) hits.push(`${rel}: ${found.join(" | ")}`);
}

const droppedPaths = droppedWithStop.map((row) => {
  const cut = row.indexOf(": ");
  return cut < 0 ? row : row.slice(0, cut);
});
const droppedPathSet = new Set(droppedPaths);
const frozenSet = new Set<string>(FROZEN_DROPPED);
const newDropped = droppedPaths.filter((p) => !frozenSet.has(p));
const staleFrozen = FROZEN_DROPPED.filter((p) => !droppedPathSet.has(p));
const frozenOnSpare = FROZEN_DROPPED.filter((p) => SPARE_COVERAGE.has(p));

console.log(`examined live-PTY Manager smokes: ${examined.length} of ${newManagerFiles.length} new Manager( files (floor ${EXAMINED_FLOOR})`);
console.log(`dropped-with-candidate-stop (live PTY, not fake, spawn-shape miss): ${droppedWithStop.length}`);
for (const row of droppedWithStop) console.log(`  skip ${row}`);

check(
  `the walk still sees at least ${NEW_MANAGER_FLOOR} smokes that construct new Manager(`,
  newManagerFiles.length >= NEW_MANAGER_FLOOR,
  `found ${newManagerFiles.length}`,
);
check(
  `examined live-PTY Manager smokes stay at or above the measured floor (${EXAMINED_FLOOR})`,
  examined.length >= EXAMINED_FLOOR,
  `examined ${examined.length}`,
);
check(`no live-PTY smoke spare-stops a Manager (${examined.length} files examined)`, hits.length === 0, hits);
check(
  "frozen #1343 dropped inventory is not SPARE_COVERAGE and is not a safe list",
  frozenOnSpare.length === 0,
  frozenOnSpare,
);
check(
  "a new dropped-with-candidate-stop path is not on the frozen #1343 inventory",
  newDropped.length === 0,
  newDropped,
);
check(
  "frozen #1343 dropped inventory has no stale paths",
  staleFrozen.length === 0,
  staleFrozen,
);

const deregPath = join(ROOT, DEREGISTER);
const deregText = readFileSync(deregPath, "utf8");
const deregDropped = droppedWithStop.some((row) => row.startsWith(`${DEREGISTER}:`));
check("manager-deregister is present in the walk", files.some((f) => relative(ROOT, f) === DEREGISTER), DEREGISTER);
check("manager-deregister constructs a live-PTY Manager (not kind fake)", hasNewManager(deregText) && hasLivePtyRuntime(deregText) && !isFakeKind(deregText), DEREGISTER);
check("manager-deregister carries a banned spare-stop form", spareStops(deregText).length > 0, spareStops(deregText));
check("manager-deregister is not hidden on SPARE_COVERAGE", !SPARE_COVERAGE.has(DEREGISTER), DEREGISTER);
check(
  "manager-deregister is examined or named as a dropped-with-candidate-stop exclusion",
  livePty(deregText) || deregDropped,
  { livePty: livePty(deregText), named: deregDropped, stops: spareStops(deregText) },
);

for (const named of SPARE_COVERAGE) {
  check(`spare-coverage suite is present: ${named}`, files.some((f) => relative(ROOT, f) === named), named);
}

const managerSrc = readFileSync(join(ROOT, "implementations/manager/src/preservation.ts"), "utf8");
const detach = managerSrc.match(/\n  async releaseManagedAgents\(\): Promise<ReleaseReport> \{([\s\S]*?)\n  \}/)?.[1] ?? "";
check("releaseManagedAgents is present in manager.ts", detach.includes("for (const a of [...this.agents.values()])"));
check("releaseManagedAgents does not optional-chain close", !/close\?\./.test(detach), detach);
// The PTY-release predicate lives in isProcessBoundSeat; releaseManagedAgents leaves such a seat for
// the caller to stop before it releases anything.
const processBound = managerSrc.match(/\n  isProcessBoundSeat\(agent: ManagedAgent\): boolean \{([\s\S]*?)\n  \}/)?.[1] ?? "";
check(
  "releaseManagedAgents validates PTY release before invoking handles",
  /if \(this\.isProcessBoundSeat\(a\)\) \{\s*stop\.push\(a\);\s*continue;/.test(detach)
    && /agent\.handle\.kind === "pty"/.test(processBound) && /typeof agent\.handle\.release !== "function"/.test(processBound)
    && /a\.handle\.release\?\.\(\)/.test(detach) && /releaseConfirmed/.test(detach),
  { detach, processBound },
);
const custodialSrc = readFileSync(join(ROOT, "implementations/manager/src/runtime/custodial-pty.ts"), "utf8");
check(
  "CustodialPtyRuntime exposes release() that removes its custody record and then closes the seat socket",
  /release:\s*\(\)\s*=>\s*\{\s*this\.records\.delete\(rec\.id\);\s*seat\.release\(\);\s*\}/.test(custodialSrc),
);
const legacySrc = readFileSync(join(ROOT, "implementations/manager/src/runtime/pty.ts"), "utf8");
check(
  "LegacyPtyRuntime does not claim release support",
  !/readonly supportsRelease\s*=\s*true/.test(legacySrc) && !/release:\s*/.test(legacySrc),
);

console.log(`\nMANAGER-STOP-SPARE-GUARD ${failed() === 0 ? "OK" : "FAILED"}  (${passed()} passed, ${failed()} failed)`);
finish();
