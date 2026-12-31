# Predictions for the window reading a run that recorded its own end before install

Written before the change and before any run. The base is main 8097574c693d004f63986cac2df1075e86121ca9.

The worker now records `lock-wait` or `stopped` (outcome failed, changed no, before stage install). The window reads such a
run through latest_view as a failed run, as it reads every failed run: phase failed with the run's code as the reason, and for
a check run the reason `check-incomplete`. It never asks the unit about an ended run. An unended run reads as today.

## Rust (linux_update_read.rs)

New test, a_run_that_recorded_its_own_end_before_install_reads_as_its_record. A ended installed at 1000 from 0.205.0 to the
window's version; last-install and last-installed both name A, except in row 8. B starts at 2000. Each row asserts the phase,
the reason, unresolved, resolve_starts, and which units were asked:

| row | B | unit answer | phase | reason | unresolved | resolve_starts | units asked |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | install, ended failed lock-wait at lock | inactive | failed | lock-wait | none | false | none |
| 2 | install, ended failed stopped at download | inactive | failed | stopped | none | false | none |
| 3 | check, ended failed stopped at check | inactive | failed | check-incomplete | none | false | none |
| 4 | check, ended failed lock-wait at lock | inactive | failed | check-incomplete | none | false | none |
| 5 control | install, waiting at lock, not ended | inactive | unconfirmed | none | none | false | install, once |
| 6 control | install, running at download, not ended | failed | unconfirmed | none | none | false | install, once |
| 7 control | install, waiting at lock, not ended | activating with B's id | installing | none | none | false | install, once |
| 8 control, paused | install, ended failed stopped at verify, and last-install names B | inactive | unconfirmed | none | true | true | none |
| 9 control | install, ended failed network at download | inactive | failed | network | none | false | none |

The test prints `9 rows read` and asserts 9. cargo lib gains this one test; every other test keeps its result.

## The view crossing (linux_update_view_cases.rs, linux-update-views.cell.ts)

Three cases, action false: install ended lock-wait (failed, lock-wait), install ended stopped at download (failed, stopped),
check ended stopped at check (failed, check-incomplete). The every-word check covers the three new failure words. 26 views to
29, the cell 28 tests to 31, and `25 of 25 accepted views compared, 0 unequal`.

## TS (app-update.test.ts)

One test over lock-wait, stopped and check-incomplete: the text equals the word's failureSentences entry, the state is failed,
linuxResolveAction is undefined and linuxNeedsCheckAgain is false. It prints and asserts `3 rows rendered`. The boundary test's
failureReasons loop covers the three. decide.rs's well-formedness test finds a sentence for each.

## Docs

desktop/README.md gains, after the Linux updater paragraph: "A run that records that it stopped before the install stage, or that
its wait for the updater's lock ran out, is shown as that failure with **Check now**; a run that never recorded its end is shown
as unconfirmed. An app older than the updater that wrote such a record shows that it couldn't check the updater."
