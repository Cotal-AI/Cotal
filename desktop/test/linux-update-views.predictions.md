# Predictions for linux-update-views.cell.ts

Written before any run. Rust's `linux_update_view_cases::views_for_the_window` writes 26 views. The cell runs one test
per view, plus the count test first and the comparison count last, so 28 tests.

## The sentence each case expects

Each sentence is read from `desktop/src-tauri/installers/linux-update/test/result-cases.json`, under the key named in the
table.

| Case | View | Sentence (key) | Administrator install |
| --- | --- | --- | --- |
| failed run, code signature | failed, signature | Cotal couldn’t verify the update. (`failureSentences.signature`) | no |
| failed run, code network | failed, network | Cotal couldn’t reach the update service. (`failureSentences.network`) | no |
| failed run, code metadata | failed, metadata | Cotal couldn’t read the update information. (`failureSentences.metadata`) | no |
| failed run, code install | failed, install | Cotal couldn’t install the update. (`failureSentences.install`) | no |
| failed run, code unsupported | failed, unsupported | The update didn’t start. (`failureSentences.unsupported`) | no |
| failed run, code busy, changed nothing | failed, busy | Another software update was running, so Cotal didn’t update. (`failureSentences.busy`) | no |
| failed run, code install, changed nothing | failed, install | Cotal couldn’t install the update. (`failureSentences.install`) | no |
| legacy failed receipt, reason locked | failed, locked | Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal. (`sentences.unconfirmed`) | no |
| refused run, opted-out | failed, opted-out | Automatic updates were off, so Cotal didn’t update. To update now, check for updates, then choose Update. (`failureSentences["opted-out"]`) | no |
| refused run, held | failed, held | This computer’s package settings blocked this version of Cotal. An administrator has to change those settings before Cotal can install it. (`failureSentences.held`) | no |
| refused run, unresolved, after the earlier install finished | failed, unresolved | The update didn’t start because Cotal couldn’t confirm the result of an earlier update. Check for updates to try again. (`failureSentences.unresolved`) | no |
| refused run, unresolved, behind an unproven install, reads as paused, automatic installs off | unconfirmed, unresolved | Updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue. (`pausedSentences.off`) | yes |
| refused run, unresolved, behind an unproven install, reads as paused, automatic installs on | unconfirmed, unresolved | Automatic updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue. (`pausedSentences.on`) | yes |
| interrupted run | failed, interrupted | Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal. (`sentences.unconfirmed`) | no |
| legacy receipt left installing with no job | failed, interrupted | Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal. (`sentences.unconfirmed`) | no |
| snapshot, unsupported image-based | unsupported, image-based | This Linux system is updated as one image, so Cotal can’t update itself. Update it with your system’s own update tool. (`unsupportedSentences["image-based"]`) | no |
| snapshot, unsupported no-systemd | unsupported, no-systemd | Cotal needs systemd and its systemctl tool to update itself, but couldn’t find both on this computer. To update, install the newest Cotal package. (`unsupportedSentences["no-systemd"]`) | no |
| snapshot, unsupported no-polkit | unsupported, no-polkit | Cotal needs polkit to update itself, and didn’t find it on this computer. An administrator can install it. (`unsupportedSentences["no-polkit"]`) | no |
| snapshot, unsupported no-apt | unsupported, no-apt | Cotal needs APT to update itself, and didn’t find it on this computer. An administrator can install it. (`unsupportedSentences["no-apt"]`) | no |
| snapshot, unsupported no-dnf | unsupported, no-dnf | Cotal needs DNF 4.20 or newer to update itself, and this computer doesn’t have it. To update, install the newest Cotal package. (`unsupportedSentences["no-dnf"]`) | no |
| snapshot, unsupported unknown-format | unsupported, unknown-format | Cotal couldn’t tell how it was installed, so it can’t update itself. Install the newest Cotal package for this system. (`unsupportedSentences["unknown-format"]`) | no |
| snapshot, state folder missing | setup-incomplete | Cotal’s updater isn’t set up. (`sentences["setup-incomplete"]`) | no |
| snapshot, state folder missing and no systemd | unsupported, no-systemd | Cotal needs systemd and its systemctl tool to update itself, but couldn’t find both on this computer. To update, install the newest Cotal package. (`unsupportedSentences["no-systemd"]`) | no |
| control: unreadable result | failed, unreadable-result | Cotal couldn’t check the updater. (`failureSentences["unreadable-result"]`) | yes |
| control: legacy failed receipt with an unknown code | rejected | none: the parser refuses it | no |
| control: legacy failed receipt with no code | rejected | none: the parser refuses it | no |
| control: legacy failed receipt with reason unreadable-result | rejected | none: the parser refuses it | no |
| control: legacy failed receipt with reason interrupted | rejected | none: the parser refuses it | no |

The two paused cases seed the state an unresolved refusal leaves:

- last-install names an install that ended failed at install;
- last-installed names the install before it;
- the newest run is an administrator install the worker refused as unresolved;
- automatic installs are off in one case and on in the other.

The reader returns the pause before it reads the newest run. The view carries the setting, and the window has a paused
sentence for each one, in `pausedSentences`.

Each case records in the views file whether the window offers the administrator install, and the cell asserts that from
the case. Two accepted views offer it: the paused case and the unreadable-result control. For the four rejected views the
cell asserts only that the parser refuses them. The last test prints and asserts `22 of 22 accepted views compared, 0
unequal`.

A third view offers it since the readers refuse a check's record at the install step: the shared case `check killed at
install` is now a result the reader can't read. The number of views does not change.

The two new controls are legacy receipts that decode and name a word only the reader makes. The reader copies a legacy
receipt's reason only when it is one the worker writes, so both views carry no reason, and the window refuses them with
no administrator install.

## Each refusal says why

The table and totals above stop at 26 views. Later changes added three views of runs that recorded their own end, and the
shared run results, 31 on main. That makes 60 views on main.

Each refusal now sends its own code, and the reader's word `refused` is gone. One view is added, for an unresolved refusal that
is read after the earlier install finished. Predicted before any run: 61 views, 63 tests, and `57 of 57 accepted views
compared, 0 unequal`. The paused case still reads as paused, because its earlier install is still unproven.

## What is missing, and the pause in every setting

Each unsupported reason now has its own sentence, and a paused view says so in every setting. One view is added, for the pause
with automatic installs on. Predicted before any run: 62 views, 64 tests, and `58 of 58 accepted views compared, 0 unequal`.

## Before the fix

This section records what the cell guards. It was predicted and never run, because no run is made before a fix.

The cell's own commit had 19 views. Of those, the 16 that are not controls fail there: the window refuses each one, because
its reason is an English sentence, or because a missing state folder arrives as unsupported. The count test and the three
controls pass. Two views added with the fix would fail in the same way: the held refusal, and the snapshot with the state
folder missing and no systemd. The paused view is the reader's pause, which main already sent, so it would pass there.

## At the fix

All 28 tests pass. The two failures that changed nothing, added for the package lock wait, are read as their own codes:
busy has its own sentence, and install with changed no reads as install does.
