# Predictions for bin/smoke/update-linux-package.smoke.ts

## R7: an install unit already activating, whose run has ended installed

Written before the change and before any run.

The cell joins an install unit that reads activating with the run's own invocation id, so nothing is started. The run file
is an ended install run of 0.206.0 to 0.207.0. An installed run is proven only by `last-installed.json` naming it
(update-linux-reading.ts `resultOfFile`). The cell runs three times, and only the pointer's relation to the run changes:

| run | last-installed.json | exit | sentence | starts | installing lines |
|---|---|---|---|---|---|
| no pointer (control) | absent | 3 | the unconfirmed sentence, not the installed one | 0 | 0 |
| other run's pointer (control) | a valid pointer in the worker's form, naming another run | 3 | the unconfirmed sentence, not the installed one | 0 | 0 |
| with pointer | the worker's own pointer naming the run | 0 | "Cotal 0.207.0 is installed.", not the unconfirmed sentence | 0 | 0 |

The cell passes only when all three rows hold. Every other input is the same in the three runs, so a pass depends on the pointer
naming this run, not on a pointer being there.

Predicted:

- `COUNT package_owned_unit_activating_no_pointer exit=3 calls=2 updater_calls=2 starts=0 first_start_is_install=0 first_start_is_check=0 unit_read_before_start=0 home_listed_at_start=none records_in_home_at_start=none records_after=0`
- `COUNT unit_activating_no_pointer installing_lines=0`
- `COUNT package_owned_unit_activating_other_pointer exit=3 calls=2 updater_calls=2 starts=0 first_start_is_install=0 first_start_is_check=0 unit_read_before_start=0 home_listed_at_start=none records_in_home_at_start=none records_after=0`
- `COUNT unit_activating_other_pointer installing_lines=0`
- `COUNT package_owned_unit_activating exit=0 calls=2 updater_calls=2 starts=0 first_start_is_install=0 first_start_is_check=0 unit_read_before_start=0 home_listed_at_start=none records_in_home_at_start=none records_after=0`
- `COUNT unit_activating installing_lines=0`

The suite keeps its 29 cells. Before the change, on main, R7 reads `package_owned_unit_activating exit=3 calls=2 starts=0`
and fails.
