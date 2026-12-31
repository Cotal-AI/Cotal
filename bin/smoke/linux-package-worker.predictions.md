# Predictions for bin/smoke/linux-package-worker.smoke.ts

## The deb install through apt-get, its lock wait and its Pre-Invoke hook (W107-W116)

Written before the change and before any run. The base is main 9177c76c76eddfe105503a3edfd41fb01359099f.

### The change these cells test

The worker's deb install stops calling `dpkg --install` and calls apt-get instead:

`timeout -k 30 900 apt-get <apt_opts> -y -o DPkg::Lock::Timeout=300 -o "DPkg::Pre-Invoke::=/bin/sh /usr/lib/Cotal/package-update-pre-invoke <run id>" --only-upgrade --no-remove --no-install-recommends install ./<file>`

- The worker no longer writes last-install.json itself before the install. It writes last-install.new. A new file shipped
  beside the worker, /usr/lib/Cotal/package-update-pre-invoke, moves last-install.new into place. apt runs it as
  DPkg::Pre-Invoke after it holds the dpkg locks and before it starts dpkg. The hook exits non-zero unless last-install.json
  then names the run, and apt then starts no dpkg.
- When apt exits 0 and last-install.json names the run, the worker goes on as before: it checks the version, then records
  the run installed.
- Otherwise:
  - If last-install.json names the run, or can't be read, dpkg may have run. The run fails `install` with changed maybe, as
    a failed install does on main.
  - Otherwise dpkg never started for this run. The worker removes last-install.new. If apt exited 0 anyway, it fails
    `install` with changed maybe. Otherwise it reads the installed version again, under its own lock.
    - Unless that version is the one from before, with package status installed, it fails `install` with changed maybe.
    - When it is, the last `E: ` line of apt's error output picks the code. Either of the two lines apt prints when it
      couldn't get a dpkg lock gives `busy`. Any other line, or none, gives `install`. Both end at stage install with
      changed no, and the receipt's reason is the same word.

### The stand-in

The stand-in apt-get gains an install arm for `install ./<file>` without `--simulate`. The `dpkg --install` arm goes, since
the worker no longer calls it. The arm works in these steps:

1. It logs the file path, as the dpkg arm did. It also logs one line to /run/standin.apt:
   `apt-install timeout=<the DPkg::Lock::Timeout value> hook=<exact|other>`. The hook is `exact` when the Pre-Invoke value
   is `/bin/sh /usr/lib/Cotal/package-update-pre-invoke <INVOCATION_ID>`.
2. With STANDIN_LOCK set to `frontend` or `inner`, it sleeps 1 s. If STANDIN_LOCK_FOR is at most the timeout, the lock was
   released in time and it goes on. Otherwise:
   - with STANDIN_OTHER_INSTALL set, it records that version as installed, as another package manager would have;
   - it prints the lines apt prints when it can't get the lock, and exits 100. For frontend, the lines are
     `E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242 (apt-get)` and then
     `E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?`. For inner,
     they are `E: Could not get lock /var/lib/dpkg/lock. It is held by process 4242 (dpkg)` and then
     `E: Unable to lock the administration directory (/var/lib/dpkg/), is another process using it?`.
3. With STANDIN_SKIP_HOOK set, it exits 0 and does nothing else.
4. Two faults can be set before the hook runs. STANDIN_HOOK=missing removes the hook file, and STANDIN_HOOK=no-new removes
   last-install.new.
5. It runs the Pre-Invoke value with `sh -c`, as apt does, so the real hook file runs. If the hook exits non-zero, the arm
   prints `E: Problem executing scripts DPkg::Pre-Invoke '<value>'` and `E: Sub-process returned an error code`, and exits
   100.
6. It logs a `hook` event. After that it does what the dpkg arm did: an `install` event, STANDIN_INSTALL_WAIT,
   STANDIN_INSTALL_EXIT (now `E: Sub-process /usr/bin/dpkg returned an error code (1)` and exit 100),
   STANDIN_KILL_WORKER, and recording the candidate as installed.

Every box gets the hook file at /usr/lib/Cotal/package-update-pre-invoke, mode 644, copied from the tree as the worker is.

### How a run is shown

Each cell prints one line per run:

`exit=<n> outcome=<o> code=<c> stage=<s> changed=<ch> installs=<n> hooks=<n> last_install=<who> last_installed=<who> pending=<absent|present>`

- `installs` and `hooks` count the stand-in's `install` and `hook` events during that run.
- `who` is R for the run itself and P for the earlier verified install. U is the unresolved earlier install. F is a failed
  install made earlier in the same cell. `absent` means there is no file.
- `pending` says whether last-install.new exists after the run.
- A pointer reads as a run only when its whole text is what the worker's pointer() writes:
  `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"<id>"}` and a newline. Any other text reads `other`.
- The five cells that promise both pointers as they were (W108, W109, W111, W112 and W115) add three fields to their
  case's first line:
  - `pointers_kept` is 1 when the bytes of last-install.json and last-installed.json after the run equal their bytes before
    it, read whole;
  - `compare_control` is the control. After the run, the cell writes a copy of last-install.json's earlier text with the
    same run and kind `wrong` to /run/pointer-control.json, outside the state folder. It sets the field to 1 when the same
    comparison calls that copy changed;
  - `control_reads` is how the pointer reading reads that copy, which must be `other`.

Every run after P offers 0.208.0, and every run after U offers 0.209.0. Each cell's control runs in its own container. A
lock "held N s" is the stand-in's STANDIN_LOCK_FOR=N: nothing sleeps for N s. A cell passes only when every line equals its
literal below.

The two shapes most rows use:
- installed: `exit=0 outcome=installed code=null stage=install changed=yes installs=1 hooks=1 last_install=R last_installed=R pending=absent`
- busy: `exit=1 outcome=failed code=busy stage=install changed=no installs=0 hooks=0 last_install=P last_installed=P pending=absent`
- busy, kept: `exit=1 outcome=failed code=busy stage=install changed=no installs=0 hooks=0 last_install=P last_installed=P pending=absent pointers_kept=1 compare_control=1 control_reads=other`

### Cells

| cell | case | case line(s) | control | control line |
| --- | --- | --- | --- | --- |
| W107 | after P, no lock | installed, and /run/standin.apt is the one line `apt-install timeout=300 hook=exact` | (the cell is the control for the rows below) | - |
| W108 | after P, the frontend lock held 400 s | busy, kept, with the receipt's reason `busy` | the frontend lock held 5 s | installed |
| W109 | after P, the inner lock held 400 s | busy, kept, with the receipt's reason `busy` | the inner lock held 5 s | installed |
| W110 | after P, a busy run (frontend, 400 s), then a plain install with no lock | busy, then installed | after U, a plain install | `exit=0 outcome=refused code=unresolved stage=check changed=no installs=0 hooks=0 last_install=U last_installed=P pending=absent` |
| W111 | after P, the hook file missing | `exit=1 outcome=failed code=install stage=install changed=no installs=0 hooks=0 last_install=P last_installed=P pending=absent pointers_kept=1 compare_control=1 control_reads=other` | after P, no fault | installed |
| W112 | after P, last-install.new missing when the hook runs | the same line as W111 | after P, no fault | installed |
| W113 | after P, the hook publishes and dpkg fails (STANDIN_INSTALL_EXIT=1), then a plain install | `exit=1 outcome=failed code=install stage=install changed=maybe installs=1 hooks=1 last_install=R last_installed=P pending=absent`, then `exit=0 outcome=refused code=unresolved stage=check changed=no installs=0 hooks=0 last_install=F last_installed=P pending=absent` | after P, no fault | installed |
| W114 | after P, the frontend lock held 400 s while another package manager installs 0.207.5 | `exit=1 outcome=failed code=install stage=install changed=maybe installs=0 hooks=0 last_install=P last_installed=P pending=absent` | the same lock with no other install | busy |
| W115 | after U, the administrator install with the frontend lock held 400 s, then a plain install | `exit=1 outcome=failed code=busy stage=install changed=no installs=0 hooks=0 last_install=U last_installed=P pending=absent pointers_kept=1 compare_control=1 control_reads=other`, then `exit=0 outcome=refused code=unresolved stage=check changed=no installs=0 hooks=0 last_install=U last_installed=P pending=absent` | after U, the administrator install with no lock | installed |
| W116 | after P, apt exits 0 without running the hook | `exit=1 outcome=failed code=install stage=install changed=maybe installs=0 hooks=0 last_install=P last_installed=P pending=absent` | after P, no fault | installed |

What each row shows:
- W108 and W109: a lock still held when the wait ends starts no install, leaves both install pointers as they were, and the
  run says `busy`.
- W110: a busy run doesn't pause later installs. Its control shows that an unresolved install does pause them.
- W111 and W112: a hook that can't publish the pointer stops apt before dpkg. The run says `install` with changed no.
- W113: once the hook has published, a failure is today's failed install, with changed maybe. It pauses.
- W114: a lock line alone isn't proof. When the installed version moved, the run says `install` with changed maybe. Its
  pointer was never published, so it doesn't pause.
- W115: a busy administrator install leaves an existing pause exactly as it was.
- W116: apt's exit 0 without the hook is never read as an install.

After review: the five cells that promise both pointers as they were first compared only the run each pointer names, so a
pointer rewritten with another kind but the same run read as kept. They now compare both files' whole bytes, read a pointer
as a run only in the exact form pointer() writes, and carry a control: a copy with the same run and another kind, which the
comparison calls changed and the reading reads `other`. The other five cells' lines are unchanged. The count stays 112.

### The rest of the suite

- W67's name changes from "reaches dpkg-deb and dpkg as ./<name>" to "reaches dpkg-deb and apt-get as ./<name>". Its check
  is the same: at least 4 paths, each `path ./-cotal_0.207.0_amd64.deb`.
- Every other cell keeps its name and its expectation. The deb installs now reach the stand-in through apt-get, which runs
  the hook first and then writes the same `install` event and version. W9, W36 and W37's stop happens after the hook, so
  last-install names the run, as on main. W76, W83 and W84's failed or stopped installs are the same.
- EXPECTED_CELLS goes from 102 to 112. That counts against main 9177c76c, which has 102 cells. The cells are numbered from
  W107 because another change to this file adds W98 to W106. Whichever of the two merges second adds the other's count.
- Predicted: `linux-package-worker.smoke: 112 passed, 0 failed, 0 not reached`.

### Not in this suite

- desktop/scripts/check-linux-package-lifecycle.sh: its fixture packages gain the hook file, installed with mode 644. After
  the first install it checks that `stat -c '%U:%G %a'` reads `root:root 644` for /usr/lib/Cotal/package-update and
  /usr/lib/Cotal/package-update-pre-invoke.
- scripts/linux-package-update-proof.mjs: the hook joins the updater files that must be present after the real package
  installs. The proof prints `hook file: real=root:root 644 symlink=refused` when the hook is a regular file owned by uid 0
  and gid 0 with mode 644 and a symlink to it is refused, and fails otherwise (see the last section).
- desktop/scripts/prepare-linux-repository.mjs: the hook joins `common`, so both the deb and the rpm ship it. The rpm
  install never runs apt-get, so nothing there invokes it.

No reader changes here. The readers that accept `busy` are a separate change, which this one follows.

After main was taken in at 45fd344db7763167eae6aac39b0307133b6ac2dd, both readers accept `busy`. The run file a busy run writes is
failed, code busy, at stage install with changed no, in mode install, scheduled or admin-install. Both readers read it as
valid: linux_update_record.rs CODES :44 and the failed arm :92, and update-linux-runs.ts CODES :32 and failedChanged :65. The
window then shows the busy sentence, and `cotal update` reports it as a failure with exit 5, as the docs say. No cell in this
suite reads a run file through either reader: every cell compares the run file's own fields. So no cell's line, name or count
changes with the merge, and the suite stays at 112 cells, all predicted to pass.

## After the second review: what busy promises, and the proof's hook check

Written after the review and before the change, and before any run. The base is a801d9a73c0f0d1161003272fb4a9ee3934d89f3.

A busy run is recorded while another process still holds the dpkg lock. That process may still change the installed version
after the worker's re-read. So the promise is about the run, not the package: the run starts no install, it leaves its records
as they were, and it is recorded as `busy`, which adds no pause. The hook proves exactly that: last-install.json names a run
only when dpkg may have run for it. There is no behaviour change. W114 and the re-read stay as they are, and every cell line
and the count of 112 are unchanged.

The sentences, as they become:
- The changeset: "On Linux with the `.deb` package, an update now waits up to five minutes when another software update is
  running. If that update is still running, this update stops without installing, says so, and doesn't pause later updates."
- docs/cli-installation.mdx, the deb paragraph: "On a `.deb` package, the updater installs through `apt-get`, which waits up to
  five minutes for another software update to release the package lock. If the lock is still held, the run starts no install,
  leaves its records as they were, and is recorded as `busy`, which adds no pause. The process holding the lock can still
  change the installed version afterwards."
- package-update's after_apt comment: the re-read only makes the run more cautious. A version that already differs when read
  again is a failed install, changed maybe. It can't see a change the lock's owner makes after it. "nothing proves cotal
  unchanged" goes.
- This file, W108 and W109's line under "What each row shows": "a lock still held when the wait ends starts no install,
  leaves both records as they were, and the run says `busy`."

The proof's hook check (scripts/linux-package-update-proof.mjs) reads the hook with lstat, not stat. It trusts owner and mode
only when the path itself is a regular file, so a symlink to a root:root 0644 file is refused. Its control: a symlink in the
proof's own temp folder pointing at the real hook, refused by the same check that accepts the real path. The proof prints one
line with both outcomes:

`hook file: real=root:root 644 symlink=refused`

and fails unless the real path reads `root:root 644` and the symlink reads `refused`. Any other real reading prints `other`.
The line replaces `hook file: root:root 644` above.

Predicted: the worker suite at 112 passed, 0 failed, 0 not reached, unchanged.

## After the third review: what a busy run writes, the hook's folders, and the receipt's reason

Written after the review and before the change, and before any run. The base is 901cad78ea58fcdec70fbd65a2523ead21833757.

### What a busy run writes

A busy run writes its receipt and its run record before it exits (package-update unchanged(), `receipt failed` then `record
ended failed`). Only the two install pointers stay as they were. The section above quotes the second review's docs sentence,
"leaves its records as they were", as it was. The docs now say:

"On a `.deb` package, the updater installs through `apt-get`, which waits up to five minutes for another software update to
release the package lock. If the lock is still held, the run starts no install, writes its receipt and its run record, and
leaves the install pointers (last-install.json and last-installed.json) as they were. It is recorded as `busy`, which adds no
pause. The process holding the lock can still change the installed version afterwards."

The changeset doesn't make the claim and is unchanged. No cell line changes.

### The proof's hook check walks the hook's folders

The hook file alone being root's own 0644 does not keep another user from replacing it: a folder above it that the user can
write lets them rename the file away and put another in its place. So hookReading reads the hook with lstat (a regular file,
uid 0, gid 0, mode 0644), then lstats each folder from the hook's parent up to `/`. Each must be a real folder, not a symlink,
owned by uid 0, with no group or other write bit. Any failure reads `refused`.

Its controls, in the same run:
- a symlink to the real hook in the proof's own temp folder reads `refused`, as before;
- a root-owned 0644 copy of the hook in a folder that is root's own but mode 0777 reads `refused`. The folder is
  /var/lib/cotal-proof-hook-control, made with `sudo mkdir` (not -p): a path that already exists makes the proof refuse, rather
  than reuse it. It is removed by that exact path in a `finally`, so a failed assertion still cleans up. It can't sit in the
  temp folder: /tmp is writable by every user, so the copy would be refused because of /tmp, not because of the folder.

The line, replacing `hook file: real=root:root 644 symlink=refused`:

`hook file: real=root:root 644 parents=root-only symlink=refused copy=root:root 644 writable_parent=refused control_removed=1`

- `real` is the hook file's own reading, and `parents` its folder walk. A real path whose folder chain fails prints
  `parents=refused`, with `real` still `root:root 644`, and the proof fails.
- `copy` is the control copy's own file reading, so `writable_parent=refused` (the whole check on the copy) can only come from
  its folder walk.
- `control_removed=1` says the control folder is gone after the `finally`. The finally's removal stays a plain call that never
  masks the first error, and the proof reads the folder's absence after it.

The proof fails unless all six read so.

### The receipt's reason

The proof's receipt line reads the reason through a new pure function in linux-package-update-grade.mjs,
receiptReasonWord(text), which takes the receipt file's text. It gives the reason when it is one of available, signature,
locked, network, metadata, install, unsupported and busy, and `none` otherwise: an empty reason, text that does not parse, or an
unknown word. That is the proof's reading today, with busy added. The proof calls it at the receipt line.

New test in scripts/linux-package-update-grade.test.mjs, "the receipt's reason reads busy, and an unknown reason reads none".
It has 2 rows, and asserts that count:

| row | receipt text | reads |
| --- | --- | --- |
| busy | `{"reason":"busy"}` | `busy` |
| control | `{"reason":"bogus"}` | `none` |

It runs in `smoke:desktop-linux-split`, which gains this one test. Every other test there keeps its result.

Predicted: the worker suite at 112 passed, 0 failed, 0 not reached, unchanged.

## After main took the install lock change in (5eab8a723db5eff23965679c255d881815e41f9a)

Written before the merge and before any run. The base is 8a67439d6fca26df12920182999335e8b64bae23.

Main now holds the change that lets only root open the install lock, with its own cells W98 to W106 and W117 to W119 in this
suite and EXPECTED_CELLS at 114. This change takes main in by a merge, not a rebase. The suite then holds both sets of cells:
main's 114 and this change's 10 (W107 to W116), so EXPECTED_CELLS is 124.

- Every line of W98 to W106 and W117 to W119, their names, COUNT literals and header lines, is as on main.
- Every line of W107 to W116 is as on this branch, as predicted above.
- The worker, package-update, auto-merges: main's lock lines and this change's install lines are apart.

Predicted: `linux-package-worker.smoke: 124 passed, 0 failed, 0 not reached`.

## The worker records its own end before the install stage (W120-W129)

Written before the change and before any run. The base is main 8097574c693d004f63986cac2df1075e86121ca9.

### The change these cells test

Today a run that ends before the install stage without writing an ended record leaves its file waiting or running: a lock wait
that runs out (`flock -w 600 9` has no handler, so `set -e` ends the run with flock's status 1), a command that fails under
`set -e`, or a SIGTERM, SIGINT or SIGHUP. The readers cannot tell such a file from a run still going, so they say the update's
result is unknown. After this change the worker records its own end, while it is still running:

- One EXIT trap, set right after the run's first record (waiting at lock). It replaces the trap that removed the work folder,
  and removes that folder itself.
- When the run exits before stage install and nothing has written an ended record, the trap writes one: outcome failed, changed
  no, at the run's current stage. The code is `lock-wait` when the lock wait ran out (flock exited 1, which flock(1) gives for
  a -w timeout), and `stopped` for any other exit.
- SIGTERM, SIGINT and SIGHUP exit 143, 130 and 129, through the same trap.
- At stage install the trap writes nothing, as today. Once an ended record is written, by any path, it never writes another.
- Before the run's first record, and for enable and disable, there is no trap, so nothing is written.
- On rpm, `at_stage install maybe` now comes before last-install.json is written, so a run stopped between the two reads as
  running at install, changed maybe, not as stopped before install.
- No receipt.json is written for either code.
- A SIGKILL ends the run with nothing written, as today.

### Rig additions

- A flock stand-in at /usr/sbin/flock (ahead of /usr/bin/flock on the worker's PATH). For the worker's own call on descriptor 9
  it runs the real flock with `-w 600` replaced by `-w $STANDIN_FLOCK_WAIT`, or exits `$STANDIN_FLOCK_EXIT` without waiting.
  Every other call runs the real flock. It writes no log.
- The stand-in's apt-get download waits while /run/hold-download exists, after writing /run/standin-downloading.
- A signal is sent to the worker's process group, as systemd's stop sends it to every process of the unit: `kill -<SIG> -- -<pgid>`,
  with the worker started under `setsid` so its pid is the group id.
- A root holder of the lock, started before the run with `flock -x`.

### Rows

| cell | setup | expected | control |
| --- | --- | --- | --- |
| W120 | a root holder keeps the lock, STANDIN_FLOCK_WAIT=2, check mode | exit 1; the run file ended, failed, code lock-wait, stage lock, changed no; no package tool call | the holder releases after 1 s: the check ends newer-available |
| W121 | STANDIN_FLOCK_EXIT=2, check mode | exit 2; ended, failed, stopped, stage lock, changed no | W120's own run: lock-wait, not stopped |
| W122 | /usr/lib/Cotal/package-format removed after the container is prepared, check mode | exit non-zero; ended, failed, stopped, stage check, changed no; no package tool call | the file present: newer-available |
| W123 | rpm install, a /usr/sbin/mkdir stand-in that fails for a path ending in /keys | exit non-zero; ended, failed, stopped, stage verify, changed no; no rpm install call; last-install.json absent | the same rpm install without the stand-in: installed |
| W124 | a root holder keeps the lock, check mode, SIGTERM to the group once the run file reads waiting | exit 143; ended, failed, stopped, stage lock, changed no | the same with SIGKILL: no exit status from bash's trap, and the file still reads waiting, stage lock, changed no |
| W125 | a deb install held in download (/run/hold-download), SIGTERM to the group once /run/standin-downloading exists | exit 143; ended, failed, stopped, stage download, changed no; no install call; last-install.new absent; both pointers as before | the same install with no hold and no signal: installed |
| W126 | as W124 with SIGINT, and in its own container with SIGHUP | exit 130 and 129; each ended, failed, stopped, stage lock, changed no | W124 |
| W127 | a deb install whose stand-in install waits (STANDIN_INSTALL_WAIT=25), SIGTERM to the group once /run/standin-installing exists | exit 143; the run file still reads running, stage install, changed maybe, ended null | STANDIN_INSTALL_EXIT=1: ended, failed, install, stage install, changed maybe, as on main |
| W128 | STANDIN_UPDATE_EXIT set, check mode, under the mv wrapper | exit 1; ended, failed, network, stage check, changed no; the mv log shows exactly one write of the run file with "state":"ended" | the same check with no failure: one ended write, newer-available |
| W129 | `enable` with a root holder keeping the lock, SIGTERM to the group after 1 s | exit 143; no file under runs/ names its id | W2: without INVOCATION_ID nothing is written |

Predicted: `linux-package-worker.smoke: 134 passed, 0 failed, 0 not reached`, with EXPECTED_CELLS 124 to 134. Every COUNT
line of W1-W119 as at the base. Each new cell prints one COUNT line naming its exit, its record's outcome, code, stage and
changed, and its control's.

### W130: a check stopped at stage check, as on the test VM

Written before the change and before any run. The base is e1cc11a43518f26af7151f715254afbf714cdbdd.

Before, on unchanged main: `systemctl stop` on the install unit at stage check → unit failed by signal 15, the record running/check/changed no with no ending, the CLI exit 3 with "Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal."

W130 drives that stop with the check unit, so the record is the one the window reads as check-incomplete (desktop/test/linux-update-own-end.predictions.md row 3). The stand-in's `apt-get update`, which the worker calls at stage check, waits while /run/hold-update exists, after writing /run/standin-updating. Once it does, SIGTERM goes to every process in the worker's session.

| cell | setup | expected | control |
| --- | --- | --- | --- |
| W130 | check mode, `apt-get update` held at stage check, SIGTERM to the session | exit 143; the run file ended, failed, stopped, stage check, changed no; no download call | the same check with no hold: newer-available |

No other row stops a run at stage check by a signal: W122 reaches stopped at check by a failing command, and W124 and W126 signal at the lock. EXPECTED_CELLS goes from 134 to 135. Predicted: `linux-package-worker.smoke: 135 passed, 0 failed, 0 not reached`, with every COUNT line of W1-W129 unchanged.

### The signal order of signalGroup

Written before the change and before any run. The base is e516be95e9e32fb9c8e68e7405395a5bde8cf421.

signalGroup now signals the session leader first, then every other process in its session. The session leader is the worker,
started under setsid, so its pid is the session id; it stands in for the unit's main process, which systemd's stop signals
first. Before this change it signalled the session's processes in the order of a walk over /proc, so the worker could be
signalled last. The worker is not changed.

W127's full line:

`COUNT own_end_term_at_install exit=143 outcome=none code=none stage=install changed=maybe state=running control_exit=1 control_failed_install=1`

W124, W125, W126, W129 and W130 are unchanged, as is every other COUNT line. EXPECTED_CELLS stays 135. Predicted:
`linux-package-worker.smoke: 135 passed, 0 failed, 0 not reached`.

### W131-W136: DNF4 from 4.20

The worker takes a second DNF: `dnf` resolving to dnf-3 from a package of 4.20 or newer, the one in Enterprise Linux 10. The
stand-in's words are the ones DNF 4.20.0 printed on AlmaLinux 10 for the updater's own questions, asked of the published
repository on a hosted runner: an offered upgrade, an offered reinstall, and "No match for argument" with "Error: No packages
marked for upgrade." for a locked and for an excluded version alike.

| cell | setup | expected | control |
| --- | --- | --- | --- |
| W51 | dnf-3 from a 4.14.0 package | exit 1; failed, unsupported, check, changed no; one version read, no dnf call | W131 |
| W131 | dnf-3 from a 4.20.0 package | installed once; four dnf calls, all with the run's own folder as logdir; no `--version`; one download into that folder with the repository's gpgcheck off | W51 |
| W132 | a versionlock entry for cotal | refused, held, check, changed no; three dnf calls, no download | W134 |
| W133 | `excludepkgs=cotal` | as W132 | W131 |
| W134 | a versionlock entry for another package | as W131 | W132 |
| W135 | STANDIN_DNF4_GONE=1: the version isn't offered under any policy | exit 1; failed, metadata, check, changed no; three dnf calls, no download | W131 |
| W136 | W91 on dnf-3 | the administrator unit reinstalls once and ends the pause | a plain check of the same state ends none |

EXPECTED_CELLS goes from 149 to 155. Predicted: `linux-package-worker.smoke: 155 passed, 0 failed, 0 not reached`, with every other
COUNT line as at the base except W51's, whose label and one version read are new.
