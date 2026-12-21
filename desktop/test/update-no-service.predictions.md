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
