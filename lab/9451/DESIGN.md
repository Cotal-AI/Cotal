# The Linux updater's lock file: who opens it, and how to keep other users out

Read at main `b9eeaafbe34f36ca86e5a9e3f402c31e577d5c61`. Every `file:line` below is at that commit. This note proposes no product
change. It lists the options and their limits for a ruling, and the lab beside it measures them.

## The problem

The worker serialises its runs with `flock` on `/var/lib/cotal-package-update/lock`. The file is `root:root 0644`, so any local user
can open it read-only, and `flock(2)` takes a lock on a read-only descriptor. A user who holds a shared lock makes every run wait:
the timer's, a check, a plain install and the administrator's.

## 1. Every opener of the lock file

### The worker, `desktop/src-tauri/installers/linux-update/package-update`

- `:3` sets `umask 022` for the whole run.
- `:6` names the folder: `state=/var/lib/cotal-package-update`.
- `:96` writes this run's record as `waiting`, at stage `lock`, before any lock is taken (every mode except enable and disable).
- `:101` opens the lock: `exec 9> "$state/lock"`. That is `open(O_WRONLY|O_CREAT|O_TRUNC, 0666)` on fd 9. Under the umask from `:3`,
  a new file is `0644`. An existing file keeps its mode, and its inode is reused: a truncating open never replaces the file.
- `:102-103`, the paused administrator install only (`:99-100`): `flock -n 9`. If the lock is held, the run ends `refused
  unresolved` at check, changed no, and exits 0.
- `:104-105`, every other mode: `flock -w 600 9`, an exclusive lock that waits up to 600 s. The value is written into the line,
  and no variable sets it. Under `set -e` (`:2`), a timeout makes the worker exit 1 with its record still at `waiting`/`lock`.
- fd 9 stays open until the worker exits, so the lock is held for the whole run, the install command included. Every child
  inherits it: `dpkg --install` (`:313`) and `rpm -F` (`:344`), and through them the package scripts, `linux-postinst` included.

### The package scripts, `desktop/src-tauri/installers/command-line/`

These are wired in `desktop/src-tauri/tauri.linux.conf.json:10-12` (deb) and `:16-18` (rpm).

- `linux-prerm:5` runs only for `remove` (deb) or `0` (rpm). On an upgrade it exits at once, so the worker's own install never
  meets it. On removal, `:28` opens the lock as root: `flock -w 10 "$state/lock" true`. If the lock is held for 10 s, `:29-30`
  remove the `removing` marker and exit 1, so the package cannot be removed.
- `linux-postinst` never opens the lock. `:46-48` create the state folder with `install -d -m 755`, and `:40` removes it on a
  crossgrade away from the updater.
- `linux-postrm` never opens the lock. `:44` removes the whole state folder, the lock with it.

### The units, `desktop/src-tauri/installers/linux-update/`

`cotal-package-update@.service:10-18` runs the worker as root (`ExecStart=/bin/bash /usr/lib/Cotal/package-update %i`), with no
`User=`, no `RuntimeDirectory=` and no lock of its own. The timer starts only `@scheduled` and has no lock of its own either.

### The desktop app, `desktop/src-tauri/src/linux_update*.rs`

It never opens the lock. A search for `lock` in these files finds only the run record's stage word (`linux_update_record.rs:53`,
`:66-69`) and the failure word `locked` (`linux_update_decide.rs:64`). The app reads `runs/`, the two pointers, `receipt.json`,
`applied.json` and the `automatic-off` marker (`linux_update.rs:30`, `:34`, `:64`, `:91`; `linux_update_read.rs:22`, `:40`, `:61`,
`:68-81`, `:118-124`; `linux_update_record.rs:226-239`). It starts units through `systemctl` (`linux_update.rs:68-81`).

### The command line, `implementations/cli/src/commands/update-linux-*.ts`

It never opens the lock. `update-linux-package.ts:13-14` names the state folder and `runs/`, and `:204` says "none of the CLI's
locks is taken". The other files read run files and pointers only.

### The smokes and labs

`bin/smoke/linux-package-worker.smoke.ts` opens it as root inside its disposable containers: `:1137` and `:1432` wait with
`flock -n`, and `:1246` holds it for W79. No lab under `lab/` opens it.

### So

Only root processes need the lock: the worker and `linux-prerm`. Nothing that runs as the signed-in user opens it, so taking read
access away from other users removes no reader.

## 2. Options

| | (a) 0600 lock file | (b) lock in a root-only folder | (c) systemd-native |
|---|---|---|---|
| What changes | The worker opens it with umask 077 and narrows an existing file to 0600 | The lock moves to a 0700 folder, either `$state/lock.d/lock` or `/run/cotal-package-update/lock` | `RuntimeDirectory=` or `Conflicts=` in the template |
| A non-root open after the change | refused (EACCES) | refused (EACCES on the path) | — |
| A descriptor opened before the change | **still holds the lock**: chmod changes no open file | irrelevant: the new lock is another inode | — |
| Readers of `runs/` and the pointers | unchanged: the folder stays 0755 | unchanged: only the lock moves | — |

### (a) A 0600 lock file

- **New installs:** `umask 077` around `:101` makes the worker create the file 0600.
- **Upgrades:** an existing 0644 file must also be narrowed. A `chmod 600` in place keeps the inode, so every lock stays on one
  file. It can run in postinst, or in the worker under its own lock on every run, where it is idempotent.
- **What it cannot do:** revoke a descriptor a user opened before the chmod. That process keeps its lock until it exits, and every
  run waits behind it, then times out at 600 s, again and again. Closing that state needs a new inode, and replacing the inode
  splits the lock:
  - a run that already holds the old inode keeps it;
  - a new run locks the new one;
  - the two run at once (lab rows A2 and A3).

### (b) The lock in a root-only folder

- A 0700 root folder stops a non-root open at the path, before the file's own mode is read.
- A stale descriptor on the old `$state/lock` holds nothing the new worker uses.
- **What it cannot do:** keep one lock across the switch. An old worker that is already running holds the old path, and a new
  worker locks the new one. That happens on the update that delivers the change: the old worker runs `dpkg --install`, which
  installs the new worker. After the install command returns, the old worker still writes its records and pointers
  (`:409-413`). A run started in that window locks the new path and runs beside it (lab row B3).
- A new worker that also takes the old path first closes that window. It then waits behind any stale holder of the old path,
  which is the original stall, until that path is no longer opened.
- **`$state/lock.d`** is removed with the state folder by `linux-postrm:44`.
- **`/run/cotal-package-update`** is a tmpfs, empty after a reboot. The worker would create it with `install -d -m 700` on each
  run, and nothing removes it on purge.

### (c) systemd-native

No systemd setting fits.

- **`RuntimeDirectory=`** on the template: each instance creates `/run/<name>` when it starts and, with the default
  `RuntimeDirectoryPreserve=no`, removes it when it stops. The systemd.exec(5) page (version 263) says: "In case of
  RuntimeDirectory= the innermost subdirectories are removed when the unit is stopped." Instances of one template that name the
  same directory share it. So when a `check` stops, it removes the folder that a running `scheduled` instance holds its lock in.
  The next start creates a new folder and a new lock file, and that run and the `scheduled` run miss each other.
  `RuntimeDirectoryPreserve=yes` keeps the folder, and then it is option (b) in `/run`, with systemd creating it at
  `RuntimeDirectoryMode=0700`. It also exists only for units: `linux-prerm:28` and a worker run outside a unit (the smokes and
  labs) would not get it.
- **`Conflicts=`** between instances stops the other unit, which would stop an install partway.

systemd has no mutex across a template's instances. The lab does not exercise (c): its container has no systemd.

## 3. The upgrade path

| State | (a) chmod in place | (a) replace the inode | (b) new path |
|---|---|---|---|
| An existing 0644 file | closed: 0600 from then on | closed | the old file is unused, and can be removed |
| A user's descriptor opened before the change | **open**: it still stalls every run | closed for new runs | closed for new runs |
| postinst inside the worker's own locked install | closed if the chmod is in place: one inode | **split**: the installing worker holds the old inode and a new run takes the new one | **split** for the old worker's tail after `dpkg` returns, unless the new worker also takes the old path |
| A new run while the old worker finishes | one lock | split | split (as above) |

- postinst must never wait on the lock: it runs as a child of the worker that holds it (fd 9, `:101`), so it would wait on
  itself. `linux-prerm` is safe here only because it exits on an upgrade (`:5`).
- No option closes the stale descriptor and keeps one lock at the same time.
  - A guarded replacement could do both: replace only while systemd reports no worker unit active, the same check `another_live`
    (`:87-94`) makes.
  - That still assumes every worker runs in a unit. A worker started outside one (as in the smokes and the lab) is not seen.
  - That is a ruling for the lead.

## 4. What the worker reports while it is blocked

- **While it waits:** the run file is `state: waiting`, `stage: lock`, `changed: no`, `outcome: null` (`:96`), and the unit is
  `activating` with this run's invocation id.
  - The window reads that as in progress (`linux_update_record.rs:123`) and shows "Checking for updates…" (`app-update.ts:430`,
    the candidate unknown).
  - The command line reads `in-progress` (`update-linux-reading.ts:99`).
- **After `-w 600` times out:**
  - `flock` exits 1, `set -e` ends the worker with exit 1, and the run file stays `waiting`/`lock` for good. The unit is failed.
  - The command line reads `did-not-run` (`update-linux-reading.ts:100`).
  - The window computes `DidNotRun` (`linux_update_record.rs:124`), but `unended_view` turns every reading other than in-progress
    into `unconfirmed` (`linux_update_read.rs:152-156`). Settings then says "Cotal couldn’t confirm whether the update finished.
    It may have changed the installed Cotal." (`app-update.ts:92`, `:433`) about a run that never reached the install.
- **Later installs:** a timeout does not pause them. `unresolved` reads only the two pointers (`:79-84`), and a run stopped at the
  lock wrote neither (lab row R3).
- **The paused administrator install:** `flock -n` (`:103`) ends it at once as `refused unresolved`, so a holder also blocks
  the one way out of a pause (lab row R4).
- **Removal:** a held lock makes `linux-prerm` exit 1 after 10 s (`:28-30`), so the package cannot be removed while a user holds
  the lock (lab row R5).
