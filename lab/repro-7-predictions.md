# Predictions for the item 7 repro

Written before any run, for `lab/repro-7.sh` against a read-only export of main
b03dc272af70b7c3ecd11cd03e398236d4b665ac.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `cases.txt`: 4 case lines and 2 RPM version lines.
- `tally.txt`: `reproduced R7=yes controls F44-good=pass U24-good=pass U24-other=pass`

## Each case

| Case | Image, RPM | Bucket | Exit | Line it must show |
| --- | --- | --- | --- | --- |
| F44-good | fedora:44, RPM 6.0.x | lab-good | 0 | `The published repository is the released one; its APT metadata is valid for` |
| F44-other | fedora:44, RPM 6.0.x | lab-other | 0 | the same line: the defect, a different package passes |
| U24-good | ubuntu:noble-20261214, RPM 4.18.x | lab-good | 0 | the same line |
| U24-other | ubuntu:noble-20261214, RPM 4.18.x | lab-other | 1 | `The published RPM package is not the released one. Nothing was re-signed.` |

Both buckets hold the same released deb and a package named cotal-1.0.0-1.x86_64.rpm, signed by the same pinned key. Only
the rpm's contents differ, and prep.log shows the two different header and payload digest pairs under RPM 4.18 before
anything is published.

`check-F44.log` shows `payload tags: PAYLOADSHA256` and `check-U24.log` shows `payload tags: PAYLOADDIGEST`.

## Why F44-other passes

refresh-linux-repository.sh:123-125 compares `%{SHA256HEADER} %{PAYLOADDIGEST}` of the published and released rpm. RPM 6
has no PAYLOADDIGEST and answers with empty output and exit 0, so both sides are empty, and the check passes after the
signature check, which a package signed by the pinned key passes.

## Risks I can name

- If RPM 6 prints a SHA256HEADER but empty for the payload, both sides still differ on the header, and F44-other would
  exit 1 instead. That would mean the defect does not reproduce on this lab. I expect the whole answer to be empty,
  since the lead saw an unknown tag make the query print nothing.
- RPM 6 may refuse `rpmkeys --import` or `--checksig` for a package signed by RPM 4.18's rpmsign with an rsa2048 key.
  F44-good would then fail on the signature line, and the run says nothing about item 7.
- Fedora's awscli2 against moto may need the checksum settings the script exports. A failure there is a setup failure.
