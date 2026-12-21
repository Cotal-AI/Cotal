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
