/**
 * The fingerprint of a native service unit's private store, bounded per connector set and in total.
 *
 * A unit's private home holds its connector seed under `config/cotal/installs/<key>/sets/<version>`. After an update the
 * reseed leaves the new set beside the old one, under the same key or a second one. Each set, and everything else in
 * the home taken together, is bounded on its own, and the whole home is bounded again (fixtures/private-store-bounds.ts).
 * The encoding is unchanged, so a store inside the old bounds keeps its released digest.
 *
 * Cells, all on the fingerprint function itself:
 * - a one-key store fingerprints, the same twice;
 * - a two-key store of about 1.2 GiB, whose sets each fit their own bound, fingerprints;
 * - four sets of about 600 MiB under one key fingerprint;
 * - on stores inside 0.205.2's bounds, with links and modes, the fingerprint equals a frozen copy of the 0.205.2 scan
 *   (fixtures/private-tree-0.205.2.ts, named by tag and path in its header);
 * - a link at `installs/<key>` and one at `sets/<version>` are ordinary entries of the outside part and open no set: an
 *   outside part padded to its entry bound with both links fingerprints, and one more entry is refused;
 * - many sets, each inside its own bound, are refused once they pass the total, by bytes and by entries.
 *
 * Cells for a recovery that names the connector set it is finishing (the set of the retained reseed's generation under
 * the seed's key), on the fingerprint's inspection with that set named:
 * - the measured interrupted store (a 670,921,493-byte set and a 1,345,551,644-byte target set under one key) passes;
 * - the same over-bound target set refuses when an entry the walk refuses lies past its first GiB: a group-writable file
 *   (the ownership and mode check; an entry owned by another user cannot be made without privilege) and a FIFO (the entry
 *   kind check). A link target past 4,096 bytes cannot be made on Linux, so the link check has no cell here;
 * - an over-bound set of another generation under the same key, and one under another key, refuse;
 * - a store whose total passes 8 GiB refuses even with the target set named.
 *
 * One cell checks the key a recovery names: `connectorSetKey` of a plain entry, and of a pnpm dlx entry in two instance
 * folders, equals the folder name the retention rule gives it (a sha256 of the entry with the dlx instance segment made
 * `*`), and the two dlx instances share one key. The real seed's folder is checked against the same function by the unit
 * suite's recover arm.
 *
 * Large files are sparse, so the byte bounds are reached without writing their bytes. A fixture that cannot be built is
 * NOT REACHED. Output is fixed labels, closed words and counts.
 *
 * Run: pnpm exec tsx bin/smoke/service-private-store.smoke.ts
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, ftruncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { connectorSetKey } from "@cotal-ai/workspace";
import { fingerprintPrivateSystemdTree, inspectPrivateSystemdTree } from "../../implementations/cli/src/lib/service-private-tree.js";
import { PER_PART, TOTAL } from "./fixtures/private-store-bounds.js";
import { fingerprintPrivateSystemdTree as releasedFingerprint } from "./fixtures/private-tree-0.205.2.js";

if (process.platform !== "linux") skipSuite("private store: the native unit path is Linux only");


const CONTROL_ONE = "private store control: the fingerprint accepts a one-key store and reads it the same twice";
const CONTROL_TWO = "private store control: the fingerprint accepts a two-key store whose sets each fit their own bound";
const FOUR_SETS = "private store: four connector sets under one key, each inside its own bound and together inside the total, fingerprint";
const RELEASED = "private store: on stores inside 0.205.2's bounds the fingerprint equals 0.205.2's";
const LINKS_OUTSIDE = "private store: links at installs/<key> and sets/<version> count as outside entries and open no set";
const TOTAL_BYTES = "private store: many sets each inside their own bound are refused once their bytes pass the total";
const TOTAL_ENTRIES = "private store: many sets each inside their own bound are refused once their entries pass the total";
const BOUND_CELLS = [FOUR_SETS, RELEASED, LINKS_OUTSIDE, TOTAL_BYTES, TOTAL_ENTRIES];
const RECOVER_MEASURED = "private store: the measured interrupted store passes when its over-bound target set is the one named";
const RECOVER_MODE = "private store: a named over-bound target set still refuses a group-writable entry past its first GiB";
const RECOVER_KIND = "private store: a named over-bound target set still refuses a FIFO past its first GiB";
const RECOVER_OTHER_SET = "private store: an over-bound set of another generation refuses while the target set is named";
const RECOVER_OTHER_KEY = "private store: an over-bound set under another key refuses while the target set is named";
const RECOVER_TOTAL = "private store: a store past the total refuses while the target set is named";
const RECOVER_KEY = "private store: the key a recovery names is the retention key, for a plain entry and a pnpm dlx entry";
const RECOVER_CELLS = [RECOVER_MEASURED, RECOVER_MODE, RECOVER_KIND, RECOVER_OTHER_SET, RECOVER_OTHER_KEY, RECOVER_TOTAL, RECOVER_KEY];
/** The inspection with the recovery's target set named. Typed here so the cells compile against a scan that does not take
 *  the second argument yet; such a scan ignores it. */
const inspectRecovering = inspectPrivateSystemdTree as (root: string, recovering?: { key: string; version: string }) => unknown;
const CODES = ["SCHEMA_INVALID", "PERMISSION_DENIED", "TARGET_UNAVAILABLE", "CONFLICT", "UNSUPPORTED"];
const fixed = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "other";

const suite = createSuite();
const graded = new Set<string>();
let unreached = 0;
const check = (label: string, ok: boolean): void => { graded.add(label); suite.check(label, ok); };
const notReached = (label: string, reason: string): void => {
  if (graded.has(label)) return;
  console.log(`  NOT REACHED ${label}: ${reason}`);
  graded.add(label);
  unreached++;
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "svc-private-store-")));
const MiB = 1024 * 1024;
const key = () => randomBytes(32).toString("hex");

/** A private home shaped as the seed leaves it: an environment file, an outside config file and one key directory with
 *  a small connector set. */
function makeHome(name: string): { home: string; installs: string; firstKey: string } {
  const home = join(root, name), installs = join(home, "config", "cotal", "installs"), firstKey = key();
  for (const dir of [home, join(home, "config"), join(home, "config", "cotal"), installs]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, "environment"), "PATH=/usr/bin\n", { mode: 0o600 });
  writeFileSync(join(home, "config", "cotal", "settings.json"), "{}\n", { mode: 0o600 });
  addKey(installs, firstKey, 1);
  return { home, installs, firstKey };
}

/** One key directory with a set, a stamp and one payload file of `sizeMiB` sparse bytes. */
function addKey(installs: string, name: string, sizeMiB: number): string {
  const set = join(installs, name, "sets", "1.0.0", "cotal-0000000000000000");
  mkdirSync(join(set, "seed"), { recursive: true, mode: 0o700 });
  writeFileSync(join(set, "seed", "stamp.json"), "{\"generation\":\"1.0.0\"}\n", { mode: 0o600 });
  sparse(join(set, "payload.bin"), sizeMiB * MiB);
  return name;
}

/** One more connector set under an existing key, with a payload of `bytes` sparse bytes. */
function addSet(installs: string, keyName: string, version: string, bytes: number): void {
  const set = join(installs, keyName, "sets", version, "cotal-0000000000000000");
  mkdirSync(join(set, "seed"), { recursive: true, mode: 0o700 });
  writeFileSync(join(set, "seed", "stamp.json"), `{"generation":"${version}"}\n`, { mode: 0o600 });
  sparse(join(set, "payload.bin"), bytes);
}

/** Entries under a home as the fingerprint counts them: every entry once, the home included, links not followed. */
function countEntries(home: string): number {
  let entries = 0;
  const walk = (at: string): void => {
    entries++;
    if (lstatSync(at).isDirectory()) for (const name of readdirSync(at)) walk(join(at, name));
  };
  walk(home);
  return entries;
}

/** `count` empty files in a new folder: the folder is one entry and each file one more. */
function emptyFiles(folder: string, count: number): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (let index = 0; index < count; index++) writeFileSync(join(folder, `f${index}`), "", { mode: 0o600 });
}

function sparse(path: string, bytes: number): void {
  const fd = openSync(path, "w", 0o600);
  try { ftruncateSync(fd, bytes); } finally { closeSync(fd); }
}

/** The closed code a refusal carries, or `accepted`. */
function outcome(run: () => unknown): string {
  try { run(); return "accepted"; }
  catch (error) { return fixed((error as { code?: unknown }).code, CODES); }
}

try {
  const one = makeHome("one");
  const two = makeHome("two");
  addKey(two.installs, key(), 600);
  sparse(join(two.installs, two.firstKey, "sets", "1.0.0", "cotal-0000000000000000", "payload.bin"), 600 * MiB);

  const first = outcome(() => fingerprintPrivateSystemdTree(one.home));
  const same = first === "accepted" && fingerprintPrivateSystemdTree(one.home) === fingerprintPrivateSystemdTree(one.home);
  console.log(`    private store: control oneKey=${first} stable=${same ? "yes" : "no"}`);
  check(CONTROL_ONE, first === "accepted" && same);
  const big = outcome(() => fingerprintPrivateSystemdTree(two.home));
  console.log(`    private store: control twoKeys=${big} setMiB=600 perPartMiB=${PER_PART.bytes / MiB}`);
  check(CONTROL_TWO, 600 * MiB <= PER_PART.bytes && big === "accepted");

} catch {
  for (const label of [CONTROL_ONE, CONTROL_TWO]) notReached(label, "a private store fixture could not be built");
}

try {
  const four = makeHome("four");
  const setBytes = 600 * MiB;
  sparse(join(four.installs, four.firstKey, "sets", "1.0.0", "cotal-0000000000000000", "payload.bin"), setBytes);
  for (const version of ["1.0.1", "1.0.2", "1.0.3"]) addSet(four.installs, four.firstKey, version, setBytes);
  const fits = setBytes <= PER_PART.bytes && 4 * setBytes < TOTAL.bytes;
  const fourCode = outcome(() => fingerprintPrivateSystemdTree(four.home));
  console.log(`    private store: fourSets setMiB=600 perPartMiB=${PER_PART.bytes / MiB} totalMiB=${TOTAL.bytes / MiB} withinBounds=${fits ? "yes" : "no"} code=${fourCode}`);
  check(FOUR_SETS, fits && fourCode === "accepted");

  const homes = [makeHome("released-one"), makeHome("released-links")];
  const linked = homes[1]!;
  const linkedSet = join(linked.installs, linked.firstKey, "sets", "1.0.0", "cotal-0000000000000000");
  mkdirSync(join(linkedSet, "node_modules", ".bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(linkedSet, "node_modules", "tool.js"), "#!/usr/bin/env node\n", { mode: 0o700 });
  symlinkSync("../tool.js", join(linkedSet, "node_modules", ".bin", "tool"));
  chmodSync(join(linkedSet, "seed", "stamp.json"), 0o400);
  addSet(linked.installs, linked.firstKey, "1.0.1", 4 * MiB);
  const rows = homes.map(home => {
    let current: string | undefined, released: string | undefined;
    try { current = fingerprintPrivateSystemdTree(home.home); } catch { current = undefined; }
    try { released = releasedFingerprint(home.home); } catch { released = undefined; }
    return current !== undefined && released !== undefined ? current === released ? "equal" : "differs" : "refused";
  });
  console.log(`    private store: releasedEncoding stores=${rows.length} ${rows.map((row, index) => `store${index + 1}=${row}`).join(" ")}`);
  check(RELEASED, rows.every(row => row === "equal"));

  // Links are outside entries: a home with no set, its outside part padded to exactly the entry bound with both links.
  const linked2 = join(root, "links"), linkedInstalls = join(linked2, "config", "cotal", "installs"), realKey = key();
  for (const dir of [linked2, join(linked2, "config"), join(linked2, "config", "cotal"), linkedInstalls, join(linkedInstalls, realKey), join(linkedInstalls, realKey, "sets")]) mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(linked2, "elsewhere"), { mode: 0o700 });
  symlinkSync("../../../elsewhere", join(linkedInstalls, key()));
  symlinkSync("../../../../../elsewhere", join(linkedInstalls, realKey, "sets", "1.0.0"));
  emptyFiles(join(linked2, "config", "cotal", "pad"), PER_PART.entries - 1 - countEntries(linked2));
  const atBound = countEntries(linked2);
  const atBoundCode = outcome(() => fingerprintPrivateSystemdTree(linked2));
  writeFileSync(join(linked2, "config", "cotal", "one-more"), "", { mode: 0o600 });
  const pastCode = outcome(() => fingerprintPrivateSystemdTree(linked2));
  console.log(`    private store: linksOutside entries=${atBound} bound=${PER_PART.entries} atBound=${atBoundCode} onePast=${pastCode}`);
  check(LINKS_OUTSIDE, atBound === PER_PART.entries && atBoundCode === "accepted" && pastCode === "TARGET_UNAVAILABLE");

  // The total by bytes: sets just under the per-part byte bound, one more than the total holds.
  const bytesHome = makeHome("total-bytes"), setSize = PER_PART.bytes - MiB, byteSets = Math.floor(TOTAL.bytes / setSize) + 1;
  for (let index = 0; index < byteSets; index++) addSet(bytesHome.installs, bytesHome.firstKey, `2.0.${index}`, setSize);
  const bytesCode = outcome(() => fingerprintPrivateSystemdTree(bytesHome.home));
  console.log(`    private store: totalBytes sets=${byteSets} setMiB=${setSize / MiB} totalMiB=${TOTAL.bytes / MiB} code=${bytesCode}`);
  check(TOTAL_BYTES, bytesCode === "TARGET_UNAVAILABLE");

  // The total by entries: sets of empty files, each well inside the per-part entry bound, past the total together.
  const entriesHome = makeHome("total-entries"), perSet = Math.floor(PER_PART.entries / 2), entrySets = Math.floor(TOTAL.entries / perSet) + 1;
  for (let index = 0; index < entrySets; index++) emptyFiles(join(entriesHome.installs, entriesHome.firstKey, "sets", `3.0.${index}`, "cotal-0000000000000000"), perSet);
  const entriesCode = outcome(() => fingerprintPrivateSystemdTree(entriesHome.home));
  console.log(`    private store: totalEntries sets=${entrySets} filesPerSet=${perSet} totalEntries=${TOTAL.entries} code=${entriesCode}`);
  check(TOTAL_ENTRIES, entriesCode === "TARGET_UNAVAILABLE");
} catch {
  for (const label of BOUND_CELLS) notReached(label, "a per-set bound fixture could not be built");
}

/** A home whose seed key holds the measured old set and a target set, each sparse; `extra` adds entries to the target. */
function recoveringHome(name: string, targetBytes: number, extra?: (target: string) => void): { home: string; installs: string; key: string } {
  const made = makeHome(name);
  sparse(join(made.installs, made.firstKey, "sets", "1.0.0", "cotal-0000000000000000", "payload.bin"), 670_921_493);
  const target = join(made.installs, made.firstKey, "sets", "1.0.1", "cotal-0000000000000000");
  mkdirSync(join(target, "seed"), { recursive: true, mode: 0o700 });
  sparse(join(target, "a-payload.bin"), targetBytes);
  extra?.(target);
  return { home: made.home, installs: made.installs, key: made.firstKey };
}

try {
  const report = (label: string, facts: string, ok: boolean) => { console.log(`    private store: ${facts}`); check(label, ok); };
  const named = (key: string) => ({ key, version: "1.0.1" });

  const measured = recoveringHome("recover-measured", 1_345_551_644);
  const measuredCode = outcome(() => inspectRecovering(measured.home, named(measured.key)));
  report(RECOVER_MEASURED, `recoverMeasured oldBytes=670921493 targetBytes=1345551644 code=${measuredCode}`, measuredCode === "accepted");

  const mode = recoveringHome("recover-mode", 1_345_551_644, target => { writeFileSync(join(target, "z-loose"), "x", { mode: 0o600 }); chmodSync(join(target, "z-loose"), 0o620); });
  const modeCode = outcome(() => inspectRecovering(mode.home, named(mode.key)));
  report(RECOVER_MODE, `recoverMode code=${modeCode}`, modeCode !== "accepted");

  const kind = recoveringHome("recover-kind", 1_345_551_644, target => execFileSync("mkfifo", ["-m", "600", join(target, "z-fifo")]));
  const kindCode = outcome(() => inspectRecovering(kind.home, named(kind.key)));
  report(RECOVER_KIND, `recoverKind code=${kindCode}`, kindCode !== "accepted");

  const otherSet = recoveringHome("recover-other-set", 1_000_000);
  sparse(join(otherSet.installs, otherSet.key, "sets", "1.0.0", "cotal-0000000000000000", "payload.bin"), 1_345_551_644);
  const otherSetCode = outcome(() => inspectRecovering(otherSet.home, named(otherSet.key)));
  report(RECOVER_OTHER_SET, `recoverOtherSet code=${otherSetCode}`, otherSetCode === "TARGET_UNAVAILABLE");

  const otherKey = recoveringHome("recover-other-key", 1_000_000), secondKey = key();
  addSet(otherKey.installs, secondKey, "1.0.1", 1_345_551_644);
  const otherKeyCode = outcome(() => inspectRecovering(otherKey.home, named(otherKey.key)));
  report(RECOVER_OTHER_KEY, `recoverOtherKey code=${otherKeyCode}`, otherKeyCode === "TARGET_UNAVAILABLE");

  const total = recoveringHome("recover-total", 1_345_551_644), fillSize = PER_PART.bytes - MiB;
  const fills = Math.floor((TOTAL.bytes - 670_921_493 - 1_345_551_644) / fillSize) + 1;
  for (let index = 0; index < fills; index++) addSet(total.installs, total.key, `4.0.${index}`, fillSize);
  const totalCode = outcome(() => inspectRecovering(total.home, named(total.key)));
  report(RECOVER_TOTAL, `recoverTotal fillSets=${fills} fillMiB=${fillSize / MiB} totalMiB=${TOTAL.bytes / MiB} code=${totalCode}`, totalCode === "TARGET_UNAVAILABLE");

  // The retention rule written out from its documented form, so a change to the shared function reads here.
  const digest = (entry: string) => createHash("sha256").update(entry).digest("hex");
  const plainEntry = "/usr/local/lib/node_modules/cotal-ai/dist/cotal.js";
  const dlx = (instance: string) => `/home/u/.cache/pnpm/dlx/abc123/${instance}/node_modules/cotal-ai/dist/cotal.js`;
  const plainOk = connectorSetKey(plainEntry) === digest(plainEntry);
  const dlxOk = connectorSetKey(dlx("one")) === digest(dlx("*"));
  const dlxShared = connectorSetKey(dlx("one")) === connectorSetKey(dlx("two"));
  report(RECOVER_KEY, `recoverKey plain=${plainOk ? "equal" : "differs"} dlx=${dlxOk ? "equal" : "differs"} dlxInstancesShare=${dlxShared ? "yes" : "no"}`, plainOk && dlxOk && dlxShared);
} catch {
  for (const label of RECOVER_CELLS) notReached(label, "a recovery bound fixture could not be built");
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (unreached) console.log(`private store: ${unreached} cell(s) not reached`);
emitSentinel({ passed: suite.passed(), failed: suite.failed() });
if (suite.failed() || unreached) process.exitCode = 1;
