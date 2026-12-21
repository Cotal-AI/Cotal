# Predictions for linux-update-views.cell.ts

Written before the fix, for the head that adds the cell. Rust's
`linux_update_view_cases::views_for_the_window` passes at both heads and writes 19 views. These are the
predicted results of the TypeScript cell for each view.

## At the cell's own head (main plus the cell)

The 16 cases below fail. The window's parser refuses each view because its `reason` is an English
sentence where a word is required, or because the phase is `unsupported` where the window expects
`setup-incomplete`.

- failed run, code signature
- failed run, code network
- failed run, code metadata
- failed run, code install
- failed run, code unsupported
- legacy failed receipt, reason locked
- refused run, opted-out
- interrupted run
- legacy receipt left installing with no job
- snapshot, unsupported image-based
- snapshot, unsupported no-systemd
- snapshot, unsupported no-polkit
- snapshot, unsupported no-apt
- snapshot, unsupported no-dnf
- snapshot, unsupported unknown-format
- snapshot, state folder missing

These 4 pass:

- the views file holds every case the Rust side made
- control: unreadable result
- control: legacy failed receipt with an unknown code
- control: legacy failed receipt with no code

## At the fix's head

All 20 pass. The three controls show the same results as before the fix.
