# Predictions for the item 7 fix-head run

Written before any run, for `lab/fixhead-7.sh` against a read-only export of lane/linux-refresh-rpm-digest at
e9a09b894bf0bdb72c178d3ab88a36ad3206f588 (parent main 364538489d1bd8ceda94d2dad8ea108f65bcc215).

The lab is repro-7b.sh with the same four cases and the same setup. Only what it judges changed:

- It pins the fix head's scripts: build eb433d63…598c, publish 1d3ba223…bf65 (unchanged), refresh f9aaff57…c630, and
  rpm-digests.sh 7d7c5a55…af05c. It refuses any other tree before starting a container.
- F44-other now expects exit 1 with the not-released sentence.
- The tally line reads `fixed R7=yes controls …`.
- The prefix is fixhead7-.

The repro of the defect at 364538489d is repro-7b's run (cases.txt 053114f0…850d): F44-other exited 0 and printed what
F44-good printed.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `cases.txt`: 4 case lines and 2 RPM version lines.
- `tally.txt`: `fixed R7=yes controls F44-good=pass U24-good=pass U24-other=pass`

## Each case

| Case | Image, RPM | Bucket | Exit | Line it must show |
| --- | --- | --- | --- | --- |
| F44-good | fedora:44, RPM 6.0.x | lab-good | 0 | `The published repository is the released one; its APT metadata is valid for` |
| F44-other | fedora:44, RPM 6.0.x | lab-other | 1 | `The published RPM package is not the released one. Nothing was re-signed.` |
| U24-good | ubuntu:noble-20261214, RPM 4.18.x | lab-good | 0 | `The published repository is the released one; its APT metadata is valid for` |
| U24-other | ubuntu:noble-20261214, RPM 4.18.x | lab-other | 1 | `The published RPM package is not the released one. Nothing was re-signed.` |

- `check-F44.log` no longer shows `error: incorrect format: unknown tag: "PAYLOADDIGEST"`: the refresh queries
  PAYLOADSHA256 on RPM 6. repro-7b's check-F44.log showed that line four times.
- The payload tags line is unchanged: PAYLOADSHA256 on F44 and PAYLOADDIGEST on U24. That is the container's own query,
  not the refresh's.
- The F44 refusal line carries the `::error::` prefix refresh's fail() prints. The verdict strips it, as in repro-7b.

## Risks I can name

- Before the check runs, the refresh sources rpm-digests.sh from its own folder. The lab mounts the export whole at
  /tree and runs /tree/desktop/scripts/refresh-linux-repository.sh, so the sibling is there. If it were missing, every
  case would exit 1 on bash's "No such file or directory", and all four lines would read wrong.
- If RPM 6 refused the released package's digests ("Cannot read the digests of …"), F44-good would exit 1 and read
  `fail`. The fix-head lab of #13403 read the same pair on RPM 6.0.2 through the build, so I don't expect it.
