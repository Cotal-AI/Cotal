/**
 * The shipped install and client against a live daemon, with a recording systemd runner.
 *
 * Predictions, as literals:
 *  - control, the daemon home removed while the service runs: `install --dry-run` answers recovered true, and the real
 *    install answers recovered true and writes the service receipt again;
 *  - the same home holding state but missing its retained service Node copy and its receipt: `install --dry-run` and the
 *    real install each refuse with CONFLICT, "the surviving daemon source does not match this installation's protected
 *    unit; nothing was changed", and the receipt stays absent;
 *  - the home emptied while the service runs, so the folder stays and holds nothing: `install --dry-run` answers recovered
 *    true, and the real install answers recovered true and writes the receipt. Its control, in the same cell: the same empty
 *    home plus one unrelated file, `kept.txt`; the dry run and the real install each refuse with CONFLICT and that same
 *    message, and the receipt stays absent;
 *  - the default daemon home, `<root>/home/.cotal/daemon` (COTAL_HOME is set to `<root>/home/.cotal`; endpoint.ts:197-199),
 *    with calls that pass no --daemon-home, and the fixture told of the default unit, daemonUnitName(undefined), only for this
 *    cell. Set up in this order: a default install, which leaves that unit and its retained Node; then the default home
 *    removed; then recreated empty at mode 0755, owned by this user. `install --dry-run` answers recovered true, and the real
 *    install answers recovered true and writes the receipt. The dry run leaves the home 0755; the real install leaves it 0700,
 *    the mode its own hardening sets before its plan (install.ts:395, hardenHomeAsRead, which fchmods 0700 on the descriptor
 *    it opened for the folder it read). Printed: `ROW an empty default home at 0755 | dry run: recovered | real install:
 *    recovered | receipt: written | mode after the dry run: 755 | mode after the real install: 700`. Its control, in the same
 *    cell: the default home removed and recreated at 0755 holding `kept.txt`. The dry run refuses with CONFLICT and that
 *    message: the home is not lost, so renderRecoveredLinuxUnit's catch (install-service-node.ts) does not tolerate the
 *    DIR_WRONG_MODE its check raises, and recoveredLinuxUnit's catch turns that into CONFLICT (install.ts:511), which the
 *    command reports as that CommandFailure (command.ts:1370). The real install refuses the same way, with CONFLICT and that
 *    message, after its hardening has set the home to 0700, and the receipt stays absent. Printed: `ROW a default home at 0755
 *    holding kept.txt | dry run: CONFLICT: the surviving daemon source does not match this installation's protected unit;
 *    nothing was changed | real install: CONFLICT: the surviving daemon source does not match this installation's protected
 *    unit; nothing was changed | receipt: absent | mode after the dry run: 755 | mode after the real install: 700`. The
 *    native calls the stand-in logs from just after the cell's fresh default install to the end of the kept.txt control's
 *    real install match none of start, stop, restart, enable, disable or daemon-reload, as the earlier recoveries' calls do.
 *    Their control, in the same cell: the fresh install's own calls, from the cell's start to just after it, include at least
 *    one of those operations, so the absence is read from a log that records them. Printed: `CALLS default install:
 *    start-class present | default recovery: none`. The CALLS slice covers every recovery call in the cell, the rows below
 *    included;
 *  - in the same cell, a home its owner cannot list as found. Both paths reach one shared refusal from the same read step,
 *    readHomeAsFound, on Linux, ahead of anything else in either path that reads the home: in the command's install branch
 *    (command.ts:531), before repairMissingInstalledProgram and before the dry run's planInstall, and again in applyInstall
 *    in place of its create, for its other callers. The refusal is CONFLICT, names the path and the mode found, and carries
 *    its fix in the CommandFailure remedy field, as the other refusals in install.ts do (install.ts:351), which the JSON
 *    envelope reports as error.remedy; it never changes the mode itself. For a home <path> found at mode <mode>, four octal
 *    digits, its message is `<path> has mode <mode> and this account can't list it; nothing was changed`, and its remedy is
 *    the word run, a space, chmod 700 <path> in single backticks (a codeSpan, as at :351), then `, then rerun`. Below, M(<mode>)
 *    stands for that message and F for that remedy, both with <path> = <root>/home/.cotal/daemon; the printed lines carry
 *    them in full. So the first line below, in full, is: ROW an empty default home at 0100 | dry run: CONFLICT:
 *    <root>/home/.cotal/daemon has mode 0100 and this account can't list it; nothing was changed | remedy: run
 *    `chmod 700 <root>/home/.cotal/daemon`, then rerun | real install: CONFLICT: <root>/home/.cotal/daemon has mode 0100 and
 *    this account can't list it; nothing was changed | remedy: run `chmod 700 <root>/home/.cotal/daemon`, then rerun |
 *    receipt: absent | mode after the dry run: 100 | mode after the real install: 100. Every row prints `| remedy: ` and
 *    the remedy after each refusal. The 0755 row above, and the 0500 row below, are their controls. For each, the receipt
 *    stays absent and the mode is left as found:
 *      the default home removed and recreated empty at mode 0100 (search without read), then at 0300 (write and search
 *        without read). Printed: `ROW an empty default home at 0100 | dry run: CONFLICT: M(0100) | remedy: F | real install:
 *        CONFLICT: M(0100) | remedy: F | receipt: absent | mode after the dry run: 100 | mode after the real install: 100`,
 *        and the same with 0300 and the mode 300 after both;
 *      the default home at mode 000, which has no search bit either. Observed at 5791a3db on unchanged code: the dry run was
 *        refused in readReceipt (install.ts:347, whose open fails and install-receipt.ts:33 turns into the unreadable-record
 *        CONFLICT), and the real install in resumeSourceEdit (install-source-edit.ts:36, its read at :18) through
 *        resumeInterruptedServiceChange (install.ts:797 in repairMissingInstalledProgram, reached from command.ts:535). Printed
 *        then: `ROW an empty default home at 000 | dry run: CONFLICT: Cotal couldn't read its background service record. |
 *        real install: PERMISSION_DENIED: <root>/home/.cotal/daemon cannot be read by this account (EACCES), so
 *        <root>/home/.cotal/daemon/service-source-edit.json was not read | receipt: absent | mode after the dry run: 0 | mode
 *        after the real install: 0`. Predicted now, with the read step ahead of both: `ROW an empty default home at 000 | dry
 *        run: CONFLICT: M(0000) | remedy: F | real install: CONFLICT: M(0000) | remedy: F | receipt: absent | mode after the
 *        dry run: 0 | mode after the real install: 0`;
 *      a home that is not lost: the default home holding its retained Node, at 0300, with its receipt removed. Observed at
 *        a8032b62 on unchanged code: the dry run refused with CONFLICT and the plan's message, while the real install
 *        hardened the home to 0700 and recovered. Predicted now: `ROW a default home holding its Node at 0300 | dry run:
 *        CONFLICT: M(0300) | remedy: F | real install: CONFLICT: M(0300) | remedy: F | receipt: absent | mode after the dry
 *        run: 300 | mode after the real install: 300`;
 *      a home with an unfinished service change: a fresh default install, then a service-source-edit.json record for a
 *        change to the unit's PATH, published (the unit file holds the new source) but not yet recorded in the receipt, as
 *        an interrupted change leaves it, with the home at 0100. Observed at 7e753d04 on unchanged product code, in a
 *        throwaway copy, and not a prediction: the real install refused with OPERATION_UNKNOWN (`<path> has mode 0100, not
 *        0700`, from the checkDir before the resume's lock) and the dry run with a different CONFLICT; after chmod 700 the
 *        real install resumed the change and completed it. Predicted now: the real install gives the shared refusal before
 *        the change resumes, and the change record, the receipt and the unit file are byte-identical to before (sha256);
 *        after chmod 700 a rerun of the real install answers installed, the change record is gone, and the receipt and the
 *        unit both carry the change's new source, as before this fold. Printed: `ROW a default home at 0100 with an
 *        unfinished service change | real install: CONFLICT: M(0100) | remedy: F | change record, receipt and unit:
 *        unchanged | mode after: 100 | after chmod 700, the real install: installed | change record: gone | receipt and unit:
 *        the change's new source`;
 *    and the positive, in the same cell: the default home removed and recreated empty at 0500 (read and search without
 *    write), which its owner can list. The dry run answers recovered true and leaves it 0500; the real install opens it,
 *    hardens it to 0700 through the descriptor, keeps the same folder, and recovers. Printed: `ROW an empty default home at
 *    0500 | dry run: recovered | real install: recovered | receipt: written | mode after the dry run: 500 | mode after the
 *    real install: 700`;
 *  - the dry run's catch consults the shared as-found classifier and acts on its answer, which the command cannot show, since
 *    recoveredLinuxUnit's catch (install.ts:511) turns every cause into one CONFLICT. A pair, in one cell, through the shipped,
 *    exported renderRecoveredLinuxUnit with { dryRun: true } on the empty default home, the default unit present and its Node
 *    gone; only the mode differs. At 0100 it throws DIR_WRONG_MODE: the error its check raised, rethrown because the
 *    classifier read the home not-listable. At 0755, its control, it returns the rendered unit, with no throw: its check
 *    raises the same DIR_WRONG_MODE, and only the classifier's answer that the home is listable and empty lets the catch
 *    return. So a catch that never consults the classifier fails the 0755 half, and one that consults it but ignores
 *    not-listable fails the 0100 half. Printed: `DIRECT dry run at 0100 throws DIR_WRONG_MODE | at 0755 returns the unit`;
 *  - the classifier itself, listedAsFound, on a 0755 folder, a 0100 folder, a missing path and a regular file in a folder's
 *    place. Printed: `CLASSIFY 0755: listable | 0100: not-listable | missing: absent | file: throws ENOTDIR`;
 *  - the real install's own read and hardening, on Linux, in two exported steps that applyInstall calls in order in place of
 *    the create: readHomeAsFound(state), which lstats the home and classifies it as a directory it can list (with its device
 *    and inode) or absent, refuses a symlink or anything that is not a directory, and refuses a directory it cannot list at
 *    once, with the shared CONFLICT above, before any change; then hardenHomeAsRead(state, read), which for a listable home
 *    opens the path with O_RDONLY | O_DIRECTORY | O_NOFOLLOW, fstats it, refuses with nothing changed if its identity differs
 *    from the read's, and fchmods 0700 on that descriptor. For an absent home it creates the parents as mkSecretDir does and
 *    the leaf without recursion, reading it again on EEXIST; then it opens the leaf the same way, checks its identity against
 *    the lstat taken after the create, and fchmods 0700 on the descriptor, so the umask cannot leave it at another mode. It
 *    returns the identity of the folder it hardened, so the decision compares identity in every case. darwin and win32 keep
 *    mkSecretDir. Each is driven directly, the swap done by the cell between the two steps:
 *      a home read at 0755, then replaced by another directory at 0755 before the hardening: refused, the swapped-in folder's
 *        mode still 755. Printed: `HARDEN swapped directory: refused | its mode: 755`;
 *      a home read at 0755, then replaced by a symlink to a directory at 0755: refused, the target's mode still 755. Printed:
 *        `HARDEN swapped symlink: refused | its target's mode: 755`;
 *      controls, in the same cell: a home at 0755, read and hardened with no swap, is mode 700 through the descriptor; a home
 *        at 0500 is opened and hardened to 0700 the same way, and is the same folder (device and inode) afterwards; a home at
 *        0100 is refused at the read step, its mode still 100; a missing home is created at 0700. Printed: `HARDEN 0755:
 *        hardened to 700 | 0500: hardened to 700, same folder | 0100: refused, mode 100 | missing: created at 700`;
 *      a missing home created with the process umask set to 0277, which would leave a plain create at 0500: it still ends
 *        at 0700. The umask is restored after. Printed: `HARDEN missing under umask 0277: created at 700`;
 *  - the real install's read names the folder it read, with the folder's identity, and the decision compares the identity of
 *    the folder at the path now with the one recorded, so a folder swapped in after the read is not counted lost. Through
 *    the shipped, exported renderRecoveredLinuxUnit with a held read, on the default home at 0700 whose single entry is
 *    service-repair.lock held by this cell through the shipped acquireLock, with its Node gone and the default unit present:
 *    the missing Node raises
 *    ENOENT, which a held read tolerates only for a lost home. A held read whose recorded identity is another directory's
 *    throws ENOENT, rethrown since the home is not lost. Its control, in the same cell: the same lock and folder, with the
 *    folder's own identity, returns the rendered unit. Printed: `HELD read naming another folder throws ENOENT | naming this
 *    folder returns the unit`;
 *  - the exported planInstall(paths, daemonHome) plans as the dry run does, whatever else it is passed: a fake held object
 *    passed as an extra argument is ignored, since only applyInstall's own, unexported plan takes a held read, built from the
 *    lock it took on service-repair.lock. On the default home at 0700 whose single entry is service-repair.lock held by a
 *    live process, its Node gone, a call with a fake held object naming that holder's nonce is refused with CONFLICT and
 *    that message, as the dry run is. Its control, in the same cell: the same folder with a stale lock (the holder gone)
 *    answers recovered true. Printed: `PLAN with a fake held read on a live lock: CONFLICT: the surviving daemon source does
 *    not match this installation's protected unit; nothing was changed | on a stale lock: recovered`.
 *    These are the cell's own lines, eight ROW lines, one CALLS, one DIRECT, one CLASSIFY, four HARDEN, one HELD and one
 *    PLAN, outside the lock-entry rows below, whose count stays 9;
 *  - what the command's read step leaves unreachable from `cotal daemon install`: a home it cannot list never reaches a
 *    plan. The real install's held read loses its listable flag, since its own read step refuses such a home before the
 *    lock, and the identity replaces it. The dry run's not-listable arm in homeLost is kept: setup's planInstall
 *    (setup.ts:390) still reaches it with no read step before it, and so does a home whose mode changes between the
 *    command's read and its plan. The DIRECT and CLASSIFY lines keep covering it;
 *  - the same 0755 shape with an explicit --daemon-home, observed at c66723f2 with the uncommitted change, before this
 *    commit, and not a prediction: an explicit home at 0755 is refused before any plan by unchanged code, target()'s
 *    checkDir at command.ts:101, mapped to PERMISSION_DENIED (guidance.ts:21). Printed then: `ROW an empty home at 0755 |
 *    dry run: PERMISSION_DENIED: <root>/daemon has mode 0755, not 0700 | real install: PERMISSION_DENIED: <root>/daemon has
 *    mode 0755, not 0700 | receipt: absent | mode after: 755`. The suite keeps this row and asserts that line;
 *  - the home's lock entry, each row with the dry run and the real install side by side and the same outcome from each:
 *    recovered in both, with the receipt written, or refused in both, with the receipt absent and the home's entries the
 *    same after both as before. The number of rows is asserted as 9:
 *      a directory at service-repair.lock: the dry run refuses with CONFLICT and that message; the real install refuses
 *        before any plan, at acquireLock (install.ts:396), whose owner read refuses a directory there
 *        (packages/core/src/advisory-lock.ts:160-163) with "advisory lock path <home>/service-repair.lock is unreadable
 *        (EISDIR) - remove the stray file or directory there and retry", which the command reports as OPERATION_UNKNOWN
 *        with that message (implementations/cli/src/command.ts:1403, an error that is not a CommandFailure);
 *      a mode-000 regular file at service-repair.lock: the same, with EACCES;
 *      a regular file at service-repair.lock holding `not json`, which inspectLock reads stale because its content does not
 *        parse (advisory-lock.ts:172-175, :190-199): both answer recovered true, and after the real install
 *        the entry the reclaim removed is gone (the home holds no file with that content);
 *      a symlink at service-repair.lock to such a file outside the home: both answer recovered true, and after the real
 *        install the home holds no symlink there;
 *      a leftover `service-repair.lock.0123456789abcdef.tmp`: both refuse with CONFLICT and that message;
 *      a leftover `service-repair.lock.reclaim`: both refuse with CONFLICT and that message;
 *      a parked `service-startup-recovery.json` in an otherwise emptied home: both refuse with CONFLICT and that message;
 *      a live holder, a child that takes service-repair.lock through the shipped acquireLock and keeps it: the dry run refuses
 *        with CONFLICT and that message, the receipt stays absent, and the home's entries are unchanged. The real install is
 *        not run in this row: it would wait for the lock and refuse at acquireLock's timeout (advisory-lock.ts:359, the
 *        300 s default, and :370, where it throws), with the home unchanged;
 *      a symlink at service-repair.lock to a path that does not exist: the dry run refuses with CONFLICT and that message,
 *        because inspectLock reads a dangling link as absent; the real install refuses at acquireLock (install.ts:396), where
 *        refuseDanglingLink (advisory-lock.ts:340-343, called at :330 when the inspection reads absent) throws "advisory lock
 *        path <home>/service-repair.lock is a symbolic link with an unreadable target - remove the stray link there and
 *        retry", which the command reports as OPERATION_UNKNOWN with that message (command.ts:1403); the link stays a
 *        symlink to the same missing target, and the receipt stays absent;
 *    The codes differ in the directory, mode-000 and dangling-link rows because the dry run reads the home without the lock,
 *    while the real install must take the lock first, and the lock refuses an entry it cannot read before the plan runs.
 *  - startup recovery cannot take the repair lock while another process holds it: a child holds service-repair.lock through
 *    the shipped acquireLock while the shipped withNativeStartupRecoveryReconcile runs on the same home with its receipt in
 *    place. It throws the lock's own refusal, a message starting "the daemon service lock is held by a live process (pid
 *    <child>) and did not release within 5s" (its acquire at startup-recovery.ts:534, the label at :535 and the 5 s wait at
 *    :536). An fs.watch on the home, open for the whole call, counts every event whose filename is
 *    service-startup-recovery.json, and counts 0; no such file exists after the call either; and the receipt is byte for byte
 *    as before. The watch's own control, in the same cell: before the call, a probe file is created and removed in the home,
 *    and the watch reports it before the call starts. Printed: `STARTUP threw=1 parked_events=0 watch_probe_seen=1
 *    parked_after=0 receipt_same=1`;
 *  - the suite ends exit 0 with its last line "lost-home recovery: stock client verifies the same daemon and refuses an
 *    unverified native owner".
 *
 * The rule the install's plan follows. A missing retained service Node copy is tolerated when the daemon home is absent, or,
 * for the install's own plan only, when it holds nothing but its lock:
 *  - the real install reads the home at the plan under the lock it holds (install.ts:422), the last read before its own
 *    writes, the Node copy (:424), the lifetime record daemon.lock in the home through restoreLinuxLifetime (:425) and the
 *    receipt (:426). It counts the home lost only if the folder at the path is the one it read as found before its hardening,
 *    by identity, and its single entry is the service-repair.lock this command holds: inspectLock reads it active with the
 *    held lock's nonce. Anything another process adds to the home after that read is not seen;
 *  - the dry run holds no lock and counts the home lost if it is absent, empty, or its single entry is service-repair.lock
 *    and inspectLock reads it stale. A lock it reads active is held by a live process, so the real install could not take
 *    it, and it is refused; so are an entry inspectLock reads absent and an inspectLock that throws. For a home it counts
 *    lost, the dry run answers as the real install would after its hardening: a home whose only fault is its mode, which
 *    checkDir refuses as DIR_WRONG_MODE after it has checked for a symlink, the type and the owner (endpoint.ts:273-277), is
 *    tolerated as the missing copy is, since the real install's hardening sets that mode to 0700 before its plan. A symlink, a
 *    home that is not a directory, or the wrong owner still refuses;
 *  - any other entry, in either, is state, and the plan refuses with CONFLICT. The other callers of the same recovery keep the
 *    older rule, tolerating the missing copy only while the home is absent: the receipt repair that Repair plans and
 *    restores, the lifetime repair's receipt read, and a recorded unit read with recovery.
 * A parked receipt and that read, a source reading not exercised here. Startup recovery creates
 * service-startup-recovery.json at one place, startup-recovery.ts:547, `renameSync(receipt, parked)`, under
 * service-repair.lock taken at :534. Its two put-backs, :474 and :571, only rename an existing parked file back to the
 * receipt. The real install holds that lock from before :422 to after :426, so at :422 a parked receipt is either in the
 * home, where it is an entry and is refused, or does not exist.
 * Not run here: a FIFO at the lock path.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { lostHomeNativeFixture } from "./fixtures/daemon-lost-home.js";
import { acquireLock, inspectLock } from "@cotal-ai/core";
import { hardenHomeAsRead, listedAsFound, readHomeAsFound, renderRecoveredLinuxUnit } from "../daemon/install-service-node.js";
import { refreshedDaemonPath } from "../daemon/install.js";
import { sourceEditFile } from "../daemon/install-source-edit.js";

if (process.platform !== "linux") skipSuite("daemon lost-home recovery requires Linux");
const root = mkdtempSync(join(tmpdir(), "lost-home-"));
const runtime = mkdtempSync("/tmp/cotal-rt-");
const home = join(root, "daemon");
const receipt = join(home, "service-unit.json");
const native = lostHomeNativeFixture(root, home, join(root, "home"));
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const env = { ...native.env, HOME: join(root, "home"), USER: process.env.USER, LOGNAME: process.env.LOGNAME, COTAL_HOME: join(root, "home", ".cotal"), XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, "state"), DO_NOT_TRACK: "1" };
const args = (op: string) => [cli, "daemon", op, "--daemon-home", home];

function call(op: string, ...flags: string[]) {
  const child = spawnSync(process.execPath, [...args(op), "--json", ...flags], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
  assert.ok(child.stdout, child.stderr || child.error?.message);
  return JSON.parse(child.stdout) as { result?: { state?: string; recovered?: boolean; pid?: number; startedAt?: string }; error?: { code: string; message?: string; remedy?: string; cause?: { code: string } } };
}

function desktop(request: Record<string, unknown>) {
  const child = spawnSync(process.execPath, args("desktop"), { env, cwd: root, encoding: "utf8", input: `${JSON.stringify(request)}\n`, timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { ok?: boolean; result?: { digest?: string; steps?: { step: string; outcome?: string; changed?: string; failed?: string }[] } };
}

let daemon: ChildProcess | undefined;
try {
  for (const dir of [home, env.HOME, env.COTAL_HOME, env.XDG_STATE_HOME]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  assert.equal(call("install").result?.state, "installed");
  daemon = spawn(process.execPath, args("serve"), { env, cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  let incumbent = call("status");
  for (let attempt = 0; incumbent.result?.pid === undefined && attempt < 20; attempt++) {
    await delay(250);
    incumbent = call("status");
  }
  assert.equal(incumbent.result?.pid, daemon.pid, JSON.stringify(incumbent));
  assert.ok(incumbent.result?.startedAt);
  native.running(daemon.pid!, undefined, 0);
  const before = readFileSync(native.calls, "utf8").length;
  // A home that held state before the command, missing only its retained service Node copy and its receipt: both are refused.
  rmSync(join(home, "service-node"), { recursive: true });
  rmSync(receipt);
  assert.ok(readdirSync(home).length > 0, "the home still holds state");
  const keptDry = call("install", "--dry-run"), kept = call("install");
  const conflict = "the surviving daemon source does not match this installation's protected unit; nothing was changed";
  assert.equal(keptDry.error?.code, "CONFLICT", JSON.stringify(keptDry));
  assert.equal(keptDry.error?.message, conflict);
  assert.equal(kept.error?.code, "CONFLICT", JSON.stringify(kept));
  assert.equal(kept.error?.message, conflict);
  assert.equal(existsSync(receipt), false);
  // The control: the whole home removed, which the dry run and the real install both recover.
  rmSync(home, { recursive: true });
  assert.equal(call("install", "--dry-run").result?.recovered, true);
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));
  // The home emptied, so the folder stays and holds nothing: both recover. Its control adds one unrelated file: both refuse.
  // A mode-000 entry is made removable first; a symlink is removed as itself.
  const empty = () => {
    for (const entry of readdirSync(home)) {
      const path = join(home, entry), stat = lstatSync(path);
      if (stat.isFile()) chmodSync(path, 0o600);
      rmSync(path, { recursive: true });
    }
  };
  empty();
  writeFileSync(join(home, "kept.txt"), "state\n");
  const heldDry = call("install", "--dry-run"), held = call("install");
  assert.equal(heldDry.error?.code, "CONFLICT", JSON.stringify(heldDry));
  assert.equal(heldDry.error?.message, conflict);
  assert.equal(held.error?.code, "CONFLICT", JSON.stringify(held));
  assert.equal(held.error?.message, conflict);
  assert.equal(existsSync(receipt), false);
  empty();
  assert.deepEqual(readdirSync(home), [], "the home is empty");
  assert.equal(call("install", "--dry-run").result?.recovered, true);
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));
  const said = (r: ReturnType<typeof call>) => r.result?.recovered === true ? "recovered" : `${r.error?.code}: ${r.error?.message}`;
  const modeOf = (dir: string) => (lstatSync(dir).mode & 0o777).toString(8);
  // An explicit --daemon-home at 0755, kept as observed: the command's own directory check refuses it before any plan.
  {
    empty();
    chmodSync(home, 0o755);
    const dry = call("install", "--dry-run"), real = call("install");
    const line = `ROW an empty home at 0755 | dry run: ${said(dry)} | real install: ${said(real)} | receipt: ${existsSync(receipt) ? "written" : "absent"} | mode after: ${modeOf(home)}`;
    console.log(`  ${line}`);
    const refused = `PERMISSION_DENIED: ${home} has mode 0755, not 0700`;
    assert.equal(line, `ROW an empty home at 0755 | dry run: ${refused} | real install: ${refused} | receipt: absent | mode after: 755`);
    chmodSync(home, 0o700);
    assert.equal(call("install").result?.recovered, true);
    assert.ok(existsSync(receipt));
  }
  /** A child that takes service-repair.lock through the shipped acquireLock and keeps it until its stdin ends. */
  const holdLock = async (path?: string) => {
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireLock } from "@cotal-ai/core";
const held = acquireLock(process.argv[1]); process.stdout.write("held\\n"); process.stdin.resume(); process.stdin.on("end", () => { held.release(); process.exit(0); });`, path ?? lockPath],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => { holder.stdout!.once("data", () => resolve()); holder.once("exit", code => reject(new Error(`the lock holder exited ${code}`))); });
    return { pid: holder.pid!, release: async () => { holder.stdin!.end(); await once(holder, "exit"); },
      kill: async () => { holder.kill("SIGKILL"); await once(holder, "exit"); } };
  };
  // The home's lock entry: the dry run and the real install side by side, the same outcome from each.
  const lockPath = join(home, "service-repair.lock");
  const outside = join(root, "garbled");
  writeFileSync(outside, "not json\n");
  const missing = join(root, "no-such-lock-target");
  const unreadable = (code: string) => `advisory lock path ${lockPath} is unreadable (${code}) - remove the stray file or directory there and retry`;
  // `lockRefusal`: the real install refuses at taking the lock, before any plan, with the lock's own message.
  const rows: { name: string; make: () => void; recovers: boolean; lockRefusal?: string; after?: () => void }[] = [
    { name: "a directory at the lock", make: () => mkdirSync(lockPath), recovers: false, lockRefusal: unreadable("EISDIR") },
    { name: "a mode-000 file at the lock", make: () => { writeFileSync(lockPath, "x"); chmodSync(lockPath, 0); }, recovers: false, lockRefusal: unreadable("EACCES") },
    { name: "a garbled file at the lock", make: () => writeFileSync(lockPath, "not json\n"), recovers: true,
      after: () => assert.ok(readdirSync(home).every(entry => !existsSync(join(home, entry)) || lstatSync(join(home, entry)).isDirectory()
        || readFileSync(join(home, entry), "utf8") !== "not json\n"), "the reclaimed garbled entry is gone") },
    { name: "a symlink at the lock to a garbled file", make: () => symlinkSync(outside, lockPath), recovers: true,
      after: () => assert.equal(lstatSync(lockPath, { throwIfNoEntry: false })?.isSymbolicLink() ?? false, false, "no symlink is left at the lock") },
    { name: "a .tmp leftover", make: () => writeFileSync(join(home, "service-repair.lock.0123456789abcdef.tmp"), "x"), recovers: false },
    { name: "a .reclaim leftover", make: () => writeFileSync(join(home, "service-repair.lock.reclaim"), "x"), recovers: false },
    { name: "a parked startup receipt", make: () => writeFileSync(join(home, "service-startup-recovery.json"), "{}\n"), recovers: false },
    { name: "a dangling link at the lock", make: () => symlinkSync(missing, lockPath), recovers: false,
      lockRefusal: `advisory lock path ${lockPath} is a symbolic link with an unreadable target - remove the stray link there and retry`,
      after: () => assert.equal(readlinkSync(lockPath), missing, "the link stays a symlink to the same missing target") },
  ];
  const answer = (r: ReturnType<typeof call>) => r.result?.recovered === true ? "recovered" : `${r.error?.code}: ${r.error?.message}`;
  for (const row of rows) {
    empty();
    row.make();
    const entries = readdirSync(home).sort();
    const dry = call("install", "--dry-run"), real = call("install");
    console.log(`  ROW ${row.name} | dry run: ${answer(dry)} | real install: ${answer(real)} | receipt: ${existsSync(receipt) ? "written" : "absent"}`);
    if (row.recovers) {
      assert.equal(dry.result?.recovered, true, `${row.name}, dry run: ${JSON.stringify(dry)}`);
      assert.equal(real.result?.recovered, true, `${row.name}, real install: ${JSON.stringify(real)}`);
      assert.ok(existsSync(receipt), `${row.name}: the receipt is written`);
      row.after?.();
    } else {
      assert.equal(dry.error?.code, "CONFLICT", `${row.name}, dry run: ${JSON.stringify(dry)}`);
      assert.equal(dry.error?.message, conflict, `${row.name}, dry run`);
      assert.equal(real.error?.code, row.lockRefusal ? "OPERATION_UNKNOWN" : "CONFLICT", `${row.name}, real install: ${JSON.stringify(real)}`);
      assert.equal(real.error?.message, row.lockRefusal ?? conflict, `${row.name}, real install`);
      assert.equal(existsSync(receipt), false, `${row.name}: the receipt stays absent`);
      assert.deepEqual(readdirSync(home).sort(), entries, `${row.name}: the home's entries are unchanged`);
      row.after?.();
    }
  }
  // The row outside the table, a live holder: the dry run alone, since the real install would wait out acquireLock's 300 s default.
  {
    empty();
    const holder = await holdLock();
    try {
      const entries = readdirSync(home).sort();
      const dry = call("install", "--dry-run");
      console.log(`  ROW a live holder | dry run: ${answer(dry)} | real install: not run | receipt: ${existsSync(receipt) ? "written" : "absent"}`);
      assert.equal(dry.error?.code, "CONFLICT", `a live holder, dry run: ${JSON.stringify(dry)}`);
      assert.equal(dry.error?.message, conflict, "a live holder, dry run");
      assert.equal(existsSync(receipt), false, "a live holder: the receipt stays absent");
      assert.deepEqual(readdirSync(home).sort(), entries, "a live holder: the home's entries are unchanged");
    } finally { await holder.release(); }
  }
  assert.equal(rows.length + 1, 9, "nine lock-entry rows");
  empty();
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));

  // Startup recovery cannot take the repair lock while another process holds it: it throws the lock's own refusal, the home's
  // watcher reports no parked receipt during the call, and the receipt is left as it was.
  {
    const before = readFileSync(receipt);
    const parked = join(home, "service-startup-recovery.json");
    const holder = await holdLock();
    // Every event the home's watcher reports for the parked name, for the whole call; the probe is the watcher's own control.
    let parkedEvents = 0, probeSeen = 0;
    const probe = "watch-probe";
    const watcher = watch(home, (_event, name) => {
      if (name === "service-startup-recovery.json") parkedEvents++;
      if (name === probe) probeSeen = 1;
    });
    try {
      writeFileSync(join(home, probe), "");
      rmSync(join(home, probe));
      for (let i = 0; i < 100 && probeSeen === 0; i++) await delay(20);
      const reconcile = spawn(process.execPath, ["--input-type=module", "-e", `import { withNativeStartupRecoveryReconcile } from ${JSON.stringify(new URL("../dist/daemon/startup-recovery.js", import.meta.url).href)};
try { await withNativeStartupRecoveryReconcile(async () => "ran", { stateDir: process.argv[1], env: { COTAL_DAEMON_NATIVE_SERVICE: "1" } }); process.stdout.write("ran"); }
catch (error) { process.stdout.write(JSON.stringify(error instanceof Error ? error.message : String(error))); }`, home], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      reconcile.stdout!.on("data", (chunk: Buffer) => { out += chunk; });
      await once(reconcile, "exit");
      // Let the watcher deliver any event still queued from the call.
      await delay(200);
      const message = JSON.parse(out) as string;
      const expected = `the daemon service lock is held by a live process (pid ${holder.pid}) and did not release within 5s`;
      console.log(`  STARTUP threw=${message.startsWith(expected) ? 1 : 0} parked_events=${parkedEvents} watch_probe_seen=${probeSeen} parked_after=${existsSync(parked) ? 1 : 0} receipt_same=${readFileSync(receipt).equals(before) ? 1 : 0}`);
      assert.ok(message.startsWith(expected), `startup recovery throws the lock's own refusal: ${message}`);
      assert.equal(probeSeen, 1, "the watcher reported the probe file before the call");
      assert.equal(parkedEvents, 0, "the watcher reported no parked receipt during the call");
    } finally { watcher.close(); await holder.release(); }
    assert.equal(existsSync(parked), false, "no parked receipt exists afterwards");
    assert.ok(readFileSync(receipt).equals(before), "the receipt is byte for byte as before");
  }

  const restored = call("status");
  assert.equal(restored.result?.pid, daemon.pid, `restored service status: ${JSON.stringify(restored)}`);
  assert.equal(restored.result?.startedAt, incumbent.result.startedAt);
  rmSync(join(home, "daemon.lock"));
  const plan = desktop({ op: "repair-plan" });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.result?.steps?.map(({ step, outcome }) => ({ step, outcome })), [{ step: "service-owner", outcome: "fix" }]);
  const repaired = desktop({ op: "repair-apply", digest: plan.result?.digest, consent: [] });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.result?.steps?.[0]?.changed, "The running background service's record was restored.", JSON.stringify(repaired));
  assert.equal(call("status").result?.pid, daemon.pid);
  rmSync(home, { recursive: true });
  native.running(daemon.pid!, "!/unexpected-directory");
  const overridden = call("install");
  assert.equal(overridden.error?.cause?.code, "LIFETIME_RESTORE_UNAVAILABLE", JSON.stringify(overridden));
  assert.equal(existsSync(receipt), false);
  native.running(daemon.pid!, undefined, process.pid);
  const mismatchedExec = call("install");
  assert.equal(mismatchedExec.error?.cause?.code, "LIFETIME_RESTORE_UNAVAILABLE", JSON.stringify(mismatchedExec));
  assert.equal(existsSync(receipt), false);
  native.running(process.pid, undefined, 0);
  const refused = call("install");
  assert.equal(refused.error?.code, "TARGET_UNAVAILABLE", JSON.stringify(refused));
  assert.equal(existsSync(receipt), false);
  assert.equal(daemon.exitCode, null, "the incumbent is left running when native identity cannot be verified");
  assert.doesNotMatch(readFileSync(native.calls, "utf8").slice(before), /"operation":"(?:start|stop|restart|enable|disable|daemon-reload)"/);
  // After the check above, which covers every recovery before it: the default install this cell begins with is a fresh install,
  // which reloads, enables and starts its own unit.
  // The default daemon home, with calls that pass no --daemon-home: an emptied home at 0755 recovers in both, and the real
  // install's hardening leaves it 0700. Its control holds one unrelated file: both refuse.
  {
    const defaultHome = join(env.COTAL_HOME, "daemon");
    const defaultReceipt = join(defaultHome, "service-unit.json");
    const callDefault = (op: string, ...flags: string[]) => {
      const child = spawnSync(process.execPath, [cli, "daemon", op, "--json", ...flags], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.ok(child.stdout, child.stderr || child.error?.message);
      return JSON.parse(child.stdout) as ReturnType<typeof call>;
    };
    native.defaultUnit(true);
    // The calls log's length at the cell's start and after its fresh install: the install's own calls, then the recovery's.
    const startClass = /"operation":"(?:start|stop|restart|enable|disable|daemon-reload)"/;
    const atStart = readFileSync(native.calls, "utf8").length;
    try {
      const installed = callDefault("install");
      assert.equal(installed.result?.state, "installed", `the default install: ${JSON.stringify(installed)}`);
      assert.ok(existsSync(join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName)), "the default unit is written");
      assert.ok(readdirSync(join(defaultHome, "service-node")).length > 0, "the default install retains its Node");
      const afterInstall = readFileSync(native.calls, "utf8").length;
      const reset = (withState: boolean) => {
        rmSync(defaultHome, { recursive: true });
        mkdirSync(defaultHome, { mode: 0o755 });
        chmodSync(defaultHome, 0o755);
        if (withState) writeFileSync(join(defaultHome, "kept.txt"), "state\n");
      };
      reset(false);
      const dry = callDefault("install", "--dry-run");
      const afterDry = modeOf(defaultHome);
      const real = callDefault("install");
      console.log(`  ROW an empty default home at 0755 | dry run: ${said(dry)} | real install: ${said(real)} | receipt: ${existsSync(defaultReceipt) ? "written" : "absent"} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`);
      assert.equal(dry.result?.recovered, true, `an empty default home at 0755, dry run: ${JSON.stringify(dry)}`);
      assert.equal(real.result?.recovered, true, `an empty default home at 0755, real install: ${JSON.stringify(real)}`);
      assert.ok(existsSync(defaultReceipt), "an empty default home at 0755: the receipt is written");
      assert.equal(afterDry, "755", "the dry run leaves the mode");
      assert.equal(modeOf(defaultHome), "700", "the real install leaves the home 0700");
      reset(true);
      const keptDry = callDefault("install", "--dry-run");
      const keptAfterDry = modeOf(defaultHome);
      const keptReal = callDefault("install");
      console.log(`  ROW a default home at 0755 holding kept.txt | dry run: ${said(keptDry)} | real install: ${said(keptReal)} | receipt: ${existsSync(defaultReceipt) ? "written" : "absent"} | mode after the dry run: ${keptAfterDry} | mode after the real install: ${modeOf(defaultHome)}`);
      for (const [which, answer] of [["dry run", keptDry], ["real install", keptReal]] as const) {
        assert.equal(answer.error?.code, "CONFLICT", `a default home at 0755 holding kept.txt, ${which}: ${JSON.stringify(answer)}`);
        assert.equal(answer.error?.message, conflict, `a default home at 0755 holding kept.txt, ${which}`);
      }
      assert.equal(existsSync(defaultReceipt), false, "a default home at 0755 holding kept.txt: the receipt stays absent");
      assert.equal(keptAfterDry, "755", "the dry run leaves the mode");
      assert.equal(modeOf(defaultHome), "700", "the real install's hardening leaves the home 0700");
      // A home its owner cannot list as found: both paths give the same refusal, with its remedy, and leave the mode. The
      // 0755 row above and the 0500 row below are their controls.
      const atMode = (mode: number) => {
        rmSync(defaultHome, { recursive: true, force: true });
        mkdirSync(defaultHome, { mode: 0o700 });
        chmodSync(defaultHome, mode);
      };
      const unlistable = (mode: string) => `CONFLICT: ${defaultHome} has mode ${mode} and this account can't list it; nothing was changed | remedy: run \`chmod 700 ${defaultHome}\`, then rerun`;
      const refusal = (r: ReturnType<typeof call>) => r.result?.recovered === true ? "recovered"
        : `${r.error?.code}: ${r.error?.message}${r.error?.remedy === undefined ? "" : ` | remedy: ${r.error.remedy}`}`;
      const receiptNow = () => existsSync(defaultReceipt) ? "written" : "absent";
      for (const [mode, name, shown] of [[0o100, "0100", "100"], [0o300, "0300", "300"], [0o000, "000", "0"]] as const) {
        atMode(mode);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW an empty default home at ${name} | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        const four = mode.toString(8).padStart(4, "0");
        assert.equal(line, `ROW an empty default home at ${name} | dry run: ${unlistable(four)} | real install: ${unlistable(four)} | receipt: absent | mode after the dry run: ${shown} | mode after the real install: ${shown}`);
        chmodSync(defaultHome, 0o700);
      }
      // A home that is not lost and that its owner cannot list: its Node retained, its receipt removed, at 0300.
      {
        rmSync(defaultHome, { recursive: true, force: true });
        assert.equal(callDefault("install").result?.recovered, true, "the default home is recovered before the row");
        assert.ok(readdirSync(join(defaultHome, "service-node")).length > 0, "the recovered home holds its Node");
        rmSync(defaultReceipt);
        chmodSync(defaultHome, 0o300);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW a default home holding its Node at 0300 | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        chmodSync(defaultHome, 0o700);
        assert.equal(line, `ROW a default home holding its Node at 0300 | dry run: ${unlistable("0300")} | real install: ${unlistable("0300")} | receipt: absent | mode after the dry run: 300 | mode after the real install: 300`);
      }
      // The positive: an empty home at 0500, which its owner can list, is hardened through its descriptor and recovered.
      {
        atMode(0o500);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW an empty default home at 0500 | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        assert.equal(line, "ROW an empty default home at 0500 | dry run: recovered | real install: recovered | receipt: written | mode after the dry run: 500 | mode after the real install: 700");
      }
      // The dry run's catch consults the classifier and acts on it: the exported renderRecoveredLinuxUnit on the empty default
      // home, its Node gone, at 0100 and at its control 0755; only the mode differs.
      {
        const unitPath = join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName);
        const unit = { rendered: "the unit" };
        const direct = (mode: number) => {
          atMode(mode);
          try {
            const answer = renderRecoveredLinuxUnit(defaultHome, unitPath, () => unit, { dryRun: true });
            return answer === unit ? "returns the unit" : "returns something else";
          } catch (error) { return `throws ${String((error as NodeJS.ErrnoException).code)}`; }
          finally { chmodSync(defaultHome, 0o700); }
        };
        const unlistable = direct(0o100), listable = direct(0o755);
        console.log(`  DIRECT dry run at 0100 ${unlistable} | at 0755 ${listable}`);
        assert.equal(unlistable, "throws DIR_WRONG_MODE", "at 0100 the classifier reads the home not-listable, and the catch rethrows the mode refusal");
        assert.equal(listable, "returns the unit", "at 0755 the classifier reads the home listable and empty, and only that lets the catch return");
      }
      // The classifier on its four kinds of path.
      {
        const probe = join(root, "classify");
        rmSync(probe, { recursive: true, force: true });
        const at = (mode: number) => { mkdirSync(probe, { recursive: true }); chmodSync(probe, mode); return probe; };
        const listable = listedAsFound(at(0o755));
        chmodSync(probe, 0o700);
        const unlistable = listedAsFound(at(0o100));
        chmodSync(probe, 0o700);
        rmSync(probe, { recursive: true });
        const missing = listedAsFound(probe);
        writeFileSync(probe, "a file\n");
        let file = "nothing";
        try { file = listedAsFound(probe); } catch (error) { file = `throws ${(error as NodeJS.ErrnoException).code}`; }
        rmSync(probe);
        console.log(`  CLASSIFY 0755: ${listable} | 0100: ${unlistable} | missing: ${missing} | file: ${file}`);
        assert.deepEqual([listable, unlistable, missing, file], ["listable", "not-listable", "absent", "throws ENOTDIR"]);
      }
      // The real install's two steps, driven directly: a swap between the read and the hardening is refused with the swapped-in
      // folder unchanged, and the controls are hardened, refused at the read, or created.
      {
        const probe = join(root, "harden"), aside = join(root, "harden-aside"), target = join(root, "harden-target");
        const at = (mode: number) => { rmSync(probe, { recursive: true, force: true }); mkdirSync(probe); chmodSync(probe, mode); };
        const outcome = (run: () => unknown) => {
          try { run(); return "returned"; }
          catch (error) { return (error as { code?: string }).code === "CONFLICT" ? "refused" : `throws ${(error as { code?: string }).code}`; }
        };
        at(0o755);
        const readDir = readHomeAsFound(probe);
        renameSync(probe, aside);
        mkdirSync(probe);
        chmodSync(probe, 0o755);
        const swappedDir = outcome(() => hardenHomeAsRead(probe, readDir));
        console.log(`  HARDEN swapped directory: ${swappedDir} | its mode: ${modeOf(probe)}`);
        assert.equal(`${swappedDir} | ${modeOf(probe)}`, "refused | 755", "a directory swapped in after the read is refused, and its mode is unchanged");
        rmSync(aside, { recursive: true });
        at(0o755);
        const readLink = readHomeAsFound(probe);
        rmSync(probe, { recursive: true });
        mkdirSync(target);
        chmodSync(target, 0o755);
        symlinkSync(target, probe);
        const swappedLink = outcome(() => hardenHomeAsRead(probe, readLink));
        console.log(`  HARDEN swapped symlink: ${swappedLink} | its target's mode: ${modeOf(target)}`);
        assert.equal(`${swappedLink} | ${modeOf(target)}`, "refused | 755", "a symlink swapped in after the read is refused, and its target's mode is unchanged");
        rmSync(probe);
        rmSync(target, { recursive: true });
        at(0o755);
        hardenHomeAsRead(probe, readHomeAsFound(probe));
        const open755 = modeOf(probe);
        at(0o500);
        const before500 = lstatSync(probe, { bigint: true });
        hardenHomeAsRead(probe, readHomeAsFound(probe));
        const after500 = lstatSync(probe, { bigint: true });
        const same500 = after500.dev === before500.dev && after500.ino === before500.ino ? "same folder" : "another folder";
        const open500 = modeOf(probe);
        at(0o100);
        const refused100 = outcome(() => readHomeAsFound(probe));
        const mode100 = modeOf(probe);
        chmodSync(probe, 0o700);
        rmSync(probe, { recursive: true });
        hardenHomeAsRead(probe, readHomeAsFound(probe));
        const created = modeOf(probe);
        rmSync(probe, { recursive: true });
        const controls = `HARDEN 0755: hardened to ${open755} | 0500: hardened to ${open500}, ${same500} | 0100: ${refused100}, mode ${mode100} | missing: created at ${created}`;
        console.log(`  ${controls}`);
        assert.equal(controls, "HARDEN 0755: hardened to 700 | 0500: hardened to 700, same folder | 0100: refused, mode 100 | missing: created at 700");
        const previous = process.umask(0o277);
        let underUmask = "unset";
        try { hardenHomeAsRead(probe, readHomeAsFound(probe)); underUmask = modeOf(probe); }
        finally { process.umask(previous); }
        rmSync(probe, { recursive: true });
        console.log(`  HARDEN missing under umask 0277: created at ${underUmask}`);
        assert.equal(underUmask, "700", "a home created under a 0277 umask still ends at 0700");
      }
      // The decision compares the identity again: a held read naming another folder is not lost; naming this one, it is.
      {
        const unitPath = join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName);
        const unit = { rendered: "the unit" };
        atMode(0o700);
        const held = acquireLock(join(defaultHome, "service-repair.lock"));
        try {
          const identity = (path: string) => { const st = lstatSync(path, { bigint: true }); return { dev: st.dev, ino: st.ino }; };
          const direct = (path: string) => {
            try { return renderRecoveredLinuxUnit(defaultHome, unitPath, () => unit, { held, identity: identity(path) }) === unit ? "returns the unit" : "returns something else"; }
            catch (error) { return `throws ${String((error as NodeJS.ErrnoException).code)}`; }
          };
          const other = direct(root), own = direct(defaultHome);
          console.log(`  HELD read naming another folder ${other} | naming this folder ${own}`);
          assert.equal(other, "throws ENOENT", "a held read naming another folder is not lost, and the missing Node is rethrown");
          assert.equal(own, "returns the unit", "a held read naming this folder, its single entry the held lock, is lost");
        } finally { held.release(); }
      }
      // The exported planInstall plans as the dry run does, whatever else it is passed: a fake held read naming a live
      // holder's nonce is refused, and the same folder with a stale lock recovers.
      {
        atMode(0o700);
        const defaultLock = join(defaultHome, "service-repair.lock");
        // A script file, not -e, with argv[1] pointed at the CLI entry, since the plan renders the unit from both.
        const planScript = join(fileURLToPath(new URL("..", import.meta.url)), `.lost-home-plan-${process.pid}.mjs`);
        writeFileSync(planScript, `import { lstatSync } from "node:fs";
import { inspectLock } from "@cotal-ai/core";
import { planInstall } from ${JSON.stringify(new URL("../dist/daemon/install.js", import.meta.url).href)};
import { daemonPaths } from ${JSON.stringify(new URL("../dist/daemon/endpoint.js", import.meta.url).href)};
const lockPath = process.argv[2];
process.argv[1] = process.argv[3];
const paths = daemonPaths();
const lock = inspectLock(lockPath);
const st = lstatSync(paths.state, { bigint: true });
const fake = { held: { nonce: lock.state === "active" ? lock.owner.nonce : "none", release() {} }, listable: true, identity: { dev: st.dev, ino: st.ino } };
try { const p = planInstall(paths, undefined, fake); process.stdout.write(JSON.stringify({ recovered: p.recovered === true })); }
catch (error) { process.stdout.write(JSON.stringify({ code: error.code, message: error.message })); }
`);
        const plan = () => {
          const child = spawnSync(process.execPath, [planScript, defaultLock, cli],
            { env, cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 20_000 });
          assert.ok(child.stdout, child.stderr);
          const answer = JSON.parse(child.stdout) as { recovered?: boolean; code?: string; message?: string };
          return answer.recovered ? "recovered" : `${answer.code}: ${answer.message}`;
        };
        const holder = await holdLock(defaultLock);
        let live = "unset", stale = "unset";
        try {
          try { live = plan(); } finally { await holder.kill(); }
          assert.deepEqual(readdirSync(defaultHome), ["service-repair.lock"], "the killed holder leaves its lock behind");
          assert.equal(inspectLock(defaultLock).state, "stale", "the lock is stale once its holder is gone");
          stale = plan();
        } finally { rmSync(planScript, { force: true }); }
        console.log(`  PLAN with a fake held read on a live lock: ${live} | on a stale lock: ${stale}`);
        assert.equal(live, `CONFLICT: ${conflict}`, "a fake held read naming the live holder is ignored, and the plan refuses as the dry run does");
        assert.equal(stale, "recovered", "the same folder with a stale lock is recovered");
      }
      // An unfinished service change in a home its owner cannot list is refused before it resumes, with nothing changed;
      // after chmod 700 a rerun resumes and completes it.
      {
        rmSync(defaultHome, { recursive: true, force: true });
        assert.equal(callDefault("install").result?.recovered, true, "the default home is recovered before the row");
        const recorded = JSON.parse(readFileSync(defaultReceipt, "utf8")) as { unitPath: string };
        const previousSource = readFileSync(recorded.unitPath, "utf8");
        const nextSource = refreshedDaemonPath("systemd-user", previousSource, "/opt/cotal-lost-home/bin:/usr/bin:/bin")!;
        assert.notEqual(nextSource, previousSource, "the change edits the unit's PATH");
        const editFile = sourceEditFile(defaultHome);
        writeFileSync(editFile, JSON.stringify({ v: 1, receipt: recorded, previousSource, nextSource }), { mode: 0o600 });
        writeFileSync(recorded.unitPath, nextSource);
        const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
        const files = () => [editFile, defaultReceipt, recorded.unitPath].map(file => digest(readFileSync(file))).join(" ");
        const before = files();
        chmodSync(defaultHome, 0o100);
        const real = callDefault("install");
        const modeAfter = modeOf(defaultHome);
        chmodSync(defaultHome, 0o700);
        const unchanged = files() === before ? "unchanged" : "changed";
        const rerun = callDefault("install");
        const finished = JSON.parse(readFileSync(defaultReceipt, "utf8")) as { unitSha256: string };
        const carried = finished.unitSha256 === digest(nextSource) && readFileSync(recorded.unitPath, "utf8") === nextSource ? "the change's new source" : "another source";
        const line = `ROW a default home at 0100 with an unfinished service change | real install: ${refusal(real)} | change record, receipt and unit: ${unchanged} | mode after: ${modeAfter} | after chmod 700, the real install: ${rerun.result?.state ?? refusal(rerun)} | change record: ${existsSync(editFile) ? "present" : "gone"} | receipt and unit: ${carried}`;
        console.log(`  ${line}`);
        assert.equal(line, `ROW a default home at 0100 with an unfinished service change | real install: ${unlistable("0100")} | change record, receipt and unit: unchanged | mode after: 100 | after chmod 700, the real install: installed | change record: gone | receipt and unit: the change's new source`);
      }
      const log = readFileSync(native.calls, "utf8");
      const installCalls = log.slice(atStart, afterInstall), recoveryCalls = log.slice(afterInstall);
      console.log(`  CALLS default install: ${startClass.test(installCalls) ? "start-class present" : "none"} | default recovery: ${startClass.test(recoveryCalls) ? "start-class present" : "none"}`);
      assert.match(installCalls, startClass, "the fresh default install's own calls include a start-class operation");
      assert.doesNotMatch(recoveryCalls, startClass, "the default-home recovery makes no start-class native call");
    } finally {
      native.defaultUnit(false);
      rmSync(defaultHome, { recursive: true, force: true });
      rmSync(join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName), { force: true });
    }
  }

  console.log("lost-home recovery: stock client verifies the same daemon and refuses an unverified native owner");
} finally {
  if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) await killAndAwaitExit(daemon, "SIGTERM");
  rmSync(root, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}
