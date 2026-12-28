# Predictions for bin/smoke/update-linux-package.smoke.ts

## A start the system refuses, at a terminal

| Cell | Inputs | Predicted reply |
|---|---|---|
| T1 | The quiet install start exits 1 and leaves nothing. The administrator start leaves an ended installed run that the pointer names. | Two starts, `@install` then `@admin-install`; exit 0 with the installed version. |
| T2 | The quiet install start exits 1, the administrator start 4. | The same two starts; exit 2, not allowed, with the administrator's command. |
| T3 | The quiet check start exits 1. The second one leaves a check run that found a newer version. | `@check` twice, the second without `--no-ask-password`; exit 0. |
| T4 | As T1, with `--json`. | One start, exit 2. |
| T5 | As T1, as root. | One start, exit 2 with the unit to look at. |
| T6 | The install start exits 1, and the unit reads failed under a new invocation. | One start, exit 2 with the unit to look at. |
| D2 (changed) | As before, without a terminal. | One start, exit 2, now with the administrator's command. |

## Incomplete Linux package checks

Every unknown check below still exits 3 (`OPERATION_UNKNOWN`) and says “Cotal couldn’t check for updates.” It does not say
“Cotal couldn’t confirm whether the update finished.” The installer twins keep that latter sentence and exit 3.

| Cell | Inputs and control | Predicted reply and why |
|---|---|---|
| C0 (changed) | Start the check with no state folder and no run. | Exit 3, check incomplete. The start is unproven with no named run (`update-linux-package.ts` :208–210, `update-linux-reading.ts` :149–153,235–237). |
| C4 (changed) | The check start succeeds, but leaves the listable runs folder empty. | Exit 3, check incomplete, by the same no-attribution path as C0. |
| J1 (changed) | The check instance is activating, and the fixture makes its runs folder unlistable. | Exit 3, check incomplete; no start. `update-linux-package.ts` :199–203 reports unknown for that instance before attribution. |
| N1 | The check instance is activating and its matching check file stays running at stage check for ten reads. Control: an activating install instance with a matching install-mode file also stays running at stage check. | Both exit 3. The check says check incomplete; the install says unconfirmed. The joined file is not ended, so attribution has no run name, and the read loop exhausts its ten reads (`update-linux-reading.ts` :129–136; `update-linux-package.ts` :151–168). |
| N2 | The check instance is activating, its runs folder is listable, and no file names its invocation. Control: the install twin with the same missing file. | Both exit 3. The check says check incomplete; the install says unconfirmed. The activation has no matching ended file, so attribution returns unproven and there is nothing to wait for (same source lines as N1). |
| N3 | One cell, two check starts while only the install instance is activating and has a running install file: (a) the check leaves an ended check run with outcome none; (b) it leaves no run. | (a) Exit 0, “You are up to date.” and neither unknown sentence. (b) Exit 3, check incomplete. The check reads its own instance, and only its new ended check file can be attributed (`update-linux-package.ts` :24,194–210; `update-linux-reading.ts` :136–153,205,235–237). |
| N4 | The activating check instance reports invocation X, whose file stays running in install mode at stage check; control: the same invocation has no file. | Both exit 3. The file names the run being awaited, so its install mode gives the unconfirmed sentence without check incomplete. With no file, the check instance gives check incomplete (`update-linux-package.ts` :151–168; `update-linux-reading.ts` :129–136,235–237). |

All check-mode routes to the old unconfirmed sentence at this base:

- `update-linux-package.ts` :202 reports unknown before start when the selected check unit is activating and its runs cannot be listed (J1).
- The report at :210 reaches `resultOf`’s default (`update-linux-reading.ts` :235–237) for an unlistable post-start read (:162), unreadable or unrecognized new files, or unproven attribution. Unproven covers C0, C4, N1, N2, N3(b), an invalid or mismatched activating invocation, a new run that never ends, several new runs of the selected mode, or only a new run of another mode. A definite refusal or a failed start proven to have left nothing uses its own result, not this sentence.
- `resultOf` :231 also falls back to unconfirmed when a joined or latest reading has no matching file. For an unattributed reading, use the mode of the file the CLI was waiting on: the activating invocation's file, or the sole new file of the selected mode. Use the instance mode when no file names that run (N4 distinguishes the two).
- `resultOfFile` :197,199,212,219,221 returns unconfirmed for invalid, possibly changed, or non-ended files, unhandled refused or failed codes, or an unhandled outcome. Those branches use the named file’s mode; validation currently excludes some such combinations and ordinary attribution supplies only valid ended files. The `installed`/`unproven` path at :203–204 and :172–179 cannot describe a valid check file (`update-linux-runs.ts` `rulesHold`). The existing ended `lock-wait` and `stopped` check result stays exit 5 (:215–217).

N1–N4 add four cells, bringing the suite total from 35 to 39. P4, D3, E1–E6, R7, C1–C3 and the existing install-mode expectations stay as written.

## R7: an install unit already activating, whose run has ended installed

Written before the change and before any run.

The cell joins an install unit that reads activating with the joined run's own invocation id (`f…`), so nothing is started. In
all three runs, `runs/` holds two ended install runs of 0.206.0 to 0.207.0, each in its own file: the joined run `f…` and a second
run `e…`. An installed run is proven only by `last-installed.json` naming it (update-linux-reading.ts `resultOfFile`). Only that
file changes between the runs:

| run | last-installed.json | exit | sentence | systemctl calls | installing lines |
|---|---|---|---|---|---|
| no pointer (control) | absent | 3 | the unconfirmed sentence, not the installed one | the two reads below, in order | 0 |
| other run's pointer (control) | the worker's pointer naming `e…`, whose run file is there | 3 | the unconfirmed sentence, not the installed one | the two reads below, in order | 0 |
| with pointer | the worker's pointer naming `f…` | 0 | "Cotal 0.207.0 is installed.", not the unconfirmed sentence | the two reads below, in order | 0 |

Each run's whole list of calls to the stand-in `systemctl` (`r.calls`, every call it logged, whatever unit it names) is exactly these
two, in this order, and no other:

1. `--system --no-pager show --property=ExecStart --value cotal-package-update@install.service`, the unit's definition read.
2. `--system --no-pager show --property=ActiveState --property=InvocationID cotal-package-update@install.service`, its state read.

The stand-in logs each call as `"$*"`, its arguments joined by single spaces (the stand-in's first command, `printf '%s\n' "$*"`). The CLI makes the
calls through `readUnit` (update-linux-package.ts :66-69), which passes `--system --no-pager show`, the properties, then
`UNIT(mode)` (:24). The definition read is `unitOwner` (:73, called at :194), and the state read is `unitState` (:108, called at
:197). Mode is `install`, since automatic installs are on. With the unit activating, `startExit` is 0 and no start is spawned
(:206-207), and the joined reading is not `unproven`, so `startFailedQuietly` (:209), which reads the state again, is not called.
No start means `starts=0`.

The cell passes only when all three rows hold. Every other input is the same in the three runs, so a pass depends on the pointer
naming the joined run, not on a pointer being there or naming a run that exists.

The second run in the state changes no other term:

- `attributeStart` (update-linux-reading.ts :129-134) takes only the file whose run equals the unit's invocation id. Both files
  were listed before, so neither is new.
- Both files are valid and ended, so `awaitingRun` waits for neither, and neither is an unreadable name.
- The pointer naming `e…` reads as `names`, so `unproven` adds no remedy and no paused sentence (:167-174).
- The cell's own files are written through `own()`, so the next `setState` removes `e…` before C3 writes its own `e…` check run
  with `flag: "wx"`.

The cell compares the whole call list, not only the calls that name the updater's unit, so a run that also called `systemctl` on
any other unit, before, between or after the two reads, fails. In all three runs `calls=2` already equals `updater_calls=2`.

Predicted. Every R7 COUNT line is the same as at 2192640f, and they are asserted through the whole call list above:

- `COUNT package_owned_unit_activating_no_pointer exit=3 calls=2 updater_calls=2 starts=0 first_start_is_install=0 first_start_is_check=0 unit_read_before_start=0 home_listed_at_start=none records_in_home_at_start=none records_after=0`
- `COUNT unit_activating_no_pointer installing_lines=0`
- `COUNT package_owned_unit_activating_other_pointer exit=3 calls=2 updater_calls=2 starts=0 first_start_is_install=0 first_start_is_check=0 unit_read_before_start=0 home_listed_at_start=none records_in_home_at_start=none records_after=0`
- `COUNT unit_activating_other_pointer installing_lines=0`
- `COUNT package_owned_unit_activating exit=0 calls=2 updater_calls=2 starts=0 first_start_is_install=0 first_start_is_check=0 unit_read_before_start=0 home_listed_at_start=none records_in_home_at_start=none records_after=0`
- `COUNT unit_activating installing_lines=0`
- `COUNT over_all_runs runs=24 package_manager_calls=0 runs_saying_the_placeholder=0` on a host with the test-owned state
  folder. That's 24 runs pushed: K0 and K1, U0, P5, C5, C6, S1, P1, P3, D1-D3, O1, V1-V3, the three R7 runs, C1-C4 and J1.
  It's 22 on main, where R7 ran once, and the same 24 at 5653fe48. All of them end, and none calls a package manager or says the
  placeholder.

`starts_over_all_runs` does not change: R7 makes no start.

On a host with the test-owned state folder, the suite reads `27 passed, 0 failed, 2 not reached`. The two not reached are U0 and
C0, which need a host with no state folder.

The suite keeps its 29 cells. Before the change, on main, R7 reads `package_owned_unit_activating exit=3 calls=2 starts=0`
and fails.
