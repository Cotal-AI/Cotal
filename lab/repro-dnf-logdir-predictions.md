# Predictions for the item 4 repro: the worker's dnf5 log

Written before any run, for `lab/repro-dnf-logdir.sh` against a read-only export of main
364538489d1bd8ceda94d2dad8ea108f65bcc215. The script pins package-update's sha256 (a6d8b9c1…dcd9) and refuses any other
tree before starting a container.

AGTEC-9355 item 4: "dnf5 may write `/var/log/dnf5.log` as root outside the updater's state folder. `dnf_base` … sets no
`logdir`. … first confirm on a Fedora/DNF5 container that a run writes that log, then add `--setopt=logdir=$work`."

## What runs

One fedora:44 container, as root. A local file:// repository holds cotal 1.0.1, signed, with a signed repomd.xml, and
cotal 1.0.0 is installed. The worker's rpm path runs from rpm_dnf to the download, using the shipped functions rpm_dnf,
rpm_candidate, rpm_decision, run, newer and version, and the shipped download line, cut from package-update by name.
These are stubbed, and none of them calls dnf:
- fail, record, receipt and at_stage, which append to the case's worker log;
- app and key, set to the lab's repository file and key;
- installed_version, `rpm -q` as shipped.

The three dnf calls are:
- `repoquery --refresh`;
- the `--assumeno upgrade` decision;
- `download`.

Before each case, the script removes every /var/log/dnf* file, so the before-snapshot is empty.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `tally.txt`: `reproduced item4=yes control C=pass`
- `cases.txt`, 2 lines:
  - `W exit=0 downloaded=1 decision="positive" /var/log dnf files that appeared or grew: [/var/log/dnf5.log]`
  - `C exit=0 downloaded=1 decision="positive" /var/log dnf files that appeared or grew: [] scratch: [dnf5.log]`
- `C.control-diff` holds one added line: `dnf_base+=(--setopt=logdir=/lab/scratch-log)`, before the shipped dnf_opts line.

## Each case

| Case | dnf_base | /var/log after | Elsewhere |
| --- | --- | --- | --- |
| W | as shipped | /var/log/dnf5.log appears, non-empty, owned by root | — |
| C | shipped + `--setopt=logdir=<scratch>` | no dnf file | <scratch>/dnf5.log, non-empty |

- In W, the decision is `positive`: the transaction lists cotal 1.0.1 and nothing is excluded. One rpm is downloaded.
  That shows the three calls ran to the end, so the log comes from all three, not from a call that failed early.
- I predict dnf5.log only. DNF5 also has a librepo log, which may be written to the same logdir as `dnf5.librepo.log`
  (or `dnf.librepo.log`). If it appears, W lists it too, and in C it is in scratch, not /var/log. The tally counts
  dnf5.log only, so another file there does not change the verdict.

## Risks I can name

- dnf5 may ask to import the repository key into the rpm database on the first repoquery. The worker's `-qy` answers
  yes. If the key were refused, W would end at `fail signature` and `downloaded=0`, and the tally reads `no`, with the
  log showing why.
- If dnf5 on fedora:44 wrote no log at all with this configuration, W would show `[]`. That would mean item 4 does not
  reproduce, and I'd say so rather than fix.
- The control changes one line in the function's text. Its diff is kept in `C.control-diff`, so you can read what C ran.
