# Predictions for the real-APT pin control

Written before any run, for `lab/control-apt-pin.sh` against a read-only export of main
a8b87b0d34892a230ef2e0b418fefd8e9b702ce4. The script pins package-update's sha256 (161f838d…5d25) and refuses any other
tree before starting a container.

## How the worker reads a pin (package-update at a8b87b0d34)

- apt_candidate (:189-212): after `apt-get update` from the updater's own source, it reads `policy_candidate` through
  apt_policy_candidate (:216-223). That runs `apt-cache policy cotal` with the system's preferences, takes the single
  `Candidate:` line, and returns `none` for `(none)`.
- Then it reads `newest`: the same command with `Dir::Etc::Preferences` and `Dir::Etc::PreferencesParts` set to
  /dev/null, its single `Candidate:` line.
- target=newest. If newest equals the installed version, the run ends `none` (:355-369). Otherwise
  (:374) `policy_candidate != target` means refused held, and anything else goes on.
- The worker never reads a pin file. It asks APT's own candidate under the system's preferences, and compares it with
  APT's candidate with preferences off.

### Does the reading look wrong anywhere?

No product bug that I can see. Two things to note, neither of which this change touches:

- `Dir::Etc::sourceparts=-` and the updater's own sourcelist limit the sources, not the preferences. So
  `policy_candidate` is read under the system's real /etc/apt/preferences.d. That is intended: a pin the administrator
  set holds the update.
- A pin that raises cotal to a version newer than the repository offers cannot exist. The repository is the only source.

### P3 (Pin-Priority -1 on 0.207.0)

A -1 priority on 0.207.0 makes APT's candidate 0.206.0, the installed version, while preferences-off still says 0.207.0.
To the worker that is the same comparison as P1: `policy_candidate` (0.206.0) differs from `target` (0.207.0), so held.
The worker treats a version pin and a negative pin no differently, because it reads only the resulting candidate. So P3
would add no branch, and I have not added it. Say if you want it anyway as a second shape of hold.

## The cases

The installed version is 0.206.0, and the repository offers 0.206.0 and 0.207.0.

| Case | Preferences | Candidate under pins | Candidate, preferences off | policy_candidate | newest | Decision |
| --- | --- | --- | --- | --- | --- | --- |
| P0 | none | 0.207.0 | 0.207.0 | 0.207.0 | 0.207.0 | newer |
| P1 | cotal = 0.206.0 at 1001 | 0.206.0 | 0.207.0 | 0.206.0 | 0.207.0 | held |
| P2 | libother = 1.0 at 1001 | 0.207.0 | 0.207.0 | 0.207.0 | 0.207.0 | newer |

The same on debian:12 (APT 2.6.x) and ubuntu:noble-20261214 (APT 2.7.x or 2.8.x).

`apt-cache policy cotal`'s output shape, which the stand-in will copy:

```
cotal:
  Installed: 0.206.0
  Candidate: <version>
  Version table:
     0.207.0 <priority>
        500 file:/lab/repo/apt stable/main amd64 Packages
 *** 0.206.0 <priority>
        500 file:/lab/repo/apt stable/main amd64 Packages
        100 /var/lib/dpkg/status
```

- Under P1, 0.206.0's line carries 1001, and the version table shows the pin.
- Under P2, nothing about cotal changes. APT does not mention a pin for a package it doesn't hold.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `tally.txt`:
  - `debian P0=yes P1=yes P2=yes`
  - `ubuntu P0=yes P1=yes P2=yes`
- `cases.txt`: 6 lines, one per image and case, each with policy_candidate, newest, from, the decision and both
  `Candidate:` lines.

## Risks I can name

- APT on a file:// source copies or links the index into the worker's lists folder. A failed update is
  recorded as `fail network` in the case's worker log, and the tally reads `no`.
- If APT on either image prints `Candidate:` with an epoch or other form, version() would reject it and the case would
  `fail metadata`. Neither repository version has an epoch, so I don't expect it.
- A failed network disconnect is a SETUP FAILED, so no case runs with a network.
