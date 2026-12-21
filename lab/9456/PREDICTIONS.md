# Predictions for lab/9456/lab.sh

Written before the lab script and before any run. Every value is a literal. A part passes only when every check in it holds,
and a row passes only when its case and its control both pass.

## The lock, from rpm's source

The source is rpm at master b87011b8945fa7a323a48a3717598b1b28595357. The lab prints the image's own rpm and dnf5 versions
on its `COUNT setup` line.

- An install takes the transaction lock only when it is not a test. In lib/transaction.cc :1808-1809,
  `rpmtxnBegin(ts, RPMTXN_WRITE)` is called unless `RPMTRANS_FLAG_TEST` is set. So `rpm -F --test` takes no lock.
- lib/rpmts.cc :1165-1169: the lock's path is `%{_rpmlock_path}`. macros.in :729 sets it to `%{_dbpath}/.rpm.lock`.
  RPMTXN_WRITE asks for RPMLOCK_WRITE (:1151).
- lib/rpmlock.cc :82-91: the lock is a POSIX record lock on the whole file through `fcntl`, of type `F_WRLCK` for a write.
  The command is `F_SETLK`, or `F_SETLKW` only when the caller asks to wait.
- lib/rpmlock.cc :131-147, rpmlockAcquire:
  - `maywait = isatty(STDIN_FILENO)` (:135);
  - when the lock is busy and stdin is a terminal, rpm logs `waiting for transaction lock on <path>` (:141) and waits;
  - otherwise it logs `can't create transaction lock on <path> (Resource temporarily unavailable)` (:146) and gives up.

The holder is a real rpm transaction, so the lock is the kind rpm takes by construction. It installs a package `lockholder`
whose %pre touches /lab/held and then sleeps. %pre runs inside the transaction, after the lock is taken (transaction.cc
:1808), so the lock is held from the moment /lab/held appears until the sleep ends. A part starts its command only after
/lab/held appears, within 10 s. If it never appears, the part is NOT REACHED.

## Setup, a separate named step with the network

- The image is `fedora@sha256:15da97ed9aa94dd3d92c3925eb89520f6c80e07ea7ee24cba848d1f8b6912b3e`, the `fedora:44` digest
  that lab/9435 used. It has rpm and dnf5.
- The network is used only by the step `setup`, which runs one container with the default network. It installs `rpm-build`,
  `util-linux-script` (for `script`), and `util-linux-core` and `gawk` (the worker's `flock` and `awk`) from Fedora. It builds three packages with rpmbuild:
  - `cotal 1.0.0` and `cotal 1.0.1`, for the machine's own arch, as the worker checks;
  - `lockholder 1.0`, noarch, with the %pre above.

  Then it installs cotal 1.0.0 with `rpm -i --nosignature`. It copies in the worker and the R3 stand-ins, which are linked in
  only in R3's containers.
- The setup container is committed to a local image, and every part runs from that image in its own container with
  `--network none`. The script checks that each one's network mode reads `none` before the part runs.
- At the end, every container is removed by its recorded id, and so is the committed image. If the setup fails, no row runs
  and every row is NOT REACHED.

## What each part records

- `exit`: the command's exit code.
- `ms`: its wall time in milliseconds.
- `version`: cotal's version afterwards.
- `lockline`: whether its output holds `can't create transaction lock on <path> (Resource temporarily unavailable)`, with the
  path `rpm -E '%{_rpmlock_path}'` prints.
- `waitline`: whether its output holds `waiting for transaction lock on <path>`.

Every command runs with stdin from /dev/null, and with no terminal except under `script`.

## The rows

**R0: `rpm --nosignature -F cotal-1.0.1.rpm`, stdin /dev/null**
- Case, with the holder sleeping 30 s: exit `1`, ms at most 3000, version `1.0.0`, lockline `yes`, waitline `no`.
- Control, with no holder: exit `0`, ms at most 10000, version `1.0.1`, lockline `no`.

**R1: the same command under a terminal, `script -qec "<command>" /dev/null`**
- Case, with the holder sleeping 8 s: exit `0`, ms from 4000 to 20000, version `1.0.1`, waitline `yes`.
- Control, with no holder: exit `0`, ms at most 10000, version `1.0.1`, waitline `no`.

**R2: `dnf5 -y --nogpgcheck --disablerepo='*' install cotal-1.0.1.rpm`, stdin /dev/null**
- Case, with the holder sleeping 30 s: exit `1`, ms at most 15000, version `1.0.0`. dnf5 does not wait (dnf5 issues 2186
  and 2998).
  - `lockline` and `waitline` are recorded and not predicted, since how dnf5 passes on rpm's log is not read here.
  - Of the predictions, exit `1` is the least sure. A mismatch on it alone still shows that dnf5 did not install.
- Control, with no holder: exit `0`, ms at most 30000, version `1.0.1`.

**R3: the real worker's install_rpm, `package-update install`**

The worker is `desktop/src-tauri/installers/linux-update/package-update` from the lab's own checkout. It runs as root, with
`INVOCATION_ID` set, stdin /dev/null and no systemd, as lab/9451 runs it. It is set up this way:
- /usr/lib/Cotal/package-format reads `rpm`; the key file and cotal.repo are empty files.
- Two package tools are stand-ins:
  - `dnf` points to a script named `dnf5`. For `--version` it prints `dnf5 version 5.2.17.0`. `repoquery` prints `1.0.1`.
    `download` copies cotal-1.0.1.rpm into the working folder. `--assumeno upgrade` prints one transaction row for cotal
    1.0.1-1 on the arch and exits 1, which the worker reads as positive. Any other call exits 1.
  - `rpmkeys` exits 0.
- `rpm` is the real one, so `rpm -F --test` and `rpm -F` are the measured commands. `rpm -q` and `rpm -qp` are real as well.
- The worker's reads before the install take no transaction lock: `rpm -q`, `rpm -qp`, and `rpm -F --test` (transaction.cc
  :1808). So they run beside the holder. The holder is a real transaction, so the rpmdb is open in another process. If one of
  those reads fails, run 1 ends before stage install with changed `no`. That shows up as a mismatch on stage and changed, and
  it is itself a finding.

Each part runs the worker twice, as two runs with different ids.
- Case: the holder sleeps 30 s. Run 1 starts after /lab/held appears. Once run 1 has ended, the lab waits for the holder to
  end (at most 60 s), then starts run 2.
  - Run 1: exit `1`, ms at most 20000, and lockline `yes` in its output. Its run file reads `"state":"ended"`,
    `"stage":"install"`, `"outcome":"failed"`, `"code":"install"`, `"changed":"maybe"`. last-install.json names run 1,
    last-installed.json is absent, and the version is `1.0.0`.
  - Run 2: exit `0`. Its run file reads `"outcome":"refused"`, `"code":"unresolved"`. So installs are paused.
- Control, with no holder:
  - Run 1: exit `0`, ms at most 30000. Its run file reads `"state":"ended"`, `"stage":"install"`, `"outcome":"installed"`,
    `"code":null`, `"changed":"yes"`. last-install.json and last-installed.json both name run 1, and the version is `1.0.1`.
  - Run 2: exit `0`. Its run file reads `"outcome":"none"`, `"code":null`.

## Output and tally

The script prints only fixed labels, codes, counts and versions. The run file fields it prints are the worker's own fixed
words. One `COUNT setup` line gives the rpm and dnf5 versions. Each row gets one `COUNT` line with its measured values for
both parts, and a `✓` or `✗ FAIL` line. The last line is the tally:

`lab-9456: rows=4 passed=4 failed=0 not-reached=0`

The script exits 0 only when every row passes. A run takes about 4 minutes: the setup takes 1 to 3 minutes, depending on
the mirror, and the rows about 90 s, mostly R3's wait for its holder.
