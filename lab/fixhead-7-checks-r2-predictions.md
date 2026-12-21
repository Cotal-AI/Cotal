# Predictions for the repository checks at the item 7 fold head

Written before any run, for `lab/fixhead-7-checks.sh` at its second version, against a read-only export of
lane/linux-refresh-rpm-digest at 6cbca74fc9506cfd3b12f2f7db98bc7efc8f95de (parent e9a09b894bf0bdb72c178d3ab88a36ad3206f588).
The first version's predictions stay in `fixhead-7-checks-predictions.md`. Its run at e9a09b894b held them.

## What changed

The fold commit changes only `check-linux-repository.sh`'s shared_rpm_digests: its comment, a check of the pair against
rpm's own header and payload tags, the removal of the grep for refresh's two assignment lines, and the PASS text. The
lab changes only:
- the pin for check-linux-repository.sh, now c85f9473…7938; build, refresh and rpm-digests.sh are unchanged;
- the head named in its header and refusal;
- the PASS text it counts, now `PASS: rpm_digests reads this rpm's header and payload digests, and build and refresh both
  source it and read none of their own`.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `tally.txt`:
  - `check apt: exit=0 PASS lines=5`
  - `check rpm: exit=0 PASS lines=10 shared_rpm_digests=1`
  - `kept cells ubuntu: exit=0 PASS lines=7 RPM version 4.18.<n>`
- `rpm-pass-lines.txt`: 10 PASS lines and no FAIL line. The 7th is the new text above; the other nine are the first
  run's, in the same order.

## The new checks on fedora:44 (RPM 6.0.x)

- `rpm -qp --queryformat '%{SHA256HEADER}'` gives 64 hex.
- `%{PAYLOADSHA256}` gives 64 hex, so it is the payload tag. PAYLOADDIGEST is not tried.
- rpm_digests' two fields equal those two answers, and they differ.
- The non-package refusal line still appears once.

On ubuntu:noble-20261214 (RPM 4.18) the keep cells are unchanged and do not run shared_rpm_digests.

## Risks I can name

- On RPM 6, if the payload tag were unknown, rpm would print nothing with exit 0, which the 64-hex test rejects before it
  tries the next name. A loop that took the first tag's answer without checking it would be the bug this round
  removes. The predicted result is the same either way, because PAYLOADSHA256 answers.
