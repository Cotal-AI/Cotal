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
