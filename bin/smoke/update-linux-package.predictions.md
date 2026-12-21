# Predictions for bin/smoke/update-linux-package.smoke.ts

## R7: an install unit already activating, whose run has ended installed

Written before the change and before any run.

The cell joins an install unit that reads activating with the joined run's own invocation id (`f…`), so nothing is started. In
all three runs, `runs/` holds two ended install runs of 0.206.0 to 0.207.0, each in its own file: the joined run `f…` and a second
run `e…`. An installed run is proven only by `last-installed.json` naming it (update-linux-reading.ts `resultOfFile`). Only that
file changes between the runs:

| run | last-installed.json | exit | sentence | updater calls | installing lines |
|---|---|---|---|---|---|
| no pointer (control) | absent | 3 | the unconfirmed sentence, not the installed one | the two reads below, in order | 0 |
| other run's pointer (control) | the worker's pointer naming `e…`, whose run file is there | 3 | the unconfirmed sentence, not the installed one | the two reads below, in order | 0 |
| with pointer | the worker's pointer naming `f…` | 0 | "Cotal 0.207.0 is installed.", not the unconfirmed sentence | the two reads below, in order | 0 |

Each run's calls to the stand-in `systemctl` that name the updater's unit are exactly these two, in this order, and no other:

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

Predicted. Every R7 COUNT line is the same as at 5653fe48, and they are now asserted through the two calls above:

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

The suite keeps its 29 cells. Before the change, on main, R7 reads `package_owned_unit_activating exit=3 calls=2 starts=0`
and fails.
