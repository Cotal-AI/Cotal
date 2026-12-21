# Predictions for the item 7 repro at the merged main

Written before any run, for `lab/repro-7b.sh` against a read-only export of main
364538489d1bd8ceda94d2dad8ea108f65bcc215, the squash of #13403.

repro-7.sh showed the defect at b03dc272af. This run shows it is still there after #13403, which changed
build-linux-repository.sh and refresh-linux-repository.sh but kept refresh's digest query at line 131:
`%{SHA256HEADER} %{PAYLOADDIGEST}`.

## What changed from repro-7.sh

- The pinned sha256 values are main 364538489d's: build 89aa20a2…7aed2, publish 1d3ba223…bf65 (unchanged),
  refresh 71dcbe6a…223a. The script refuses any other tree before starting a container.
- The container name prefix is repro7b-.
- Nothing else. The merged build refuses only when COTAL_LINUX_REPOSITORY_PUBLISHED_RPMS or
  COTAL_LINUX_REPOSITORY_PINNED_KEY is set; the setup sets neither. The merged refresh adds
  COTAL_LINUX_REPOSITORY_ALLOW_EXPIRED, which defaults to false and matters only for an expired Release; the setup
  publishes a fresh one. So no setup step meets a refusal the merge added.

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

As in the repro-7 run at b03dc272af, F44-good.log and F44-other.log should be byte-identical: the check prints the same
lines whether or not the rpm is the released one. prep.log shows two different digest pairs under RPM 4.18.
`check-F44.log` shows `payload tags: PAYLOADSHA256`, and `check-U24.log` shows `payload tags: PAYLOADDIGEST`.

## Risks I can name

- None new beyond repro-7's. The repro-7 run at b03dc272af met none of them. The images are pinned by the same tags,
  and the only script that changed on the path these cases take is refresh, in lines the cases do not reach.
