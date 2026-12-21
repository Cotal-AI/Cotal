# Predictions: the package lock under the worker's install, real dpkg and apt

Written before the script and before any run. `run-container.sh <out>` reads the table below and compares every row with
what it measures. A row whose setup fails is reported as SETUP FAILED and is not compared.

## The setup

Each image runs as one container with `--network none`:

- `debian:bookworm-20261218`, labelled debian;
- `ubuntu:noble-20261214`, labelled ubuntu.

The script builds three packages inside the container with `dpkg-deb`, none with dependencies, all `Architecture: all`:

- `cotal 1.0.0`, which is N;
- `cotal 1.0.1`, which is N+1. It ships a different file, so its `cotal.list` differs from N's;
- `cotal 1.0.1` whose `preinst` exits 1, used by D1.

Before each row, cotal is purged and N is installed with `dpkg -i`. Each row then records:

- the command's exit code;
- the marker: whether the Pre-Invoke hook ran;
- cotal's `${db:Status-Abbrev}` without blanks, and its version;
- whether `/var/lib/dpkg/info/cotal.list` has the same sha256 as before the row;
- whether `/var/log/dpkg.log` gained lines;
- how many times the hook ran;
- the wall time in whole seconds;
- the row-specific checks in the last column.

The apt command is the install the worker already simulates, without `--simulate`, and with the worker's own isolation:
`APT_CONFIG` names a file that sets `Dir::Etc::Parts` to an empty folder and `Dir::Etc::Main` to `/dev/null`, so no system
hook or setting applies. The command is:

```
apt-get -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=- -o Dir::State::lists=<work>/lists -o Dir::Cache=<work>
  -o Acquire::AllowInsecureRepositories=false -y -o DPkg::Lock::Timeout=20
  -o 'DPkg::Pre-Invoke::=<hook>' --only-upgrade --no-remove --no-install-recommends install <cotal_1.0.1 file>
```

The hook is `touch <work>/dpkg-started && echo x >> <work>/hooks`. In the A5 rows it first publishes the pointer:
`{ [ ! -e <state>/last-install.new ] || mv -fT <state>/last-install.new <state>/last-install.json; } && touch … && echo …`.
Before an A5 row, `last-install.json` names P and `last-install.new` names R.

Every lock holder is a perl process (perl-base is in both images) holding a POSIX write lock with `fcntl(F_SETLK)`, which
is how dpkg and apt take theirs. It is how AGTEC-9388 was reproduced on purpose. The holder writes a ready file once it
holds the lock, and the row starts only after that. The holder releases the lock by exiting:

- the frontend holder locks `/var/lib/dpkg/lock-frontend`;
- the inner holder locks `/var/lib/dpkg/lock`.

The worker's work folder for apt is created as the worker creates it, with `lists/partial` and `archives/partial` added,
because apt's install takes its archives lock under `Dir::Cache`.

The run has no terminal. Every row runs under `docker exec` without `-t`, with stdin from `/dev/null`. A4 also runs under
`setsid -w`.

## Run 1

Run 1 used the command with `-o DPkg::ConfigurePending=false` at d3cf614379. It left cotal unpacked and not configured,
`iU`, on debian rows A0, A1, A4 and A5a, and A0's output says "W: APT had planned for dpkg to do more than it reported back
(2 vs 5)." The combined sha256 of those facts (`cat debian.*.facts | sha256sum`, in name order) is
decd16e79938ada77834a673257004cc2ab4a39feab4dc9684c58021ee5e2191. Every other debian column matched, and D0, A2, D1, A5b
and A5c matched whole. The ubuntu setup stopped on a SIGPIPE from `apt-get --version | head -n 1`, so no ubuntu row ran.
The option is dropped below, and every install row is predicted again for the command without it.

## How often the hook runs

apt runs `DPkg::Pre-Invoke` once per package-manager run, before the loop that calls dpkg once per group of the same
operation (apt-pkg/deb/dpkgpm.cc, `pkgDPkgPM::Go`: `if (RunScripts("DPkg::Pre-Invoke") == false)` comes before "this
loop is runs once per dpkg operation"). Without ConfigurePending=false, the configure step is one more dpkg call in the
same loop, and it is not one more hook run. So the hook count is predicted as 1 on every row where apt reaches dpkg, and 0
where it does not. One count therefore cannot show that dpkg ran once, and the table does not claim it. The idempotent
publish (`[ ! -e new ] || mv`) is what keeps a second hook run harmless, if one happens.

## The rows

- D0 control: today's install command, `dpkg --refuse-downgrade --install`, with the frontend holder. dpkg does not wait
  (`FILE_LOCK_NOWAIT`). It stops at once with exit 2, having changed nothing. Its message names the frontend lock, and the
  worker's lock pattern matches the output through dpkg's note on lock files. That note is in noble's dpkg. That
  bookworm's dpkg 1.21 prints it is the least certain prediction in this table.
- A0 control: the apt command with no holder. It installs and configures N+1, ending `ii`, the hook runs once, and
  dpkg.log names no package other than cotal.
- A1: the frontend holder, released 10 s after the command starts. apt waits, then installs.
- A2: the frontend holder kept past the 20 s timeout. apt exits 100 after about 20 s. The hook never runs, dpkg never runs
  and cotal is unchanged.
- A3, ubuntu only: the inner holder on `/var/lib/dpkg/lock` for 60 s, with the frontend lock free. apt takes the
  frontend lock, waits on the inner one with the same countdown, and exits 100 after about 20 s. Nothing changed.
- A4: A1 under `setsid -w`, with no controlling terminal and stdin from `/dev/null`. apt still waits.
- D1: the apt command with no holder, installing the N+1 whose `preinst` exits 1. dpkg ran, so the marker is present.
  The upgrade fails and cotal stays N, with the same file list. This is why cotal's state alone cannot show that dpkg never
  ran, and why the marker can.
- A5a: the publishing hook with no holder. The pointer is published once and names R, the `.new` file is gone, and
  cotal is N+1.
- A5b: the publishing hook with the frontend holder past the timeout. apt exits 100, the hook never runs, the pointer
  still names P, and the `.new` file is still there.
- A5c: a hook that exits 1, with no holder. apt stops before dpkg with exit 100 and "Problem executing scripts
  DPkg::Pre-Invoke". cotal is unchanged, and the pointer still names P.

## The table

Columns: image, row, exit, marker, status, version, list, dpkglog, hooks, seconds (an inclusive band), checks. A check is
`name=value`, and the checks are separated by `;`. The checks are these:

- `dpkgmsg`: the output holds "dpkg frontend lock" and "locked";
- `regex`: the worker's run() lock pattern `lock (file|directory)|lock.*held|another app|another program`, used with
  `grep -Eiq`, matches the output;
- `others`: the number of packages other than cotal in dpkg.log's new lines;
- `pointer`: what `last-install.json` names, P or R;
- `new`: whether `last-install.new` is present;
- `hookfail`: the output holds "Problem executing scripts DPkg::Pre-Invoke".

| image | row | exit | marker | status | version | list | dpkglog | hooks | seconds | checks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| debian | D0 | 2 | absent | ii | 1.0.0 | equal | none | 0 | 0-3 | dpkgmsg=yes;regex=yes |
| debian | A0 | 0 | present | ii | 1.0.1 | differs | some | 1 | 0-10 | others=0 |
| debian | A1 | 0 | present | ii | 1.0.1 | differs | some | 1 | 9-20 | - |
| debian | A2 | 100 | absent | ii | 1.0.0 | equal | none | 0 | 19-28 | - |
| debian | A4 | 0 | present | ii | 1.0.1 | differs | some | 1 | 9-20 | - |
| debian | D1 | 100 | present | ii | 1.0.0 | equal | some | 1 | 0-10 | - |
| debian | A5a | 0 | present | ii | 1.0.1 | differs | some | 1 | 0-10 | pointer=R;new=absent |
| debian | A5b | 100 | absent | ii | 1.0.0 | equal | none | 0 | 19-28 | pointer=P;new=present |
| debian | A5c | 100 | absent | ii | 1.0.0 | equal | none | 0 | 0-10 | pointer=P;new=present;hookfail=yes |
| ubuntu | D0 | 2 | absent | ii | 1.0.0 | equal | none | 0 | 0-3 | dpkgmsg=yes;regex=yes |
| ubuntu | A0 | 0 | present | ii | 1.0.1 | differs | some | 1 | 0-10 | others=0 |
| ubuntu | A1 | 0 | present | ii | 1.0.1 | differs | some | 1 | 9-20 | - |
| ubuntu | A2 | 100 | absent | ii | 1.0.0 | equal | none | 0 | 19-28 | - |
| ubuntu | A3 | 100 | absent | ii | 1.0.0 | equal | none | 0 | 19-28 | - |
| ubuntu | A4 | 0 | present | ii | 1.0.1 | differs | some | 1 | 9-20 | - |
| ubuntu | D1 | 100 | present | ii | 1.0.0 | equal | some | 1 | 0-10 | - |
| ubuntu | A5a | 0 | present | ii | 1.0.1 | differs | some | 1 | 0-10 | pointer=R;new=absent |
| ubuntu | A5b | 100 | absent | ii | 1.0.0 | equal | none | 0 | 19-28 | pointer=P;new=present |
| ubuntu | A5c | 100 | absent | ii | 1.0.0 | equal | none | 0 | 0-10 | pointer=P;new=present;hookfail=yes |

There are 19 rows: 9 on debian and 10 on ubuntu.

apt's "Waiting for cache lock" line is recorded as seen or not, and is not compared. apt prints it through its progress
display, and with stdout not a terminal apt runs quiet, so whether the line appears is not a prediction made here. The
wall time decides whether apt waited.

Whether the worker's lock pattern matches apt's output on a timeout (A2, A3) is also recorded and not compared. apt drops
each "Could not get lock … It is held by" error between its tries, so its last line may be only "Unable to acquire the
dpkg frontend lock (…), is another process using it?", which the pattern does not match. The proposed design reads the
marker and cotal's state, not this pattern. D0's match is compared, because today's pause depends on it.

## What the rows decide

- A1, A2 and A4 decide whether a bounded native wait works with no terminal.
- A2, A3 and D1 decide whether the marker proves that dpkg never ran.
- A5a to A5c decide whether the hook can publish the pointer, and whether it fails closed.
