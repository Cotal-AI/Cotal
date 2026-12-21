# Predictions: rpm and dnf5 under a held transaction lock (rpm half of AGTEC-9388)

These predictions were written before the script and before any run. `run-container.sh <out>` reads the table below and
compares every row with what it measures. A row whose own setup fails is reported as SETUP FAILED and is not compared.

## The setup

- The image is pinned by digest: `fedora@sha256:15da97ed9aa94dd3d92c3925eb89520f6c80e07ea7ee24cba848d1f8b6912b3e`, which
  was the digest of the `fedora:44` tag on Docker Hub when this was written.
- The base image has no perl, no `script` and no rpmbuild. Setup installs `rpm-build`, `perl-interpreter` and
  `util-linux-script` from Fedora's repositories. Then every network is disconnected, and the script asserts that
  `docker inspect` shows none before any row runs. The rows themselves run with no network. This is the same pattern as
  the APT control lab (lab/control-apt-pin.sh).
- Setup builds every package in the container with rpmbuild, as noarch with no dependencies:
  - `cotal 1.0.0` (N);
  - `cotal 1.0.1` (N+1), in five variants: `plain` with no %pre; `probe`, whose %pre writes its environment to
    /lab/pre-env and touches /lab/pre-ran; `fail`, whose %pre exits 1; and `publish`, whose %pre is the design's
    linux-preinst. linux-preinst runs `/bin/sh /usr/lib/Cotal/package-update-pre-invoke "$COTAL_PACKAGE_UPDATE_RUN"`
    when the variable is set, and exits 0 when it is not.
  - N and N+1 ship different files, so `rpm -ql cotal` differs between them.
- The hook /usr/lib/Cotal/package-update-pre-invoke is the slice plan's text, as it is. The state folder is
  /var/lib/cotal-package-update.
- Before each part, setup purges cotal and installs N with `rpm -i --nosignature`. In the `publish` rows, last-install.json
  then names P and last-install.new names R.
- The holder is the deb lab's perl process. It holds a POSIX write lock with `fcntl(F_SETLK)` on the path
  `rpm -E '%{_rpmlock_path}'` prints, and writes a ready file once it holds the lock.
- Every command runs with stdin from /dev/null and no terminal, except where R1 gives rpm one through `script`.
- The install command is the worker's: `rpm --nosignature -F <file>`. dnf5 is run as
  `dnf5 -y --nogpgcheck --disablerepo='*' install <file>`.

## What each part records

- `exit`: the exit code, as a bare number. `!0` predicts only that it is not 0. Where a row says "recorded", the code is
  printed in the tally and not predicted.
- `version`: cotal's version afterwards.
- `list`: whether `rpm -ql cotal | sha256sum` is equal to its value before the part.
- `rpmdb`: whether `rpm -q --qf '%{VERSION}-%{RELEASE} %{INSTALLTIME}' cotal` is equal to its value before the part.
- `lockline`: whether the output holds `can't create transaction lock on <lock path> (Resource temporarily unavailable)`,
  with the real path.
- `waitline`: whether the output holds `waiting for transaction lock on <lock path>`.
- `marker`: whether /lab/pre-ran exists.
- `envvar`: whether /lab/pre-env holds `COTAL_PACKAGE_UPDATE_RUN=<the run id>`.
- `pointer`: what last-install.json names, P or R.
- `new`: whether last-install.new is present.
- `attempts`: R8 only, how many attempts the loop made.
- `seconds`: the wall time, an inclusive band.

## The rows

- R0 measures a refusal at the lock. The case holds the lock while `rpm -F N+1 plain` runs. The control is the same
  command with no holder, which installs.
- R1 measures rpm waiting when it has a terminal. The case runs the command under `script -qec`, and the holder releases
  the lock at 5 s. The control is the same timed holder with no terminal, which refuses at once.
- R2 measures dnf5 under the lock. The case runs `dnf5 install` while the holder holds the lock. The control is the same
  with no holder.
- R3 measures F1, whether the caller's environment reaches %pre. The case installs `probe` with
  `COTAL_PACKAGE_UPDATE_RUN` set. The control installs it without the variable.
- R4 measures whether %pre runs without the lock. The case installs `probe` while the holder holds the lock. The control is
  the same with no holder.
- R5 measures F3 and F4, a %pre that exits 1. The case installs `fail`. The control installs `plain`.
- R6 measures the publishing %pre. The case installs `publish` with the variable set. The control installs it without the
  variable.
- R7 measures the publishing %pre under the lock. The case installs `publish` with the variable set while the holder holds
  the lock. The control is the same with no holder.
- R8 measures the retry loop. The loop installs `publish` with the variable set, and each attempt is `rpm -F`. It
  retries, 10 s apart and at most 6 attempts, only when the output holds the lock line and the pointer is still P; any
  other failure ends it. In the case the holder releases the lock at 25 s. The control has no holder.
- R9 measures an administrator's own install. The case installs `publish` without the variable and with no holder; the
  %pre does nothing. The control installs it with the variable set.

R8 corrects RPM-DESIGN.md: with the holder released at 25 s and attempts at about 0, 10, 20 and 30 s, it is the fourth
attempt that installs, not the third.

## The table

Columns are row, part, then the checks as `key=value`, separated by `;`. Only the keys listed are compared. Every other
fact is recorded in the part's facts file.

| row | part | checks |
| --- | --- | --- |
| R0 | case | exit=!0;version=1.0.0;list=equal;rpmdb=equal;lockline=yes;seconds=0-3 |
| R0 | control | exit=0;version=1.0.1;list=differs;rpmdb=differs |
| R1 | case | exit=0;version=1.0.1;waitline=yes;seconds=4-15 |
| R1 | control | exit=!0;version=1.0.0;lockline=yes;waitline=no;seconds=0-3 |
| R2 | case | exit=!0;version=1.0.0;list=equal;rpmdb=equal;seconds=0-10 |
| R2 | control | exit=0;version=1.0.1 |
| R3 | case | exit=0;version=1.0.1;marker=present;envvar=yes |
| R3 | control | exit=0;version=1.0.1;marker=present;envvar=no |
| R4 | case | exit=!0;version=1.0.0;marker=absent;lockline=yes |
| R4 | control | exit=0;version=1.0.1;marker=present |
| R5 | case | exit=!0;version=1.0.0;list=equal;rpmdb=equal |
| R5 | control | exit=0;version=1.0.1 |
| R6 | case | exit=0;version=1.0.1;pointer=R;new=absent |
| R6 | control | exit=0;version=1.0.1;pointer=P;new=present |
| R7 | case | exit=!0;version=1.0.0;pointer=P;new=present;lockline=yes |
| R7 | control | exit=0;version=1.0.1;pointer=R;new=absent |
| R8 | case | exit=0;version=1.0.1;pointer=R;new=absent;attempts=4;seconds=28-45 |
| R8 | control | exit=0;version=1.0.1;pointer=R;attempts=1;seconds=0-10 |
| R9 | case | exit=0;version=1.0.1;pointer=P;new=present |
| R9 | control | exit=0;version=1.0.1;pointer=R;new=absent |

That is 10 rows and 20 parts.

The exit codes of R0, R2, R4, R5 and R7 are recorded and not predicted, as the review asked. Only `!0` is predicted for
them. R3's `envvar=yes` is the inferred answer to F1. If it comes out `no`, the design changes to the run-file route
(RPM-DESIGN.md §4), and the mismatch is what says so.
