# Predictions for the window's reading between the worker's two writes after an install

Written before the code and before any run. No run is made at main.

After the worker verifies an install, it records the run as ended installed and then writes `last-installed.json`
(package-update). Between those two writes, a reader sees the following state:

- `last-install.json` names R;
- R's run file reads ended installed;
- `last-installed.json` still names P, the earlier proven install.

The test `an_installed_run_whose_unit_is_still_running_reads_installing_until_its_pointer_is_written` in
`desktop/src-tauri/src/linux_update_unresolved_tests.rs` seeds that state, with P and R as the worker writes them. It reads
it once for each answer the unit `cotal-package-update@<R's mode>.service` can give. In every row the unit is asked once,
with R's mode.

| Row | Unit answer | Phase | Version | unresolved |
| --- | --- | --- | --- | --- |
| a | activating, invocation R | installing | R's candidate | absent |
| b | inactive | unconfirmed | absent | true |
| c | activating, invocation of another run | unconfirmed | absent | true |
| d | the read failed | unconfirmed | absent | true |

The test prints and asserts `4 rows read`.

Rows b, c and d are today's reading, so they are controls. Row a is the change: today it reads unconfirmed and
unresolved, which the window shows as paused. That is predicted here and not run.

The existing tests in that file keep their readings. One of them, `an_install_that_ended_installed_with_a_lagging_last_installed_pointer_is_unresolved`,
is the same state with the unit inactive, and it still reads unconfirmed and unresolved.

## A run started in the same millisecond

The worker stamps a run's start before it takes its lock, so a second run can share the newest start. The test
`an_installed_run_is_found_by_its_pointer_when_another_run_shares_its_start` in the same file seeds that tie. It is
written before the code and before any run.

The seed has these runs:

- P, which ended installed at 1000;
- U, which ended installed at 2000;
- C, a check that ended `none` at 2000, the same start as U.

| Row | last-install | Unit answer | Phase | Version | unresolved | reason | Unit asked |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | U | activating, invocation U | installing | 0.206.0 (U's candidate) | absent | absent | once, `cotal-package-update@scheduled.service` |
| T2 | U | inactive | unconfirmed | absent | true | absent | once, `cotal-package-update@scheduled.service` |
| T3 | V, a run still at running/install with start 2000, beside C at 2000 | activating, invocation V | failed | absent | absent | unreadable-result | never |

last-installed names P in every row.

T1 and T2 are the change: before it, the tie made every row read failed `unreadable-result`, and the unit was never asked.
T3 is the control. A pending run that has not ended still goes through the newest run, so the tie still reads unreadable.

The test prints and asserts `3 rows read`.
