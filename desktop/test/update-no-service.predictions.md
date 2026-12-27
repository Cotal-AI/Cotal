# Predictions: an applied update on a computer with no background service

Written before the change, against the fix as designed. Nothing here has been run at main. Each cell asserts its row count
exactly and 0 wrong, and drives the shipped code.

The fix: the desktop bridge marks a status read that finds no service receipt with `detail: { installed: false }`; the
window reads that mark, after an applied update and outside its own setup or action, as the update verified, and starts
no restart wait. A missing `installed` stays as today.

## Cell A: the bridge (`bin/smoke/daemon-desktop-no-service.smoke.ts`, 4 rows)

`runDesktopBridge` in process, each row with its own empty daemon state folder and runtime folder, so no daemon answers
and every read is refused with `NOT_RUNNING`.

| Row | Setup | Expected |
| --- | --- | --- |
| A1 `status_no_receipt` | `status`, no `service-unit.json` | `NOT_RUNNING`, `detail` exactly `{ installed: false }`, message "The background service is not running on this computer. Choose Start service to set it up and start it." |
| A2 `status_receipt` (control) | `status`, a valid `service-unit.json`; then the same with the person's stop record | first `detail` exactly `{ installed: true }`; second exactly `{ installed: true, stopped: "by-you" }` |
| A3 `target_unresolved` (control) | `status`, `resolveTarget` throws a `NOT_RUNNING` endpoint refusal | `NOT_RUNNING`, no `detail` |
| A4 `name_no_receipt` (control) | `name` (not a status read), no `service-unit.json` | `NOT_RUNNING`, no `detail` |

The existing assertion in `bin/smoke/daemon-desktop-install.smoke.ts` that a service not set up carries no `installed`
mark changes to `{ installed: false }`, since that read is a status read with no receipt.

## Cell B: the window (`desktop/test/onboarding.test.ts`, through `app()`, 5 rows)

Platform `linux`, app version 0.214.1. Rows 1 to 3 and 5 carry the receipt
`{ schema: 1, from: "0.214.0", target: "0.214.1", phase: "installed", reopen: false }`. Every status read is refused with
`NOT_RUNNING` carrying the row's `detail`. "Past 30 s" is the harness clock advanced 31 s, then one poll.

| Row | Detail | Expected |
| --- | --- | --- |
| B1 `no_service` | `{ installed: false }` | the applied-update line reads "Updated to Cotal 0.214.1."; the page never says "Restarting the background service", before or past 30 s; the sidebar word is not "Working" |
| B2 `installed` (control) | `{ installed: true }` | the page says "Restarting the background service…", and past 30 s "Restarting the background service is taking longer than usual."; never "Updated to Cotal 0.214.1." |
| B3 `absent` (control) | none | the same as B2 |
| B4 `no_update` (control) | `{ installed: false }`, no receipt | no "Restarting the background service" and no "Updated to Cotal"; the applied-update line is hidden |
| B5 `during_action` (control) | none on the first read; `{ installed: false }` on the read inside the sign-in action | after that action the page still says "Restarting the background service…" and not "Updated to Cotal 0.214.1.": a read made while the window is busy verifies nothing |

## Cell C: the predicate (`desktop/test/model.test.ts`, 5 rows)

`noServiceSetUp(error)`:

| Row | Input | Expected |
| --- | --- | --- |
| C1 | `DaemonRefusal("NOT_RUNNING", …, detail { installed: false })` | true |
| C2 | the same with `{ installed: true }` | false |
| C3 | the same with `{}` | false |
| C4 | `NOT_RUNNING` with no detail | false |
| C5 | `NOT_ANSWERING` with `{ installed: false }` | false |

## Revision: the bridge marks only what it has shown (written before the change, not run)

The bridge now says `installed: false` only on Linux, and only when a status read has shown all four of these:

- there is no service receipt;
- there is no receipt parked by startup recovery (`service-startup-recovery.json`);
- there is no startup-recovery lock (`service-startup-recovery.lock`), which its release unlinks;
- an lstat of the unit file at the path install uses gives ENOENT.

Any other answer, a failed read included, leaves the mark out. On macOS and Windows the mark is always left out.

Cell A (`bin/smoke/daemon-desktop-no-service.smoke.ts`) becomes 8 rows. It answers `systemctl --user show-environment` with the
shared systemd fixture, so the unit folder is the row's own config folder.

| Row | State | Expected |
| --- | --- | --- |
| A1 `status_no_receipt` | no receipt, none parked, no lock, no unit file | `NOT_RUNNING`, `detail` exactly `{ installed: false }` |
| A2 `status_receipt` (unchanged) | a receipt; then the receipt plus the person's stop record | `{ installed: true }`; then `{ installed: true, stopped: "by-you" }` |
| A3 `target_unresolved` (unchanged) | `resolveTarget` throws | no `detail` |
| A4 `name_no_receipt` (unchanged) | `name`, no receipt | no `detail` |
| A5 `unit_present` | no receipt, the unit file present | no `detail` |
| A6 `parked_receipt` | no receipt, a parked receipt present | no `detail` |
| A7 `unit_folder_unreadable` | no receipt, the unit folder mode 000 | no `detail` |
| A8 `recovery_lock_present` | no receipt, the startup-recovery lock present | no `detail` |

`COUNT bridge_no_service rows=8 wrong=0`.

In `bin/smoke/daemon-desktop-install.smoke.ts`:

- The first no-receipt status read (`:523-526`) is a state with nothing set up, so it still expects `{ installed: false }`.
- That read now asks the user manager for its unit folder, which records one more `directory-read`. So the operations recorded
  before the second status read (`:551`) become three `directory-read`, then `linger-read`, `daemon-reload`, `enable`, `start`.
- The stopped-service status read (`:571-577`) has a receipt and still asks the service manager nothing.

Cells B and C are unchanged.

## Revision 2: one rule, install's own presence check (written before the change, not run)

The bridge's own lstat list is gone. On Linux, a status read refused `NOT_RUNNING` now marks `installed: false` only when two
things hold: it found no service receipt, and `nativeDaemonPresence(paths, home, observe)` answers `"absent"`. That function is
install's own check:

- its observe mode refuses while a service repair or source edit is unfinished, or while service-repair.lock is held by another
  live process;
- it refuses on a parked receipt, and while another live process holds the startup-recovery lock;
- it answers present for a unit file at install's path;
- otherwise it asks the user manager for the unit's LoadState: `not-found` is absent, any other answer is present, and a failed
  read is unavailable.

Anything but `"absent"`, a throw included, leaves the mark out. macOS and Windows still leave it out.

Cell A (`bin/smoke/daemon-desktop-no-service.smoke.ts`) has 12 rows. The shared systemd fixture serves every row. A row with
nothing set up names its unit for the fixture and sets `observeMissingUnit`, so LoadState reads `not-found` when no unit file
exists.

| Row | State | Expected |
| --- | --- | --- |
| A1 `status_no_receipt` | nothing set up, LoadState `not-found` | `NOT_RUNNING`, `detail` exactly `{ installed: false }` |
| A2 `status_receipt` | a receipt; then the receipt plus the person's stop record | `{ installed: true }`; then `{ installed: true, stopped: "by-you" }` |
| A3 `target_unresolved` | `resolveTarget` throws | no `detail` |
| A4 `name_no_receipt` | `name`, no receipt | no `detail` |
| A5 `unit_present` | no receipt, the unit file present | no `detail` |
| A6 `parked_receipt` | no receipt, a parked receipt | no `detail` |
| A7 `unit_folder_unreadable` | no receipt, the unit folder mode 000 | no `detail` |
| A8 `unit_loaded` | no receipt, no unit file, LoadState `loaded` | no `detail` |
| A9 `repair_lock_held` | nothing set up, LoadState `not-found`, service-repair.lock held by a live child | no `detail` |
| A10 `load_state_read_fails` | nothing set up, the fixture refuses the unit read | no `detail` |
| A11 `recovery_lock_held` | nothing set up, LoadState `not-found`, the startup-recovery lock held by a live child through the shipped `acquireLock` | no `detail` |
| A12 `recovery_lock_stale` | A11 after that child has exited, its lock file left behind | `{ installed: false }` |

The two locks are held by the shipped `acquireLock`, run in a child process that holds the lock until it is told to exit. A12's
lock file names a dead owner, which `inspectLock` reads as stale, so it does not refuse. A stale lock is one nobody holds, and
the other three absences say nothing is set up.

`COUNT bridge_no_service rows=12 wrong=0`.

In `bin/smoke/daemon-desktop-install.smoke.ts`:

- The fixture there answers LoadState `loaded` for `cotal-daemon.service` unless `observeMissingUnit` is set. So the first
  no-receipt status read (`:523-526`) would read the unit as present and leave the mark out. The cell sets `observeMissingUnit`
  for that read, and the read still expects `{ installed: false }`.
- That read now asks the user manager twice: once for the unit folder, once for LoadState (`unit-read`). So the operations
  recorded before the second status read become `directory-read`, `unit-read`, `directory-read`, `directory-read`,
  `linger-read`, `daemon-reload`, `enable`, `start`.
- The stopped-service read (`:571-577`) has a receipt, so it still asks nothing.

The ownership observation (`observeDesktopOwnership`) keeps its own path through `assertNoServiceRepair`'s observe mode, which
does not change.

## Revision 3: the shared systemctl fixture, and a positive reason for every no-mark row (written before any run of this change)

`bin/smoke/fixtures/daemon-systemd-tool.mjs` now takes the unit as the first argument after `show` that does not start with
`-`. Before this change it took the word right after `show`. So `systemctl --user show --no-pager --property=LoadState --value
<unit>` (install.ts, nativeDaemonPresence) read `--no-pager` as the unit and exited 89. Every argv that puts the unit right after
`show` names the same unit as before.

The other call with `--no-pager` before the unit is `installedDaemonActivity` (install.ts, ActiveState). Its callers are
`desktopAppRoute` (desktop-app-routing.ts, the agent-app requests) and the stopped-daemon logout (logout-computer.ts). Neither
is reached through this fixture by any smoke that loads it, so its answer there is unchanged.

Cell A gains a check on the fixture's calls log for each row: how many LoadState reads the row made, and what each answered.

| Row | LoadState reads | Answer | Expected |
| --- | --- | --- | --- |
| A1 `status_no_receipt` | 1 | `not-found` | `{ installed: false }` |
| A8 `unit_loaded` | 1 | `loaded` | no `detail` |
| A9 `repair_lock_held` | 0 (refused first) | none | no `detail` |
| A10 `load_state_read_fails` | 1 | failed (exit 89) | no `detail` |
| A11 `recovery_lock_held` | 0 (refused first) | none | no `detail` |
| A12 `recovery_lock_stale` | 1 | `not-found` | `{ installed: false }` |
| A5 `unit_present` | 0 (the unit file answers first) | none | no `detail` |
| A6 `parked_receipt` | 0 (refused first) | none | no `detail` |
| A7 `unit_folder_unreadable` | 0 (the lstat fails first) | none | no `detail` |

The fixture logs a LoadState read as `unit-read`. To tell the answers apart, it also writes the LoadState it gave to the calls
log, or `failed` when it refused the read, but only when the row's context sets `recordLoadState`. Only this cell sets it, so
every other smoke's calls log is unchanged. `COUNT bridge_no_service rows=12 wrong=0`.

This paragraph was corrected after the code was written. As first written, it said the fixture writes the LoadState for every
read. The code writes it only when `recordLoadState` is set, so that the eight other smokes that load the fixture keep
byte-identical calls logs. The row counts and answers predicted above are unchanged.

The lock holder child imports `acquireLock` from `@cotal-ai/core`, as install.ts does.

The other smokes that load the fixture, found by `grep -rln daemon-systemd-tool.mjs` plus the smokes importing the two
fixtures that load it:

- daemon-stop, daemon-service-manage, daemon-desktop-install, daemon-install-native, stopped-portrait-held-seat,
  daemon-desktop-no-service;
- daemon-desktop (through `fixtures/daemon-desktop-native.ts`);
- daemon-lost-home-recovery and daemon-service-connect (through `fixtures/daemon-lost-home.ts`).

Every one keeps its results:

- None of them asserts an argv with an option before the unit.
- The bridge's no-receipt status reads in daemon-desktop (`:110`, `:166`) now add one `directory-read` and one `unit-read` to
  its calls log. The checks there assert only that the read was refused. Its operations checks (`:220`, `:375`, `:541`) count
  from just before an `install` request, so those two lines are outside them.
- daemon-desktop-install changes as in revision 2.

## Revision 4: check before and after the unit read, and take no lock (written before the change, not run)

A status read must not hold a lock: holding service-repair.lock would refuse other callers through `assertNoServiceRepair`,
skip the two callers that take it with no wait, and risk startup recovery's five-second takes. So
`nativeDaemonPresence(paths, home, true)` takes no lock. It runs its checks twice: once before the unit's LoadState read and
once after it.

Each round of checks:

- refuses through `assertNoServiceRepair`'s observe mode: service-repair.lock held by another live process, an unfinished
  repair, policy repair or source edit, or a parked receipt;
- refuses while another live process holds the startup-recovery lock;
- answers present when the receipt or the unit file at install's path exists.

The read answers `"absent"` only when both rounds pass and the LoadState read says `not-found`. A refusal or a present answer in
the second round is returned as it is, so anything that appears while the LoadState read runs leaves the mark out. Recovery's
restore of the receipt, which can run without the repair lock but always under the recovery lock, is caught the same way:
by the held recovery lock, or by the receipt the second round finds.

New rows in cell A. In each, the fixture's LoadState read waits for the test before it answers `not-found`.

| Row | While the read waits | Expected |
| --- | --- | --- |
| A13 `concurrent_install_holding` | a second process takes service-repair.lock with the shipped `acquireLock`, writes the unit file and the receipt, and still holds the lock when the read answers | no `detail` |
| A14 `concurrent_install_released` | the same, but the second process releases the lock before the read answers | no `detail` |
| A15 `recovery_lock_during_read` | a second process takes the startup-recovery lock with the shipped `acquireLock` and holds it when the read answers | no `detail` |
| A16 `paused_read_nothing_changes` (control) | nothing | `{ installed: false }` |
| A17 `no_lock_file_touched` | the A16 read | both lock paths absent before and after the read |

Each paused row makes one LoadState read, answered `not-found`, so none of them can pass on a failed read.

`COUNT bridge_no_service rows=17 wrong=0`. Rows A1-A12 keep their expectations.

The fixture gains a `pauseLoadState` context field naming a file. With it, a LoadState read writes `<file>.waiting`, waits until
`<file>.go` exists, then answers. Only the paused rows set it, so every other smoke's fixture behaviour is unchanged.

## Revision 5: two full rounds, a mark that is read again each time, and a watched lock folder (written before the change, not run)

### The rule

In its observe mode, `nativeDaemonPresence` answers `"absent"` only when two full rounds both find nothing. One round reads, in
this order:

1. service-repair.lock, through `assertNoServiceRepair`'s observe mode, which also refuses on an unfinished repair, policy
   repair or source edit, or a parked receipt;
2. the startup-recovery lock;
3. the receipt;
4. the unit file at install's path;
5. the unit's LoadState.

A lock held by another live process refuses. A receipt or unit file answers present. A LoadState other than `not-found`
answers present, and a failed read answers unavailable. The first round that finds something ends the check with that
answer. So every source is read twice before `"absent"`, and the LoadState read runs twice on every absent row.

The mode without observe, used by `desktop-app-routing.ts` under the lifetime lock, keeps its one round and one LoadState read.

### Cell A (`bin/smoke/daemon-desktop-no-service.smoke.ts`): 19 rows

Rows A1-A16 keep their expected replies. Their LoadState reads, each stated literally:

| Row | LoadState reads |
| --- | --- |
| A1 `status_no_receipt` | `["not-found", "not-found"]` |
| A5 `unit_present`, A6 `parked_receipt`, A7 `unit_folder_unreadable`, A9 `repair_lock_held`, A11 `recovery_lock_held` | `[]` |
| A8 `unit_loaded` | `["loaded"]` |
| A10 `load_state_read_fails` | `["failed"]` |
| A12 `recovery_lock_stale` | `["not-found", "not-found"]` |
| A13 `concurrent_install_holding` | `["not-found"]`: the second round refuses on the held lock before its read |
| A14 `concurrent_install_released` | `["not-found"]`: the second round finds the receipt before its read |
| A15 `recovery_lock_during_read` | `["not-found"]`: the second round refuses on the held lock before its read |
| A16 `paused_read_nothing_changes` | `["not-found", "not-found"]` |

The fixture's pause holds only the first LoadState read: `<file>.go` stays once written, so the second read answers at once.

New and changed rows:

| Row | State | Expected |
| --- | --- | --- |
| A17 `no_lock_file_touched` | an inotify watch (`fs.watch`) on the row's state folder for the whole of the A16 `ask()`, then 200 ms for events to arrive | zero events whose file name starts with `service-repair.lock` or `service-startup-recovery.lock` (that covers `acquireLock`'s `<lock>.<hex>.tmp` and `<lock>.reclaim`); both lock paths are absent before and after |
| A18 `manager_unit_during_read` | nothing set up; while the first LoadState read waits, a second process makes the fixture's user manager know the unit, with no unit file, no receipt and no lock | no `detail`; LoadState reads `["not-found", "loaded"]` |
| A19 `lock_watch_sees_a_take` (A17's control) | the same watch on another row's state folder, while a child takes service-repair.lock with the shipped `acquireLock`, then the same 200 ms | at least 1 event naming service-repair.lock |

The fixture gains a context field, `managerKnows`, naming a file. While that file exists, LoadState reads `loaded` though no
unit file exists: a unit only the user manager knows. Only A18 sets it, so every other smoke's fixture behaviour is unchanged.

`COUNT bridge_no_service rows=19 wrong=0`.

In `bin/smoke/daemon-desktop-install.smoke.ts`, the first no-receipt status read now reads LoadState twice. The operations
recorded before the second status read (`:554`) become `directory-read`, `unit-read`, `unit-read`, `directory-read`,
`directory-read`, `linger-read`, `daemon-reload`, `enable`, `start`. The unit folder is still asked for once.

In `bin/smoke/daemon-desktop.smoke.ts`, the no-receipt status reads at `:110` and `:166` find a unit loaded, or fail the read,
in the first round. So they make no second read, and the operations checks there, which count from before an `install`, are
unchanged.

### Cell B (`desktop/test/onboarding.test.ts`): 8 rows

The mark is a current observation, not a latch. The window keeps the receipt that the latest status read found with no
service in `noServiceUpdate`, beside `verifiedUpdate`. While it is that receipt, the window shows the update as installed, as a
verified one. It is cleared:

- on any refused status read that does not carry the mark, or that comes during the window's own setup or action;
- on any status read that answers (`showStatus`), where a ready read at the target still verifies through `:1809` as today.

Setting it also clears the restart wait's start time, so a wait that comes back starts counting again.

Rows B1-B5 keep their expectations. New rows, with the B1 receipt, platform `linux` and app version 0.214.1; "a later read" is
one `tick()` of the window's poll:

| Row | Reads | Expected |
| --- | --- | --- |
| B6 `mark_then_no_mark` | first `{ installed: false }`; a later read with no `detail` | after the first, the applied-update line reads "Updated to Cotal 0.214.1."; after the later read, the connection description reads "Restarting the background service…" and the page has no "Updated to Cotal 0.214.1." |
| B7 `mark_then_unit_found` | first `{ installed: false }`; a later read with `{ installed: true }` | the same as B6 |
| B8 `mark_then_mark` (control) | `{ installed: false }` both times | after the later read the applied-update line still reads "Updated to Cotal 0.214.1.", and the page has no "Restarting the background service" |

`rows: 8, wrong: []`.

Cell C is unchanged.

## Revision 6: the manager first in each round, a read-only state folder, and the fixture's `--property` value (written before the change, not run)

### Why the order inside a round decides it

In revision 5 each round read the locks, the receipt and the unit file, then asked the user manager last. An install that took
service-repair.lock after round 2's lock read, and had written nothing yet when round 2's LoadState read answered `not-found`,
was reported absent while it held the lock.

Each round now asks the user manager first, then reads, in this order. The unit directory, which only names the unit file's
path, is still asked for once, before round 1's manager read.

1. service-repair.lock and the recorded intents (`assertNoServiceRepair`'s observe mode);
2. the startup-recovery lock;
3. the receipt;
4. the unit file.

"Absent" then holds at the moment of round 2's service-repair.lock read. That rests on one premise, traced below: every path that
writes the unit file or the receipt, or makes the user manager learn the unit, either holds service-repair.lock or the
startup-recovery lock across those writes, or leaves the unit file, the receipt or an intent that observe mode refuses on.

- An install that took a lock before that read still holds it there, and the read refuses.
- One that has already finished has left its unit file or receipt, which the later reads find.
- One that takes a lock after that read began after the check.

Both rounds stay. The second round still catches a unit that only the user manager learns during the first round, with no lock
or file (A18).

### The trace (`bin/daemon`, at 0c3c5433)

The "Lock" column says which lock the path holds across its writes. The "Left" column says what it leaves once it releases.

| Path | Writes | Lock | Left |
| --- | --- | --- | --- |
| `applyInstall` → `applyInstallUnlocked` (install.ts:388-389, :393) | unit file `createSystemdSource` :431, receipt :432, `reload`/`enable`/`start` :441-443; recovered receipt :418 | service-repair.lock, taken at :388 before `applyInstallUnlocked` | unit file and receipt |
| `applyInstall`'s first step, `resumeInterruptedServiceChange` (install.ts:381, :453-457), runs before :388 | its three parts below | each part takes service-repair.lock itself before it writes | as below |
| ↳ `resumeSourceEdit` → `resumeSourceEditLocked` (install-source-edit.ts:34-41) → `finishSourceEdit` (:60-74), reload via `reloadRecoveredSystemdSource` (install-linux-repair.ts:281-288) | receipt :74, reload :288 | service-repair.lock, install-source-edit.ts:38 | the receipt; observe refuses on the source-edit intent while it remains (install.ts:322) |
| ↳ `resumeInterruptedRemoval` (install-removal.ts:60-89) | `reload` :81, receipt removed :44 | service-repair.lock, :62 | the removal journal until `discardServiceRemoval`; a removal only takes things away |
| ↳ `resumeNativeInstall` (install-native-intent.ts:57-62) | macOS and Windows only (`pendingNativeInstall`, :15-16) | service-repair.lock, :59 | not Linux |
| `planInstalledPathRefresh`'s returned edit (install.ts:609-616) → `publishSourceEdit` (install-source-edit.ts:43-57) | unit file :51, receipt :54, `reload` :55 | service-repair.lock, install.ts:610 | the source-edit intent is written first (:50), so a crash leaves it, and observe refuses on it |
| `reconcileMissingShellRuntime` (install.ts:731-738) → `reconcileShellRuntime` → `publishSourceEdit` (:754) | as above | service-repair.lock, :735 | as above |
| `repairMissingInstalledProgram` (install.ts:799-990) | receipt :863, :947; `reload` :951; `start` :960 | service-repair.lock, :822, released at :986 | an existing receipt; the service-repair intent, written at :918 and removed at :895, :957 or :973, which observe refuses on while it exists (`readServiceRepair`, :322) |
| `startInstalled` (service-stop.ts:23-) | `enable` :55; `start` through `startSystemdDaemonUnit` :62; `prepareLinuxAccountResume`'s `reload` (install.ts:634) | service-repair.lock through `claimSuspendableServiceRepairLock` :24; it is suspended around `systemctl start` (startup-recovery.ts:806-810) | runs only on a recorded unit: `recordedUnit` :44 needs the receipt (install.ts:541-543), which stays |
| `restartInstalled` (install.ts:1239-) | `restart`/`start` | service-repair.lock via `claimSuspendableServiceRepairLock` :1240, suspended around start | runs only on a recorded unit (:1243); the receipt stays |
| `startEnabledInstalled` (install.ts:639-) | `start` | service-repair.lock :640, suspended around start | recorded unit (:643); the receipt stays |
| `restartDesktopService` → `restartLocked` → `restartNative` (service-manage.ts:432-459, :382-399) | `enable` :260, `restart` :373 | service-repair.lock through `withServiceLock` :413-415 | recorded unit (:388); the receipt stays |
| `stopInstalled` / uninstall paths (service-stop.ts:163, install.ts:1272-1293, service-manage.ts:475, :505) | `disable`, unit file removed :1291, receipt removed through `finishServiceRemoval` | service-repair.lock (service-stop.ts:163, install.ts:1275, service-manage.ts:415 for :505) | only takes things away; the removal journal is written first (`recordServiceRemoval`, :1290) |
| `applyMove` (install.ts:1421-1455), and `restoreMovedUnit` (:1473-) inside it | unit file removed :1436, `reload` :1437, a new unit through `applyInstallUnlocked` :1443, restore :1490 | service-repair.lock, :1422, to :1455 | the new unit file and receipt, or the restored ones (unit file :1486, receipt :1487) |
| `repairLinuxLifetime` (install-linux-repair.ts:48-57) | receipt :55 | service-repair.lock, :50 | the receipt |
| `restoreDamagedReceipt` (install-receipt.ts:54-61), from `restoreServiceReceipt` (install.ts:534) | receipt :59 | service-repair.lock through `claim`, :55 | the receipt |
| OOMPolicy: `reconcileInstalledSystemdOomPolicy` (install-linux-repair.ts:419-) and `finishRecordedOomPolicyIntent` (:398-416) → `completeInPlaceOomPolicyIntent` (:369-) | unit file, receipt :387, :494; `reload` :325 | service-repair.lock, :438 and :404 | the policy intent is written first (:489-490); observe refuses on it (install.ts:322) |
| `update-entry.ts` `repairAmbiguousUpdate` (:467-476) | `stop` only | n/a | only takes things away |
| Startup recovery: `withNativeStartupRecoveryReconcile` (startup-recovery.ts:506-578) | receipt parked by `renameSync` :546, restored :570 | the startup-recovery lock across both (:526, released :577), and service-repair.lock at each rename (:533, :560); the restore runs even if that second take fails (:566), still under the recovery lock | a parked receipt while the recovery lock is held; the rename is atomic, so the receipt or the parked file always exists |
| `finishNativeStartupRollback` (startup-recovery.ts:388-412) | restores the parked receipt :403 | the startup-recovery lock :396 and service-repair.lock :400 | the receipt |
| `restoreParkedStartupReceipt` (startup-recovery.ts:481-498), from `assertNoServiceRepair` when not observing (install.ts:324) | renames the parked receipt back :473 | none of its own; its callers hold service-repair.lock, and it refuses while another process holds the recovery lock (:490-492) | the receipt; until then the parked file, on which observe refuses (install.ts:323) |

No path writes the unit file or the receipt, or makes the user manager learn the unit, without one of the two locks, or without
leaving the unit file, the receipt or an intent that observe refuses on. The suspended lock in `startInstalled`,
`restartInstalled` and `startEnabledInstalled` covers only `systemctl start` of a unit whose receipt already exists, so the
round's receipt read finds it.

### Cell A (`bin/smoke/daemon-desktop-no-service.smoke.ts`): rows and LoadState reads

Every row keeps its expected reply. Because LoadState is now read first in each round, a row that ends in round 1 on a lock, a
receipt or a unit file has now read LoadState once.

| Row | LoadState reads |
| --- | --- |
| A1 `status_no_receipt` | `["not-found", "not-found"]` |
| A5 `unit_present` | `["loaded"]`: the fixture's manager knows a unit with a unit file, so round 1 stops at the manager |
| A6 `parked_receipt` | `["not-found"]` |
| A7 `unit_folder_unreadable` | `["not-found"]`: the unit file's lstat, after the manager read, fails on the mode-000 folder |
| A8 `unit_loaded` | `["loaded"]` |
| A9 `repair_lock_held` | `["not-found"]` |
| A10 `load_state_read_fails` | `["failed"]` |
| A11 `recovery_lock_held` | `["not-found"]` |
| A12 `recovery_lock_stale` | `["not-found", "not-found"]` |
| A13 `concurrent_install_holding`, A14 `concurrent_install_released`, A15 `recovery_lock_during_read` | `["not-found"]`: round 1's paused manager read answers, then the lock or receipt written during it refuses or answers present |
| A16 `paused_read_nothing_changes` | `["not-found", "not-found"]` |
| A18 `manager_unit_during_read` | `["not-found", "loaded"]` |

New row:

| Row | While the read waits | Expected |
| --- | --- | --- |
| A20 `lock_only_install_during_read` | Nothing set up. While round 2's manager read waits, a second process takes service-repair.lock with the shipped `acquireLock`, writes nothing, and holds it. | no `detail`; LoadState reads `["not-found", "not-found"]`. Control in the same row: the same pause at round 2 with no second-process action gives exactly `{ installed: false }` and the same two reads. |

A20 pauses round 2's manager read, which is where the earlier order was blind: there, round 2 read the lock before the manager,
so a lock taken during that manager read was never read. The fixture's pause gains `pauseAt`, the number of the LoadState
read to hold (default 1, as before); A20 sets 2.

### The no-lock row reads a read-only state folder

`no_lock_file_touched` and the fs.watch helper and its control are dropped. In their place:

| Row | State | Expected | Control |
| --- | --- | --- | --- |
| A17 `state_folder_read_only` | A16's state, with the row's state folder set to mode 0500 for the whole status read, then set back to 0700 | `NOT_RUNNING`, `detail` exactly `{ installed: false }`; both lock paths absent before and after. The status path makes no `checkDir` of the state folder on this read, so 0500 is accepted. Any lock created there would fail and leave the mark out. | `lock_take_fails_read_only`: a child's `acquireLock` of service-repair.lock in that same 0500 folder throws (exit code 1 and `EACCES` on stderr) |

### The fixture reads the unit as systemctl does

`bin/smoke/fixtures/daemon-systemd-tool.mjs` takes the unit as the first argument after `show` that is not an option and is not
the value of `--property` or `-p` given as the next argument. So `show --property LoadState --value <unit>` names `<unit>`, as
`show --property=LoadState --value <unit>` does.

| Row | Call | Expected |
| --- | --- | --- |
| F1 `fixture_separate_property_value` | the fixture run directly on a row of its own with nothing set up: `systemctl --user show --property LoadState --value <its unit>` | stdout `not-found`, exit 0 |
| F1 control | the same with `--property=LoadState` | the same answer |

`COUNT bridge_no_service rows=21 wrong=0`: A1-A16, A17 `state_folder_read_only`, A17 control `lock_take_fails_read_only`, A18
`manager_unit_during_read`, A20 `lock_only_install_during_read` (its control inside the row), F1
`fixture_separate_property_value` (its control inside the row). The earlier `rows=19` is replaced.

In `bin/smoke/daemon-desktop-install.smoke.ts`, the first no-receipt status read still records `directory-read`, then two
`unit-read`, so its operation list (`:554`) is unchanged: the unit directory is still asked for once, before the first LoadState read.

### What the comment and changeset now say

`nativeDaemonPresence`'s doc and the bridge changeset state the ordering argument, not a round count. The changeset's "no
service repair or recovery under way" becomes "it checks the service's locks and files after asking the service manager, so
nothing set up, or being set up, before those checks is reported missing".

### Corrected after the code was written

Six line numbers in the trace above were off by one to three lines, and one cell was vague. They were checked against 0c3c5433
and corrected after the code commit. No row's lock or what it leaves changed:

- the unit file at :431, not :430;
- `repairMissingInstalledProgram`'s intent lines (:918, :895, :957, :973, in place of "until :84 of that block");
- the OOMPolicy lock at :438, not :437;
- the recovery reconcile's service-repair.lock takes at :533 and :560, and its recovery-lock release at :577, in place of
  :531, :561 and :575;
- `restoreMovedUnit`'s writes, now named (:1486, :1487).

The recovery reconcile's restore also runs when its second service-repair.lock take fails (:566). It still holds the recovery
lock then, so the row's answer is the same.

## Revision 7: the receipt before the recovery lock (written before this change, not run)

This revision comes after the revision 6 code commit. That code was already pushed when the gap below was found, so it is
corrected by a further code commit, not by changing that one.

### The gap

Revision 6's round read the parked receipt (in `assertNoServiceRepair`'s observe mode, install.ts:323), then the
startup-recovery lock, then the receipt. `withNativeStartupRecoveryReconcile` needs only a receipt or a parked file, not a unit
file (startup-recovery.ts:524). Take a receipt with no unit file, where the manager says `not-found`:

1. a recovery takes the recovery lock (:526) after the round's lock read;
2. it parks the receipt (:546) before the round's receipt read.

The parked-file read came before the park and the receipt read came after it, so both miss it. No unit file is found, and the
round answers absent. Round 2 can't catch a park that falls inside its own window.

### The order now

Each round reads, in this order:

1. the user manager's LoadState;
2. `assertNoServiceRepair`'s observe mode: service-repair.lock, the recorded intents and the parked receipt;
3. the receipt;
4. the startup-recovery lock;
5. the unit file.

Why this closes it:

- Both of the reconcile's renames happen while the recovery lock is held: it is taken at :526 and released at :577, after
  `run()` and the restore.
- A park between step 2's parked-file read and step 3's receipt read leaves that lock held at step 4, so the round refuses.
- A restore (parked to receipt) in that gap was already caught by step 2's parked-file read, which came before it.
- `finishNativeStartupRollback` (:388-412) and `restoreParkedStartupReceipt` (:481-498) also move parked to receipt, so the same
  reasoning covers them.
- The install argument is unchanged: service-repair.lock (step 2) is still read before the receipt and the unit file.

The fixture can pause only the manager read, so no row can exercise this ordering. It is argued by the order, not exercised,
and no test hook is added for it.

### A new row in the trace

| Path | Writes | Lock | Left |
| --- | --- | --- | --- |
| Startup recovery parks the receipt between the round's parked-file read and its receipt read: `withNativeStartupRecoveryReconcile` (startup-recovery.ts:524, :526, :546) | the receipt renamed to the parked file | the startup-recovery lock, from :526 until :577 | the lock, still held at the round's step 4, which refuses |

### Rows

Every A-row keeps its reply and its LoadState reads, since the manager read is still first in each round. A11
`recovery_lock_held` and A15 `recovery_lock_during_read` now read the receipt (absent) before they refuse on the recovery lock;
their replies and reads are unchanged: no `detail`, and `["not-found"]` each. `COUNT bridge_no_service rows=21 wrong=0`.

## Revision 8: every record a service change leaves (written before the change, not run)

### The records in the daemon state folder

Lines are at b6b8f118. "Observe" is the observe arm of a presence round: `assertNoServiceRepair`'s observe mode
(install.ts:322-323) and `observedRecoveryOrReceipt` (install-presence-observe.ts:15-17).

| # | Record | Written | Removed | Observe reads it today |
| --- | --- | --- | --- | --- |
| 1 | `service-repair.json`, the program-repair intent | install.ts:903, :935 | install.ts:880, :942, :958 | yes, install.ts:322 (`readServiceRepair`) |
| 2 | `service-policy-repair.json`, the OOMPolicy intent | install-linux-repair.ts:489 | install-linux-repair.ts:388, :495 | yes, install.ts:322 (`readServiceRepair` of that file) |
| 3 | `service-source-edit.json` | install-source-edit.ts:50 | install-source-edit.ts:56, :76 | yes, install.ts:322 (`readSourceEdit`) |
| 4 | `service-startup-recovery.json`, the parked receipt | startup-recovery.ts:546 (rename of the receipt) | startup-recovery.ts:473, :570 (rename back) | yes, install.ts:323, any entry |
| 5 | `service-removal.json`, the removal journal | install-removal.ts:19, called at install.ts:1275 | install-removal.ts:23, through :46 and :76 | **no** |
| 6 | `service-startup-rollback.json`, the native rollback intent | startup-recovery.ts:376, called at command.ts:778 and :783 | startup-recovery.ts:406 | **no** |
| 7 | `service-install.json`, the native install intent | install-native-intent.ts:31 | install-native-intent.ts:35, :47, :53 | not on Linux: `pendingNativeInstall` reads it only on macOS and Windows (:15-16), and observe is Linux only |
| 8 | `service-repair.lock` and `service-startup-recovery.lock` | each by `acquireLock` | on release | yes: install.ts:316-322 and install-presence-observe.ts:16-17 |

Three files in that folder are not records of a service change:

- `service-stopped-by-you` (service-stop.ts:100, written :108): the person's stop marker. It means something only beside a receipt.
- `service-node/` (service-node.ts:7, written from :46): a retained Node copy. A failed install may leave one with no service
  (install.ts:419-420), so it proves nothing.
- `~/.cotal/update-recovery.json`: update custody in the Cotal home, not the daemon state folder, and not a service change.

### Why (5) and (6) can each be the only trace

- (5): an uninstall writes the journal (install.ts:1275), removes the unit file (:1276), reloads and removes the receipt
  (install-removal.ts:42-44), then removes the journal (:46). A process that dies after :44 and before :46 leaves the journal
  alone. Its lock is then stale.
- (6): `finishNativeStartupRollback` restores the parked receipt (startup-recovery.ts:403) and only then removes the intent
  (:406), and it swallows every error (:411). A run that restored the receipt and then failed leaves the intent beside the
  receipt. A later uninstall that removes the receipt and finishes its own journal leaves the intent alone.

### The change

The observe arm also refuses on (5) and (6): any entry, whether present, unreadable or of any content, withholds absence with
the parked receipt's refusal ("the daemon service is recovering an interrupted update"), as (4) does. The path without observe
does not change.

### New rows

| Row | State | Expected | Control in the same cell |
| --- | --- | --- | --- |
| A21 `removal_journal_alone` | nothing set up, and a `service-removal.json` holding `{}` | no `detail`; LoadState reads `["not-found"]` | the journal removed, everything else unchanged: `{ installed: false }`, reads `["not-found", "not-found"]` |
| A22 `rollback_intent_alone` | nothing set up, and a `service-startup-rollback.json` holding `{}` | no `detail`; LoadState reads `["not-found"]` | the intent removed: `{ installed: false }`, reads `["not-found", "not-found"]` |

Each control is the same home after the one file is removed, read again. The control's reads are the reads after the first
read's one: the cell slices them as A12 does.

`COUNT bridge_no_service rows=23 wrong=0`. Rows A1-A20 and F1 keep their replies and their LoadState reads.

### The changeset's line 5, against the list

It says the reply is marked only when "no service change holds its lock or has left an unfinished record". With this change:

- "holds its lock" is (8);
- "has left an unfinished record" is (1)-(6), each read by the observe arm;
- (7) cannot be on Linux.

So the sentence holds against the full list and stays as it is.

### Names

The rows A21 and A22 are named for the one file each holds. No other row's name changes; each still says only what its cell
reads.

### Corrected after the code was written

The service-node row above cites install.ts:419-420 for "a failed install may leave an unreferenced copy"; that comment is at
install.ts:422. It was checked and corrected after the code commit. Nothing else changed.

## Revision 9: the promise says what two rounds deliver (written before the change, not run)

### The rule

- **Every Cotal path.** Each one holds service-repair.lock or the startup-recovery lock across its writes, or leaves the unit
  file, the receipt or a record the round refuses on (the list in revision 8). For all of them, an absent answer holds at the
  moment the last round read service-repair.lock.
- **A unit only the user manager knows**, with no unit file, no record and no Cotal lock, is seen only by a LoadState read. For
  such a unit an absent answer holds only at the last LoadState read: one the manager learns after that read is not seen. A
  second round still catches one learned during the first (A18).

The mechanism does not change, and no cell is added.

### The four places that say it

- `.changeset/update-no-service-bridge.md`: the first sentence stays. The second becomes: "It takes no lock. It asks the
  service manager and then checks the service's locks and files, twice, so a service that Cotal sets up, or is setting up,
  before the last of those checks is not reported missing. A unit that only the service manager knows, added outside Cotal
  after the last question to it, is not seen."
- `bin/daemon/install.ts`, the `nativeDaemonPresence` doc: "Every path that writes" becomes "Every Cotal path that writes", and
  the last sentence becomes: "So for every Cotal path an absent answer holds at the moment the last round read
  service-repair.lock, and a second round still catches a unit the manager learned during the first. A unit only the manager
  knows, learned after the last round asked it, is not seen."
- `bin/daemon/desktop.ts`, the `noServiceShown` doc: "so a service set up, or being set up, before those reads is not missed"
  becomes "so a service that Cotal sets up, or is setting up, before those reads is not missed; a unit only the user manager
  knows, learned after its last read, is not seen".
- `bin/daemon/install-presence-observe.ts`, the `round()` doc: "Why this order is enough is traced in" becomes "What this order
  covers, and what it does not, is traced in".

### Totals

`COUNT bridge_no_service rows=23 wrong=0`, and every other count as before. No code line changes.

## Revision 10: `during_action` proves it read the mark while busy (written before the change, not run)

### What the row did not prove

B5 `during_action` returned true when the sign-in sent `install`, the page still showed the restart wait, and it did not show
the update as done. It never checked that a status read carrying the mark happened during the action. A sign-in that sent
`install` and then made no status read would still have passed.

### The reads, by the code path

`marked` is set true just before `a.click("login")`. The click submits the login form (`main.ts:2231`), which runs the sign-in
inside `action()`, where `busy` is set at `main.ts:2206`. The window is not ready (every status read is refused), so the sign-in
takes `if (!ready) { await startService(); await refresh(); … }` (`main.ts:2238`):

1. `startService()` sends `install` (`main.ts:2357`). The harness answers it; nothing reads the mark.
2. `request` on `install` starts `refreshOwnership()` without waiting for it (`main.ts:1636`), which sends `about`. It reads no
   status.
3. `refresh()` sends `status` (`main.ts:2130`). The harness refuses it with `NOT_RUNNING` and calls `statusErrorDetail`, which
   returns the mark. **This is the one marked read**, made while `busy` is true.
4. `ready` is still false, so the sign-in throws "The background service is not ready." before any `login` request.

So the requests after `marked` is set are exactly `install`, `about`, `status`, and `statusErrorDetail` returns the mark exactly
once. Both happen before `await a.click("login")` resolves, and nothing ticks between that and the row's return.

### The row now

It counts the calls to `statusErrorDetail` that return the mark, and finds the first `status` request after the first
`install` request among the requests sent after `marked` is set. It returns true only when:

- the marked reads are exactly 1;
- a `status` request comes after the `install` request;
- and its three earlier terms hold (the wait was shown before, it is still shown, and "Updated to Cotal 0.214.1." is not).

It prints `  COUNT during_action marked_reads=1 status_after_install=true`.

### Controls and totals

The row's companions in the same cell are its controls: `no_service`, where a mark read outside an action shows the update as
done; and `installed` and `absent`, where a read with no mark keeps the wait. The cell stays `rows: 8, wrong: []`. No product
code changes, and the desktop totals are unchanged.

## Revision 11: the mark names a target and clears on any answer (written before the change, not run)

Every cited line is at 822e8bde.

### What was wrong, checked against the code

1. **An enriched receipt lost the mark.** `updateDone` compared by object: `receipt === noServiceUpdate` (`desktop/src/main.ts:224`).
   The `desktop-update-service` listener (`:3042-3045`) sets `appliedUpdate = withServiceRecord(appliedUpdate, event.payload)`.
   For a record whose target matches, that is a new object with `outcome` and `code` added (`desktop/src/app-update.ts:246-249`).
   So after that event, `updateDone(appliedUpdate)` was false, and the restart wait came back with no new status read.
2. **A deferred answer left the mark.** The watch's `onmessage` (`main.ts:2048-2058`) stores a frame that arrives while `busy`,
   `rowOperation`, `selectionPending` or `appApplyRunning` as `deferredStatus` and returns before `showStatus`. Only `showStatus`
   cleared `noServiceUpdate` on an answer (`:1837`). So while the window was busy, a service that answered left the update
   shown as done.
3. **`unit_present` never reached the file check.** Its home has the unit file and no `observeMissingUnit`
   (`bin/smoke/daemon-desktop-no-service.smoke.ts:166`). The fixture's LoadState is `loaded` unless `observeMissingUnit` is set and
   no unit file exists (`bin/smoke/fixtures/daemon-systemd-tool.mjs:79-80`). So the round returned `present` from the manager
   (`bin/daemon/install-presence-observe.ts:55-56`) and never read the local file.

### The rule

- **The mark records what the latest status read found.** `noServiceTarget` holds the target version the latest refused,
  marked status read named. A status read that answers clears it when it arrives: in `showStatus` (`:1837`), and in the watch's
  `onmessage` before the deferral, so a frame held for later still clears it at once. `observeNoServiceMark` (refusals) and
  `observeUpdateServiceGap` (which sets it) are unchanged apart from naming the target.
- **The mark names the update by its target.** `updateDone(receipt)` holds when `receipt === verifiedUpdate`, or when all of these
  hold: `receipt.phase === "installed"`, `receipt.target === noServiceTarget`, `receipt.target === appVersion`, and
  `!continuityLoss(receipt)`. A receipt replaced by `withServiceRecord` for the same target stays done.
- **Render order while the mark holds.** `updateDone(appliedUpdate)` is checked before the service record is used everywhere it
  decides what is shown:
  - the applied line `:717` shows "Updated to Cotal <target>." unless `activation` or `continuityLoss` come first;
  - `updateProgress` returns nothing past `:238` (`installed` false);
  - `activationLine` returns at `:232`, after `activationSummary`. That reads only a ready status or a generation, and the
    window holds no status while every read is refused.

  So while the mark holds, the window shows the update done whatever service record the receipt carries, `started-unconfirmed`
  included.

  The Settings row is the one exception it doesn't change. With a `started-unconfirmed` record, `unconfirmedService`
  (`:758`) is true there and the summary reads `restartWaitProgress`'s own sentence (`:782`). That sentence doesn't test
  `updateDone`, and it says the service has not answered, which is what the record says. The applied line, which is what this
  rule covers, still says "Updated to Cotal <target>."

### Cell B (`desktop/test/onboarding.test.ts`): 11 rows

Rows B1-B8 keep their expected results, unchanged: `no_service`, `installed`, `absent`, `no_update`, `during_action` (with
`COUNT during_action marked_reads=1 status_after_install=true`), `mark_then_no_mark`, `mark_then_unit_found`, `mark_then_mark`.

New rows, each with the B1 receipt, platform `linux` and app version 0.214.1:

| Row | Steps | Expected | Control in the same row |
| --- | --- | --- | --- |
| B9 `enriched_receipt_stays_done` | every read marked `{ installed: false }`; then `desktop-update-service` with `{ target: "0.214.1", outcome: "started-unconfirmed", code: 23 }` | the applied line still reads "Updated to Cotal 0.214.1.", and the connection description has no "Restarting the background service" | a later read with no mark: the restart wait returns ("Restarting the background service…") |
| B10 `answer_while_busy_clears` | the mark set by a refused, marked read; the window goes busy (a sign-in held at `login`); a status watch frame that answers, at an older version, arrives while busy | right after that frame, while still busy, the applied line no longer reads "Updated to Cotal 0.214.1." | the same frame with the window not busy: the mark clears there too, through `showStatus` |
| B11 `enriched_other_target` | as B9, but the record names target 0.214.0 | `withServiceRecord` leaves the receipt as it was (target differs), so the update stays done | (B9 is its matching side) |

B10's frame answers with a version other than the target, so it never verifies the update: what ends "done" is the mark
clearing, not `verifiedUpdate`.

`rows: 11, wrong: []`.

### Cell A (`bin/smoke/daemon-desktop-no-service.smoke.ts`): `unit_present` reaches the file

`unit_present`'s home gains `observeMissingUnit`. The fixture then answers LoadState `not-found` only while no unit file exists,
and the unit file is there. So the manager's read must not be what finds it.

To reach the local check, the row gives the fixture a LoadState of `not-found` with the file present. The fixture's existing
`managerKnows` cannot do that, so it gains a context field `unitFileUnknown: true`: LoadState `not-found` whatever the file.
Only this row sets it.

| Row | State | Expected | Control in the same row |
| --- | --- | --- | --- |
| A5 `unit_present` | the unit file present, `unitFileUnknown` | no `detail`; LoadState reads `["not-found"]`: round 1 reads not-found, then the local check finds the file and answers present | the file removed from the same home, read again: `{ installed: false }`, reads `["not-found", "not-found"]` |

Every other A-row keeps its reply and its reads. `COUNT bridge_no_service rows=23 wrong=0`.

### Totals

The desktop suite gains no test (B9-B11 are rows in the existing cell) and keeps its counts.

## Revision 11b: B9's control and B10's setup (corrected after one run of the new rows, before any code commit)

The new rows were run once after Revision 11 was written, against uncommitted code, and two of their setups were wrong. The
mechanism of Revision 11 does not change. One row's expected text and one row's setup do, here, before the code commit.

### B9's control

Once a read without the mark ends it, the receipt's own record shows. With a `started-unconfirmed` record, Home's connection
description reads exactly "Cotal 0.214.1 is installed, but its background service has not answered. Repair starts it."
(`restartWaitProgress`, `desktop/src/app-update.ts:411-412`), never "Updated to Cotal 0.214.1.". Revision 11 said
"Restarting the background service…", which was wrong for that record.

### B10: an answering frame while busy

A watch opens only after a status read that answers ready (`main.ts:2142`, `:3122`), and that read clears the mark
(`showStatus`, `:1841`). The mark is set only by a refused, marked read made while the window is neither busy nor in setup
(`observeUpdateServiceGap`, `:2012`). The poll makes no status read while the watch is open (`:3011`). So the real order is:

1. The window opens: `status` answers ready with `compatibleServiceVersion: true` at version 0.214.0. That opens the watch
   (no `upgradeNeeded`), and since the version is not the target, it does not verify the update.
2. `status` alone is now refused `NOT_RUNNING` with `{ installed: false }`; `status-watch` is not.
3. A space is chosen. That read runs through `showActionProgress`, not `action()` (`main.ts:2472`), so the window is not busy.
   It is refused and marked, and the mark is set: the applied line reads "Updated to Cotal 0.214.1.".
4. The window goes busy: a sign-in held at `login`.
5. A watch frame that answers (version 0.214.0) arrives.

| Row | Step 4 | Step 5 | Expected |
| --- | --- | --- | --- |
| B10 `answer_while_busy_clears` | busy | the frame | right after it, while still busy, the applied line no longer reads "Updated to Cotal 0.214.1." |
| B10 control `answer_while_idle_clears` | not busy | the frame | the same: the line no longer reads "Updated to Cotal 0.214.1." |
| B10 control `no_frame_mark_holds` | busy | no frame | the line still reads "Updated to Cotal 0.214.1." |

Each starts with step 3 checked: the line reads "Updated to Cotal 0.214.1." before step 4.

### The harness option

`app()` in `desktop/test/onboarding.test.ts` gains `statusOnlyError?: string`. When set, `status` is refused with that code and
`statusErrorDetail`, as `statusError` refuses it, and `status-watch` still answers. It is off unless a row sets it, so no other
input changes. It is used only by B10.

`app()` is defined in `onboarding.test.ts` alone. The other files that open a window (`agent-apps-fix-in-connection`,
`agent-apps-progress-kept`, `first-read-checking`, `older-service-setup-loop`, `seats-cooldown-checking`,
`select-withdrawing-space`) each define their own harness and do not use this one, so their inputs are unchanged. Every other
`app()` call in `onboarding.test.ts` leaves `statusOnlyError` unset, so its inputs are unchanged.

### The cell

Cell B is 13 rows: B1-B8 unchanged; B9 `enriched_receipt_stays_done` (with the control above); `enriched_other_target`; and
B10's three. `rows: 13, wrong: []`. Cell A is unchanged from
Revision 11: `COUNT bridge_no_service rows=23 wrong=0`.

The desktop suite gains no test and keeps its counts.

## Revision 11c: B10's busy hold sends no status read (corrected after a run of the code commit, before its push)

The code commit was run once before it was pushed. B10's busy rows used a sign-in as the hold, and its control
`no_frame_mark_holds` came out wrong, because that hold makes a status read of its own:

- The space change's refused read sets `ready` false (`main.ts:2154`).
- So the sign-in takes `if (!ready) { await startService(); await refresh(); … }` (`:2244`). That refresh is refused and
  marked, and it is made while busy.
- `observeNoServiceMark` ends the mark on any read made during the window's action (`:221-223`).

So the mark ended before any frame, and the busy row passed for two reasons at once. The mechanism doesn't change. The hold
does.

### The hold

A held manual update check, `manualUpdateCheck` (`main.ts:2688`):

- It sets `busy = true` (`:2698`) and, with the updater configured, awaits `checkAppUpdates(true)` (`:2705`). That awaits the
  native `app_update_check` invoke (`:582`), which is not a daemon request.
- It reads the update policy after the check (`:607`), and only after the invoke returns.
- While the invoke is held, it sends no status read. Nothing on that path calls `refresh` or sends `status`: `:2698-2705`,
  then `:576-582`.
- The harness holds the invoke with `pauseCheck()` (`onboarding.test.ts:164`, `:410`) until `finishCheck()`.

The rows open with an update view configured (`appUpdate: { phase: "current" }`), so the check goes to the native invoke and
not to `checkRelease` (`:2704`).

### The rows

| Row | Hold | Frame | Expected |
| --- | --- | --- | --- |
| `answer_while_busy_clears` | the held manual check | an answering watch frame | right after it, while still busy, "Updated to Cotal 0.214.1." is no longer shown |
| `answer_while_idle_clears` (control) | none | the same frame | the same |
| `no_frame_mark_holds` (control) | the held manual check | none | "Updated to Cotal 0.214.1." is still shown |

Each row starts as Revision 11b says (a watch open from a ready read; a space change refused and marked, with Updated shown).
Each also checks that no `status` request was sent between the hold and its reading.

`rows: 13, wrong: []`. Every other row, cell and count is as Revision 11b says.

## Revision 12: the mark on macOS (written before the change, not run)

On a Mac that never set up the background service, the published 0.226.0 app said "Cotal couldn't finish updating" 62 s after
an update that had finished. Two things caused it: the bridge gave the mark on Linux only, and the updater's own wait
(`watch_service` in `updater.rs`) counted every refused read as silence.

- `noServiceShown` asks on macOS too. The rounds are the same. `serviceSource` names what differs: on macOS the file is
  `~/Library/LaunchAgents/<label>.plist` and the service manager is launchd, asked with `darwinLaunchdJob`. A loaded job is
  present and an unavailable lookup is unavailable, so neither gives a mark.
- The order holds on macOS for the same reason as on Linux. Install, uninstall and repair hold `service-repair.lock` while they
  write the file, the receipt and the job, and a job set up by install leaves the file and the receipt behind.
- Windows still gives no mark. Its installer reports that it found no service.
- `seen` in `update_receipt.rs` reads the mark as `NotSetUp`, and `after_read` ends the wait on it with no record. Every other
  refusal is still silence.

Cell D (`bin/smoke/daemon-desktop-no-service-darwin.smoke.ts`, 7 cells, real launchd, macOS only) uses a daemon home of its own, so
its label and file belong to no real service:

| Cell | State | Expected |
| --- | --- | --- |
| D1 | nothing set up, no LaunchAgents folder | `{ installed: false }`, and the read writes nothing; `name` carries no `detail` |
| D2 | a receipt | `{ installed: true }` |
| D3 | the file at install's path, no receipt, launchd does not know the job | no `detail`; without the file `{ installed: false }` |
| D4 | launchd knows the job, no file at install's path | no `detail`; after `bootout` `{ installed: false }` |
| D5 | the LaunchAgents folder mode 000 | no `detail`; readable again `{ installed: false }` |
| D6 | `service-repair.lock` held by a live process | no `detail`; after that process died, its lock file left behind, `{ installed: false }` |
| D7 | a `service-removal.json` | no `detail`; without it `{ installed: false }` |

Cell B gains the `darwin` platform for its first row: 14 rows, 0 wrong. Cell A does not change.
