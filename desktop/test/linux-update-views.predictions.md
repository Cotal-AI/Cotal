# Predictions for linux-update-views.cell.ts

Written before any run. Rust's `linux_update_view_cases::views_for_the_window` writes 22 views. The cell runs one test
per view, plus the count test first and the comparison count last, so 24 tests.

## The sentence each case expects

Each sentence is read from `desktop/src-tauri/installers/linux-update/test/result-cases.json`, under the key named in the
table.

| Case | View | Sentence (key) |
| --- | --- | --- |
| failed run, code signature | failed, signature | Cotal couldn’t verify the update. (`failureSentences.signature`) |
| failed run, code network | failed, network | Cotal couldn’t reach the update service. (`failureSentences.network`) |
| failed run, code metadata | failed, metadata | Cotal couldn’t read the update information. (`failureSentences.metadata`) |
| failed run, code install | failed, install | Cotal couldn’t install the update. (`failureSentences.install`) |
| failed run, code unsupported | failed, unsupported | The update didn’t start. (`failureSentences.unsupported`) |
| legacy failed receipt, reason locked | failed, locked | Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal. (`sentences.unconfirmed`) |
| refused run, opted-out, reads as the update didn't start | failed, unsupported | The update didn’t start. (`failureSentences.unsupported`) |
| refused run, held, reads as the update didn't start | failed, unsupported | The update didn’t start. (`failureSentences.unsupported`) |
| refused run, unresolved, reads as the update didn't start | failed, unsupported | The update didn’t start. (`failureSentences.unsupported`) |
| interrupted run | failed, interrupted | Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal. (`sentences.unconfirmed`) |
| legacy receipt left installing with no job | failed, interrupted | Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal. (`sentences.unconfirmed`) |
| snapshot, unsupported image-based | unsupported, image-based | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| snapshot, unsupported no-systemd | unsupported, no-systemd | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| snapshot, unsupported no-polkit | unsupported, no-polkit | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| snapshot, unsupported no-apt | unsupported, no-apt | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| snapshot, unsupported no-dnf | unsupported, no-dnf | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| snapshot, unsupported unknown-format | unsupported, unknown-format | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| snapshot, state folder missing | setup-incomplete | Cotal’s updater isn’t set up. (`sentences["setup-incomplete"]`) |
| snapshot, state folder missing and no systemd | unsupported, no-systemd | Automatic updates aren’t available on this Linux system. (`sentences.unsupported`) |
| control: unreadable result | failed, unreadable-result | Cotal couldn’t check the updater. (`failureSentences["unreadable-result"]`) |
| control: legacy failed receipt with an unknown code | rejected | Cotal couldn’t check the updater. (`failureSentences["unreadable-result"]`) |
| control: legacy failed receipt with no code | rejected | Cotal couldn’t check the updater. (`failureSentences["unreadable-result"]`) |

Only the unreadable-result control offers the administrator install. No other view offers it. The last test prints and
asserts `20 of 20 accepted views compared, 0 unequal`.

## Before the fix

This section records what the cell guards. It was predicted and never run, because no run is made before a fix.

The cell's own commit had 19 views. Of those, the 16 that are not controls fail there: the window refuses each one, because
its reason is an English sentence, or because a missing state folder arrives as unsupported. The count test and the three
controls pass. The three views added with the fix would fail in the same way: the held and unresolved refusals, and the
snapshot with the state folder missing and no systemd.

## At the fix

All 24 tests pass.
