# Predictions for lab/9451/lab.sh

Written before the lab script. Every value is a literal. `nobody` is uid 65534, the non-root user in each container. A row passes
only when every check in it holds. Each row runs in its own fresh container, except where it says otherwise.

How the rows run:
- The image is `debian:12`, pinned by digest, with `--network none`.
- The worker is the real `desktop/src-tauri/installers/linux-update/package-update` at the lab's own checkout, run as root with
  `INVOCATION_ID` set and no systemd, as `bin/smoke/linux-package-worker.smoke.ts` runs it.
- The package tools are small stand-ins that answer a deb check: cotal 0.214.1 installed, candidate 0.214.1, so a run that gets
  past the lock ends `none`.
- A holder is `flock -s -o <file> sleep <seconds>` run as `nobody` (root rows use `-x`), started in the background. It counts as
  held once a root `flock -n` on the file fails, and the worker starts only after that. `-o` keeps the lock in the `flock` process
  alone, so killing it frees the lock.
- A row that needs the lock file first runs one check, which creates it as the worker does (`exec 9>` under umask 022).

## Main, as shipped

**R1, the repro: a non-root holder stalls a check**
- Control first, with no holder: a check exits 0 and its run file reads `ended`, `none`, in under 10 s. That check creates the lock
  file, which reads `644 root:root`.
- Then `nobody` holds the lock for 20 s, and a second check starts:
  - `nobody`'s open succeeds: its holder takes the lock;
  - 5 s after the start, the worker has not exited, and its run file reads `waiting`, stage `lock`, outcome `null`;
  - the worker then exits 0 with `ended`, `none`, at least 14 s after it started.
- Counts: 2 run files.

**R2, the `-w 600` timeout and its record**
- A first check exits 0 and ends `none`; it creates the lock file. Then `nobody` holds the lock for 640 s. A check exits 1, between 600 s and 615 s after it started.
- Its run file still reads `waiting`, stage `lock`, outcome `null`, ended `null`.
- There is no `last-install.json` and no `last-installed.json`.
- Control, in the same container once the holder is killed: a check exits 0, `ended`, `none`.
- Counts: 3 run files (the first check, the timed-out one and the control).

**R3, a timeout does not pause later installs**
- In R2's container after its control: a plain `install`, with the candidate equal to the installed version, exits 0 and ends
  `none`.
- Control, in its own container: `last-install.json` names a run that `last-installed.json` does not (seeded). The same plain
  `install` exits 0 and ends `refused`, code `unresolved`.

**R4, the paused administrator install's `-n`**
- The state is paused: `last-install.json` names a run, and there is no `last-installed.json`.
- The package format is one the worker does not support, so a run that passes the lock ends `failed unsupported`.
- A stand-in `systemctl` answers every unit `inactive`.
- A first check creates the lock file; with that format it exits 1.
- `nobody` holds the lock for 30 s. `admin-install` exits 0 in under 5 s, and its run file reads `ended`, `refused`, code
  `unresolved`, stage `check`, changed `no`.
- Control, in its own container, the same state with no holder: `admin-install` exits 1, and its run file reads `ended`, `failed`,
  code `unsupported`, stage `check`. It passed the lock.

**R5, a held lock blocks the package's removal**
- `nobody` holds the lock for 30 s. The real `linux-prerm remove` exits 1, between 10 s and 15 s after it started. The `removing`
  marker is absent afterwards.
- Control, in its own container, with no holder: `linux-prerm remove` exits 0 in under 5 s, and the `removing` marker is present.

## Option (a), a 0600 lock file

These rows apply the option's mechanism by hand (`chmod`, `mv`) on a lock file the real worker created. No product file is edited.

**A1, a non-root open is refused**
- Control: at `644`, `nobody`'s `flock -n -s` exits 0.
- After `chmod 600`, the same exits 66, flock's code for a file it cannot open.
- A check then exits 0 and ends `none` in under 10 s.

**A2, a descriptor opened before the chmod still holds the lock**
- `nobody` opens and locks the file at `644` and holds it for 25 s. Root then runs `chmod 600` while it is held.
- A new `nobody` open exits 66. That is the control: the chmod took effect.
- A check started after the chmod has not exited 5 s later, and its run file reads `waiting`, stage `lock`.
- It ends `none` at least 14 s after it started.

**A3, the upgrade inside a locked install: chmod in place against replacing the inode**
- A root process holds an exclusive lock on the file for 30 s, as the installing worker does.
- In place: after `chmod 600`, the inode is unchanged, and a root `flock -n` on the path exits 1. One lock.
- Replaced: after a new 0600 file is moved over the path, the inode differs, and a root `flock -n` on the path exits 0. The lock is
  split: two holders at once.
- The two run in separate containers.

## Option (b), the lock in a root-only folder

**B1, a non-root open is refused**
- Control: `nobody`'s `flock -n -s` on `$state/lock` at `644` exits 0.
- With `$state/lock.d` at `700` root and `lock.d/lock` at `644`, `nobody`'s `flock -n -s` on `lock.d/lock` exits 66.

**B2, a stale descriptor on the old path holds nothing at the new one**
- `nobody` holds `$state/lock` for 30 s.
- Control: a root `flock -n $state/lock` exits 1. The old path is still held.
- A root `flock -n $state/lock.d/lock` exits 0.

**B3, the switch during the install that delivers it**
- A root process holds `$state/lock` for 30 s, as the old worker does.
- A new worker that takes only `lock.d/lock`: `flock -n` exits 0. The lock is split.
- Control, a new worker that takes the old path first: `flock -n $state/lock` exits 1. No split.

## Option (c)

Not measured. The containers run no systemd, and section 2 of DESIGN.md says why no systemd setting fits.

## Tally

One line at the end:

`lab-9451: rows=11 passed=11 failed=0 not-reached=0`

R2 waits the full 600 s, so the run takes about 12 minutes. The script exits 0 only when every row passes.
