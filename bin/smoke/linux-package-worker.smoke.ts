/**
 * HELD OUT of the gate: no package script and no ci-suites.d fragment names this file. Its red cells read RED until the commits that
 * give the Linux package worker its run record, and move into the gate with them.
 *
 * The worker `desktop/src-tauri/installers/linux-update/package-update` runs as root, one systemd instance per mode. These cells run
 * it as root in a disposable container (debian:12, no `--privileged`, no host path or socket mounted, removed by its recorded id),
 * started directly with `bash`, with `INVOCATION_ID` set as systemd would set it and no systemd. The worker fixes its own PATH, so
 * the package tools it calls are replaced inside the container: `apt-get`, `apt-cache`, `apt-config`, `dpkg-query`, `dpkg-deb` and
 * `dpkg` are one stand-in that records each call, answers the calls the worker makes for a check and an install, and exits 1 for
 * any other (fail closed). The stand-in `apt-get install ./<file>` runs the worker's Pre-Invoke hook as apt does and then records
 * the candidate as installed; nothing is fetched or installed.
 *
 * Cells:
 *  C0  control: an unknown mode exits 2 and writes nothing in the state folder;
 *  C1  control: with automatic installs on, a plain install of a newer candidate installs it once;
 *  C2  control of the stand-in itself: its dpkg selection query answers `cotal<TAB>install` unheld, `cotal<TAB>hold` when cotal is
 *      the named hold, `cotal<TAB>install` when another package is held, and lists that package as `hold` only when no name is asked;
 *  C3  control of the stand-in itself: each selection form answers as labelled: six tabs held and unheld, exit 2 with nothing on
 *      stdout, empty, another package only, cotal twice, cotal with no state;
 *  C4  control of the stand-in itself: its apt-cache answers only the worker's two whole argument lists. The exact list under the
 *      pins and the exact list with the pins left out are answered; a list with a third preferences option, one with an extra
 *      option, and the second list with its two preferences options swapped are each refused with an E: line and exit 100;
 *  W1  RED: a check writes `runs/<INVOCATION_ID>.json`, ended, newer-available, changed no;
 *  W2  RED: without INVOCATION_ID the worker refuses, installs nothing and writes no run file;
 *  W3  RED: with automatic installs off, the plain install unit ends `refused opted-out` at stage check and fetches nothing;
 *  W4  RED: with automatic installs off, the administrator unit installs, and its run file reads installed, changed yes;
 *  W5  RED: a held package ends `refused held` at stage check under the plain install unit and fetches nothing;
 *  W6  RED: a held package also stops the administrator unit with automatic installs off: `refused held`, nothing fetched;
 *  W7  RED: an install writes `last-install.json` and `last-installed.json`, both naming its run;
 *  W8  RED: after a check that fails at the network, no file in the state folder holds the version 0.0.0;
 *  W9  RED: killed during the install command, the run file stays at stage install with changed maybe;
 *  W10 RED: with 40 ended runs already recorded, a check leaves at most 38 run files, its own among them;
 *  W11 RED: a dependency simulation that would change another package ends `failed metadata` at stage verify with changed no:
 *      nothing is installed, the installed version stays, and the run never reaches stage install;
 *  W12 RED: the same on an rpm package, where the requirements check is `rpm -F --test`;
 *  W13 RED: when the system's APT configuration cannot be read (`apt-config dump` exits non-zero), a check ends `failed metadata`
 *      at stage check with changed no, and nothing is fetched or installed;
 *  W14 control: the timer's run with automatic installs off ends newer-available at check and fetches nothing;
 *  W15 RED: the timer's run on a held package ends `refused held` at check and fetches nothing, with automatic installs on;
 *  W16 control: on an rpm package with automatic installs on, a plain install installs once;
 *  W17 RED: on an rpm package with automatic installs off, the plain install unit ends `refused opted-out` and fetches nothing;
 *  W18 control: an argument after the mode selects nothing: the worker installs only its own newest candidate, once;
 *  W19 control: an APT preferences pin that keeps cotal at its installed version is a hold: the plain install ends `refused held`
 *      at check and fetches nothing;
 *  W20 control: an APT preferences pin for another package refuses nothing: the plain install installs once;
 *  W21 RED: an rpm versionlock entry for cotal is a hold: the plain install ends `refused held`;
 *  W22 RED: an rpm `excludepkgs` naming cotal is a hold: the plain install ends `refused held`;
 *  W23 control: an rpm versionlock entry for another package refuses nothing: the plain install installs once;
 *  W24 control: the administrator unit installing while automatic installs are off leaves them off (the marker stays);
 *  W25 control: a dpkg hold on another package refuses nothing: the plain install installs once;
 *  W26 control: an rpm excludepkgs naming another package refuses nothing: the plain install installs once.
 *  W27 RED: a hold printed with six tabs, as dpkg 1.21 prints it, refuses the plain install as held, fetching nothing;
 *  W28 control: an unheld cotal printed with six tabs refuses nothing: the plain install installs once;
 *  W29-W33 RED: a selection read that is not one exact, successful answer for cotal (exit 2 with nothing on stdout, empty, another
 *      package only, cotal twice, cotal with no state) is unknown, never held: the worker ends the run failed metadata at stage
 *      check with changed no, and fetches and installs nothing;
 *  W34 control: with automatic installs off, a plain install refuses opted-out before any selection read, even when that read
 *      would fail;
 *  W35 control: a check of a held package records newer-available at check and fetches nothing; a check never refuses as held;
 * Pointer observations (v8 sections 2, 4 and 5), producer side only. They choose no pointer semantics, deletion rule or recovery.
 * "P" is a genuine prior run: a plain install the worker ran to `ended installed` in the same container, whose two pointer files are
 * then seeded naming P, in v8 section 2's shape. Each cell reads its counters before it judges, and prints them.
 *  W36 RED: an install stopped inside the install command (the existing W9 stop) leaves last-install.json naming this run and no
 *      last-installed.json, with the install command reached once and the run at running/install/maybe. No write order is claimed;
 *  W37 RED: the same with P recorded: last-install.json names this run and last-installed.json is byte for byte as before;
 *  W38-W47 control: a run that ends without a verified install creates or changes no pointer: opted-out, held, failed before
 *      install (network), a check that finds a newer version, and an up-to-date run, each once with no history and once with P
 *      recorded. Each requires its own terminal outcome at check with changed no, and no download or install;
 *  W48 RED: under pressure (P plus 40 ended runs started after it, then a check) at least one eligible run is pruned. This is the
 *      independent control: a worker that prunes nothing is not counted as keeping anything;
 *  W49 the files the pointers name (P) and the current run survive that pressure. NOT REACHED when W48's pressure pruned nothing.
 *  W53-W57: APT's candidate under every pin (STANDIN_CANDIDATE) against the newest signed version with pins left out
 *      (STANDIN_NEWEST), each as a plain install of a stand-in with 0.206.0 installed:
 *  W53 control: newest equal to the installed version ends `none` at check;
 *  W54 RED: newest older than the installed version ends `failed metadata` at check, nothing fetched;
 *  W55 control: newest newer and APT's candidate the same version installs it once;
 *  W56 RED: newest newer and APT's candidate kept at the installed version (a pin) ends `refused held` at check, nothing fetched;
 *  W57 RED: newest newer and APT's candidate an intermediate version (a pin to it) ends `refused held` at check, nothing fetched;
 *  W58 RED: newest newer and no APT candidate at all (`Candidate: (none)`, a pin that keeps cotal from any version) ends
 *      `refused held` at check, nothing fetched;
 *  W59 control: no APT candidate and the newest signed version equal to the installed one ends `none` at check;
 *  W60 RED: APT's policy read under the pins failing ends `failed metadata` at check, never a run left `running`;
 *  W61-W64: the hold and the pin read again just before a deb install. STANDIN_LATE names what changes from the second read of
 *      that answer on, so the first reads see no hold and the read before the install sees it:
 *  W61 RED: a dpkg hold set after the first selection read ends `refused held` at check, and installs nothing;
 *  W62 RED: an APT pin set after the first policy read (APT's candidate back at the installed version) ends `refused held` at
 *      check, and installs nothing;
 *  W63 RED: a selection read that fails just before the install ends `failed metadata` with changed no, and installs nothing;
 *  W64 RED: a policy read that fails just before the install ends `failed metadata` with changed no, and installs nothing;
 *      W61-W64 each download once, then stop before the install: W63 and W64 end at stage verify;
 *  W65 RED: a pointer that is a FIFO does not hold the run: a check ends newer-available, and prunes nothing;
 *  W66 RED: a pointer that is a symlink to a valid pointer is not followed: with 40 ended runs it reads as unreadable, so the
 *      check prunes nothing, the run it names included;
 *  W67 RED: a downloaded package whose file name starts with a dash reaches dpkg-deb and dpkg as ./<name>, never as an option;
 *  W51 RED: `dnf` resolving to dnf-3 from a package older than 4.20 ends `failed unsupported` at check, changed no, before any dnf
 *      call: one rpm query for that package's version, which the stand-in records as `version`, no lookup, no decision, nothing
 *      fetched;
 *  W52 RED: a binary named dnf5 whose first version line is not a DNF5 version ends the same way after exactly one version read;
 * The unresolved pause. "U" is a genuine unresolved attempt: after P, an install the worker itself was stopped in during the install
 * command (the W9 stop), so last-install.json names U, U's run file is at running/install/maybe, and last-installed.json still
 * names P. The stand-in records U's candidate (0.208.0) as installed even though the worker was stopped, so each run after U
 * offers 0.209.0, a version still newer, and reaches the gate. Nothing in U's run file or either pointer may change in a run that
 * does not install (no repair from history):
 *  W68 RED: with U, a plain install ends `refused unresolved` at check, changed no, nothing fetched or installed;
 *  W69 RED: the same for the timer's run with automatic installs on;
 *  W70 control: with U, a check still ends newer-available at check, nothing fetched;
 *  W71 RED: a last-install pointer that does not read as one pointer is unresolved: the plain install refuses the same way;
 *  W72 RED: a last-install pointer naming a run whose file is gone is unresolved: the plain install refuses the same way;
 *  W73 control: with U, the administrator unit is not paused: it installs once, its run ends installed, and both pointers then
 *      name its run, which resolves the pause; U's run file is kept as it was. It holds today, and must still hold with the gate;
 * The installed version read again just before the install (before_install), from its second read on (STANDIN_LATE):
 *  W74 RED: a version that drifted from the one read at check ends the run `failed metadata` at verify, changed no, never left
 *      running, nothing installed and no pointer written;
 *  W75 RED: a version read that fails just before the install ends the run the same way.
 * The administrator's way out, under access_control's conditions (recorded on the issue):
 *  W76 RED: with U, an administrator install that fails at the install command does not resolve the pause: its run is now the
 *      unresolved one (last-install names it, last-installed still names P), and a plain install after it still refuses
 *      `refused unresolved` and changes no record;
 *  W77 RED: with U and its unit still active by systemd's own answer (a stand-in `systemctl` that answers per unit name:
 *      U's unit, cotal-package-update@install.service, activating with U's invocation id; every other unit inactive), the
 *      administrator unit refuses `refused unresolved` at check: nothing fetched or installed, no record changed. Control in the
 *      same cell, in its own container: U's unit inactive and the administrator unit active with the administrator run's own
 *      invocation id is not another live run, so the administrator unit installs once and both pointers name its run;
 *  W78 control: with U, a dpkg hold on cotal stops the administrator unit as `refused held`, nothing fetched, no record changed;
 *  W82 control: with U, an APT pin that keeps cotal at its installed version (APT's candidate under the pins is the installed
 *      version while a newer signed one exists, as in W56) stops the administrator unit the same way;
 *  W79 RED: with U and the install lock held by another process (flock on the state folder's lock for 20 s), the administrator
 *      unit refuses `refused unresolved` at check rather than waiting for the lock: nothing fetched or installed, no record changed;
 *  W80 RED: a run that ended installed whose last-installed pointer still names the run before it (only a pointer proves an
 *      install) is unresolved: a plain install after it refuses `refused unresolved` and changes no record.
 *  W81 control: the not-gated state the window's reader also pins (linux_update_unresolved_tests.rs): after P, a run left at
 *      running/download (stopped before the install command, so both pointers still name P) does not trip the gate: a plain
 *      install installs once. W68 (gated), W80 (installed, pointer lagging) and W81 are the reader's three states, put
 *      through the gate itself.
 * access_control's further cells on the administrator's way out and on who may write the records:
 *  W83 RED: with U, an administrator install stopped inside the install command (the W9 stop) leaves the pause on, with that run
 *      the unresolved one (last-install names it, last-installed still names P), and a plain install after it still refuses
 *      `refused unresolved` and changes no record: the unknown outcome of an administrator install resolves nothing;
 *  W84 RED: while an administrator install holds the install lock (the stand-in's install command waits on STANDIN_INSTALL_WAIT,
 *      then fails, so the pause stays on, now on that run), a plain install and then the timer's run, started meanwhile, install
 *      nothing: each waits for the lock or refuses, and ends `refused unresolved` at check, with no pointer naming it;
 *  W85-W88 RED: W77 for each state other than inactive and failed that systemd can report for U's unit, named as
 *      cotal-package-update@install.service: active, activating, deactivating and reloading. The administrator unit refuses
 *      `refused unresolved` in each and changes no record;
 *  W89 control: a local non-root user (a real account made in the container, the worker's files left as the worker made them) can
 *      write, create or replace none of last-install.json, last-installed.json and the run files: each attempt is refused by the
 *      kernel, the bytes are unchanged afterwards, and the state folder and runs folder are root-owned with no group or other
 *      write bit, read from stat.
 * The installed version already the newest signed one, with an unresolved earlier install (U on deb, whose stopped install
 * left its candidate installed; on rpm a seeded run at running/install named by last-install). Each cell carries its control in
 * a second container with P only, not unresolved, the same mode and the same up-to-date state: it ends `none` at check,
 * installs nothing, as before:
 *  W90 RED: deb, the administrator unit reinstalls the installed version once (APT simulates it only with --reinstall), its run
 *      ends installed, and both pointers name its run, which ends the pause;
 *  W91: rpm, the administrator unit reinstalls the installed version and verifies the new RPM database entry. Both pointers
 *      name its run, ending the pause;
 *  W92 RED: a plain install ends `refused unresolved` at check, installs nothing and changes no record;
 *  W93 RED: the timer's run with automatic installs on ends the same way;
 *  W94 control: the timer's run with automatic installs off is a check, as it is for a newer version: it ends `none` as before.
 * W76, W77 and W79 name the refusal `unresolved` at check, the code the gate already uses; W77 and W79 read systemd and the lock
 * through the stock answers only (`systemctl show`, flock).
 *  W50 control: a unit given a German locale (LANG, LANGUAGE and LC_ALL) still reads DNF's decision in the C locale: the rpm
 *      check of a newer, unheld candidate ends newer-available, and every decision the stand-in saw was asked in C.
 *  W95 RED: an rpm install that goes through makes five dnf calls (the version read, the lookup, the decision before the
 *      download, the download, and the decision again before the install), counted from the stand-in's own record of each call
 *      it was invoked for. Every one names the run's own folder as its logdir: the folder the call ran in, a fresh one under
 *      /tmp, gone once the run ends. This rig has no real DNF5, so whether DNF5 honours the option is not shown here.
 * W80's state reached by a real worker rather than seeded. /usr/bin/mv is a wrapper (the worker's PATH is fixed, so it must be
 * there): it runs the real mv, moved to /usr/bin/mv.real, and logs each call. When the destination is runs/<INVOCATION_ID>.json
 * and that file now holds "state":"ended" and "outcome":"installed", it logs a match. With WRAPPER_KILL_WORKER set it sends
 * SIGKILL to the worker after the last-installed pointer is written and logs the kill. R is the run installed under the
 * wrapper, P the prior verified install. Predictions, as literals:
 *  W96 control: the wrapper with no kill. A plain install of 0.207.0 exits 0, installs once, and R's run file reads ended,
 *      installed, stage install, changed yes; last-install.json and last-installed.json both name R. The wrapper logged at
 *      least one call, exactly one match naming R's run file, and no kill;
 *  W97: after P, the wrapper kills the worker after last-installed names R (R installs 0.208.0). The worker exits 137 with one
 *      install; R's record remains running at install and both pointers name R. A plain install after it, offering 0.209.0, ends `refused
 *      unresolved` at check, changed no, nothing downloaded or installed, both pointers and R's run file byte for byte as
 *      before, and the wrapper logged one kill and no match. The same cell runs W96's control in its own container.
 * The install lock, $STATE/lock, opened by root only. "nobody" is uid 65534; its open is `flock -n -s` on the lock, whose exit is 66
 * when the file cannot be opened. "The same file" is read with `-ef` against a hard link root makes to the lock before the run, in
 * the root-only folder /var/lib/cotal-lock-witness on the same filesystem, never by comparing inode numbers read apart. "The
 * same entry" is the entry at the lock's path itself, never followed: before the run root hard-links that entry (`ln -P`, which
 * links a symlink or a FIFO itself) into the same folder as `entry`, and after it `stat -c %d:%i`, without -L, of the path and of
 * that link must agree. The link holds the inode, so its number cannot be freed and reused. A link that cannot be made is a
 * setup failure, never a pass.
 * Predictions, as literals:
 *  W98: with no lock file before the run (stat fails: the control), a plain install exits 0 and installs once; the lock it
 *      creates reads `600 root:root`; runs/ reads 755, the run file 644, last-install.json 644 and last-installed.json 644;
 *  W99: a lock file made 0644 as an earlier worker made it reads `644 root:root` before a check (the control); after the
 *      check, which exits 0 and ends newer-available, it reads `600 root:root` and is the same file. Control for that reading:
 *      root then moves a new file into the lock's place, and the same reading says it is not the same file;
 *  W104: a lock file owned by nobody at 0644 reads `644 nobody:nogroup` before a check, and nobody's open of it exits 0. Root
 *      makes it inside the container: only root can create a file in the root-owned 0755 state folder, so this models a state
 *      only root can make. After a check, which exits 0 and ends newer-available, it reads `600 root:root`, is the same file,
 *      and nobody's open exits 66. W99's root-owned lock is its control;
 *  W105, W106 and W117 count the package-tool stand-in's calls during the refused run, from the lines it adds to
 *      /run/standin.log (one per call). Each then removes the entry and runs one more check, whose count is above 0: the
 *      control, showing the count sees calls.
 *  W105, W106 and W117 each read the same entry after the run, then, as W99 does, root replaces the entry with a new one of
 *      the same kind and target (`ln -sfn` for a symlink, rm and mkfifo for the FIFO), and the same reading must say it is not
 *      the same entry: `replaced_same_entry=0`, the reading's own control.
 *  W105: a symlink at the install lock's path is refused and is the same entry afterwards, pointing where it did; its target
 *      has the same owner, mode and content afterwards; and no package tool runs. The symlink points to a regular 0644 file owned by nobody,
 *      with known content, in a folder nobody owns outside the state folder. COUNT `lock_symlink_refused exit=1 refused=1
 *      calls=0 target=644_nobody:nogroup target_same_file=1 target_content_kept=1 link_kept=1 same_entry=1
 *      replaced_same_entry=0 control_calls_above_0=1`: the run file reads ended, failed, stage check, code unsupported, changed
 *      no, and there is no receipt.json. W104 is its control for a regular file;
 *  W106: a FIFO at the install lock's path is refused and is the same FIFO afterwards, and no package tool runs. COUNT
 *      `lock_fifo_refused exit=1 refused=1 calls=0 still_fifo=1 same_entry=1 replaced_same_entry=0 control_calls_above_0=1`.
 *      W98 is its control for an absent entry;
 *  W117: a dangling symlink at the install lock's path is refused and is the same entry afterwards, its target is absent
 *      afterwards, and no package tool runs. The symlink points to /srv/nobody/absent. COUNT `lock_dangling_refused exit=1
 *      refused=1 calls=0 target_absent=1 link_kept=1 same_entry=1 replaced_same_entry=0 control_calls_above_0=1`;
 * In W100 and W101 a flock stand-in at /usr/sbin/flock, ahead of the real /usr/bin/flock on the worker's own PATH, reads the
 * worker's wait. For a call on fd 9 it first tries `/usr/bin/flock -n 9`: if that takes the lock it logs `free`; otherwise it logs
 * `held`, runs the real call with the worker's own arguments, logs `acquired` once it takes the lock and exits with that call's
 * status. The lock stays with the worker's inherited fd 9 either way. Every other call goes straight to /usr/bin/flock.
 *  W100: on such a 0644 lock nobody's open exits 0 (the control). After one check the lock reads `600 root:root` and is the
 *      same file, and nobody's open exits 66; a second check exits 0 and ends newer-available, and the stand-in logged `free`
 *      for it: its wait found the lock free. COUNT `lock_refused nobody_at_644=0 after_first=600_root:root same_file=1
 *      nobody_after=66 exit=0 wait=free`;
 *  W101 control, a stated limit: nobody opens the 0644 lock and holds it before a check starts. The check narrows the file
 *      (afterwards a new nobody open exits 66: the control) but still waits behind that descriptor. The holder's last steps
 *      before it exits copy the check's run file and append `holder-exit` to the stand-in's log. The copy reads waiting, stage
 *      lock, and the log reads `held`, `holder-exit`, `acquired` in that order, by line: the check waited (W100's `free` is the
 *      other answer) and took the lock only after the holder's last step. The check exits 0 and ends newer-available. The
 *      narrowing cannot revoke a descriptor opened before it; the holder's exit ends the wait.
 * The order of the narrowing and the open. What the stand-ins see: a descriptor the worker holds, read from /proc/<worker>/fd
 * at the call, and a truncating open, read by the bytes it empties. /proc cannot see an open the worker made and closed before a
 * call; the bytes can, because every open of the lock is `exec 9>`, which truncates. So W102, W118 and W119 seed the lock with
 * the 11 bytes `cotal-seed\n` (LOCK_SEEDED, 0644 under umask 022, as an earlier worker left it but not empty).
 * A chmod stand-in at /usr/sbin/chmod, ahead of the real /usr/bin/chmod on the worker's own PATH, logs each call whose last
 * argument is the lock as `<open>:<before>><after>:<bytes>`: whether the calling worker then holds a descriptor on the lock, the
 * lock's octal mode just before and just after the real chmod, which it runs and whose exit status it returns, and the lock's
 * size in bytes at the call. The chown before each chmod is not logged. Predictions, as literals:
 *  W102: the seeded lock; a check exits 0 and ends newer-available. COUNT `lock_narrowed_first exit=0
 *      chmod_calls=no:644>600:11,yes:600>600:0 lock=600_root:root same_file=1`: the first call narrowed the lock from 644 with
 *      its 11 seeded bytes still there, so no open came before it; the second came after the worker's own open, which emptied
 *      it (0, the cell's own control: the reading sees a truncating open);
 *  W103 control: with no lock before the run, a check exits 0 and ends newer-available. COUNT `lock_created absent_before=1
 *      exit=0 chmod_calls=yes:600>600:0 lock=600_root:root`: one call, after the open, on the lock the open created 600.
 * A chown stand-in at /usr/sbin/chown, ahead of the real /usr/bin/chown on the worker's own PATH, logs each call whose last
 * argument is the lock as `<open>:<status>`: whether the calling worker then holds a descriptor on the lock, and the status it
 * returns. It runs the real chown, except that the cell can make one call fail with status 1 instead (`/run/chown.fail` names it:
 * `before` for a call with no descriptor open, `after` for one with it open), and then it changes nothing. A run that cannot
 * make the lock root's own ends failed unsupported at check, changed no, which the window shows as "The update didn't start."
 * (app-update.ts LINUX_FAILURE_SENTENCES.unsupported) and the command line as the same sentence
 * (update-linux-reading.ts LINUX_UPDATE_FAILURE_SENTENCES.unsupported). Predictions, as literals:
 *  W118: the seeded lock with a witness; the chown before the open fails. COUNT `lock_chown_before_refused exit=1 refused=1
 *      chown_calls=no:1 lock=644_root:root same_file=1 content_kept=1 calls=0 control_exit=0 control_chown_calls=no:0,yes:0
 *      control_lock=600_root:root control_bytes=0`: after the refused run the lock's 11 bytes are as seeded, so it was not left
 *      truncated; the control in the same cell lets every chown pass, a second check ends newer-available, and afterwards the
 *      lock is empty;
 *  W119: the seeded lock; the chown after the open fails. COUNT `lock_chown_after_refused exit=1 refused=1 chown_calls=no:0,yes:1
 *      lock_bytes=0 calls=0`: the open had run when the call failed (the log's `yes:1`), and afterwards the lock is empty. W118's
 *      control is its control.
 * A run whose worker exits while its record still reads waiting at stage lock, as one does when its wait for a lock held through
 * the narrowing runs out, reads unconfirmed in both readers on main 45fd344d: the window through linux_update_record.rs:133
 * (DidNotRun) and linux_update_read.rs:150-157 (unended_view: anything but InProgress is "unconfirmed"), shown as
 * LINUX_UNCONFIRMED_FINISH (app-update.ts:94, :500); the command line through update-linux-reading.ts:101 (did-not-run) and
 * :227-229 to unconfirmed() at :159, OPERATION_UNKNOWN. The sentence both show, "Cotal couldn't confirm whether the update
 * finished. It may have changed the installed Cotal." (update-linux-reading.ts:39), is false for such a run, whose record says
 * changed no. That is main's behaviour already, and this change leaves it as it is.
 * The sweep: what else would make each row's final expression true, and what the row reads to rule it out.
 *  W98: an install that wrote nothing at the lock path, so `stat` fails: ruled out by `600 root:root` read after the run.
 *  W99: a lock replaced by a new 0600 file: ruled out by `same_file` and its replaced-file control.
 *  W100: a first check that deleted the seeded lock, so nobody's open fails: ruled out by `after_first` and `same_file`.
 *  W101: a check that never waited: ruled out by the log order `held,holder-exit,acquired`.
 *  W102: a chmod that did nothing: ruled out by the `before>after` modes it logs. An open that truncated and closed the lock
 *      before the first narrowing, which /proc cannot see: ruled out by the first call's `:11`.
 *  W103: a chmod that did nothing on a lock created 0644: ruled out by `yes:600>600:0` and `600 root:root`.
 *  W104: an owner left as nobody, or a new file: ruled out by `600 root:root` and `same_file`.
 *  W105: a target deleted and remade: ruled out by `target_same_file` and `target_content_kept`; a symlink removed and made
 *      again to the same target: ruled out by `same_entry`; a run that stopped for another reason: ruled out by code
 *      unsupported at check and `calls=0`.
 *  W106: a FIFO replaced by a regular file: ruled out by `still_fifo`; by another FIFO: ruled out by `same_entry`.
 *  W117: a target created then removed: not ruled out, since `target_absent` (neither -e nor -L) is read only after the run; a
 *      symlink removed and made again to the same target: ruled out by `same_entry`.
 *  W118: a lock deleted, which `644 root:root` could not then read: ruled out by `same_file`; a refusal for another reason:
 *      ruled out by the log `no:1` and `calls=0`; an open that truncated the lock and left it short: ruled out by
 *      `content_kept`, read after the run.
 *  W119: a refusal before the open: ruled out by the log `no:0,yes:1`, whose first entry passed and whose second saw the
 *      descriptor open; `lock_bytes=0` afterwards agrees.
 * The worker records its own end before the install stage (bin/smoke/linux-package-worker.predictions.md gives each cell's lines). A
 * stand-in /usr/sbin/flock shortens the worker's own lock wait (STANDIN_FLOCK_WAIT) or fails it (STANDIN_FLOCK_EXIT); a root holder
 * keeps the lock with `flock -x`; a signal goes first to the worker, as systemd's stop sends it to the unit's main process, and
 * then to every other process in the worker's session, with the worker started under setsid:
 *  W120: a lock wait that runs out ends failed lock-wait, stage lock, changed no, exit 1; control: the holder lets go in time;
 *  W121: flock failing otherwise ends failed stopped at lock, exit 2; W120's run is its control;
 *  W122: a command failing at check (package-format removed) ends failed stopped at check; control: the file present;
 *  W123: an rpm install whose verify fails at a mkdir ends failed stopped at verify, with no install and no last-install.json;
 *      control: the same install without the failing mkdir installs;
 *  W124: SIGTERM while waiting at the lock ends failed stopped at lock, exit 143; control: SIGKILL leaves the record waiting;
 *  W125: SIGTERM in the download ends failed stopped at download, exit 143, with no install and the pointers as they were;
 *      control: the same install with no hold installs;
 *  W126: SIGINT and SIGHUP at the lock end failed stopped at lock, exit 130 and 129;
 *  W127: SIGTERM during the install writes nothing new: the record stays running at install, changed maybe; control: an install
 *      that fails there ends failed install, changed maybe, as before;
 *  W128: a run that ended on its own is not overwritten: exactly one ended write of its file; control: a check that succeeds;
 *  W129: `enable` stopped while it waits writes no run file; W2 is its control;
 *  W130: a check stopped by SIGTERM at stage check, held in its `apt-get update`, ends failed stopped at check, exit 143, with no
 *      download; control: the same check with no hold ends newer-available.
 *  W131-W136: DNF4, where `dnf` resolves to dnf-3 from a package of 4.20 (Enterprise Linux 10). The stand-in answers with the words
 *      DNF 4.20.0 printed on AlmaLinux 10, and has one answer for a locked, an excluded and a missing version, as DNF4 has:
 *  W131 an install goes through once; RPM is asked for DNF's version and DNF itself is not, every call names the run's own folder
 *      as its logdir, and the download goes into that folder without DNF's own signature check, which would import the key;
 *  W132 a version lock on cotal ends `refused held` at check, fetching nothing;
 *  W133 an exclude naming cotal ends the same way;
 *  W134 control: a version lock on another package refuses nothing: the plain install installs once;
 *  W135 a version that isn't offered with the locks and excludes set aside either is no hold: `failed metadata` at check;
 *  W136 with an unresolved earlier install and the newest version installed, the administrator unit reinstalls it, as in W91.
 * The deb install through apt-get, its lock wait and its Pre-Invoke hook (bin/smoke/linux-package-worker.predictions.md, which
 * gives each cell's lines as literals). STANDIN_LOCK (frontend or inner) and STANDIN_LOCK_FOR make the stand-in apt-get print the
 * lines apt prints when the dpkg lock stays held past its wait, or go on when it is released in time; nothing sleeps that long.
 *  W107 control: after P, an install with no lock installs once through the hook, with the lock wait 300 and the hook exact;
 *  W108, W109: a frontend or an inner lock held past the wait ends failed busy at install, changed no, both pointers on P;
 *  W110: after a busy run, a plain install installs; its control, after U, refuses unresolved;
 *  W111, W112: a hook that is missing, or finds no pending pointer, stops apt before dpkg: failed install, changed no;
 *  W113: dpkg failing after the hook published ends failed install, changed maybe, and the next install refuses unresolved;
 *  W114: a lock line with the installed version moved by another package manager ends failed install, changed maybe;
 *  W115: after U, a busy administrator install leaves the pause as it was;
 *  W116: apt exiting 0 without running the hook ends failed install, changed maybe.
 * A pointer reads as a run only in the exact form pointer() writes. W108, W109, W111, W112 and W115 also compare both pointer
 * files' whole bytes before and after the run, with a control: a copy with the same run and another kind reads as changed.
 * Where each hold comes from in this rig. Nothing is installed, registered or set in any package database: every hold is an inert,
 * labelled fixture fact, and what the operating system's tools would make of it is not claimed. The effective-policy proof is
 * separate.
 *  - dpkg hold (W5, W6, W15, W25): a STAND-IN fact. The stand-in `dpkg --get-selections` answers `<package>\thold` for the package
 *    a cell names (STANDIN_HOLD), and `install` otherwise.
 *  - rpm versionlock and exclude (W21, W22, W23, W26): inert FIXTURE FILES that the stand-in dnf reads, never the worker. The
 *    worker reads no lock or exclude file: it asks DNF's own decision for the exact target (`--assumeno upgrade cotal-<version>`),
 *    and the stand-in answers that with the words DNF5 5.2.17 printed in the real control (a transaction listing cotal, "only
 *    packages excluded by versionlock", "only excluded packages", or "Nothing to do."). The files' paths and forms are only the
 *    stand-in's inputs; the real policy is proven on real DNF5 by the separate control.
 *  - APT pin (W19, W20): an inert FIXTURE FILE, /etc/apt/preferences.d/cotal-fixture, that the stand-in apt-cache reads, never the
 *    worker. The worker reads no preferences file: it asks `apt-cache policy cotal` under the system's preferences and again with
 *    them left out, and the stand-in answers both with the words real APT 2.6.2 and 2.8.4 printed with a signed local repository
 *    and a real dpkg install (a pin keeping cotal at the installed version names it the candidate at priority 1001; a pin on
 *    another package changes nothing). The file's path and form are only the stand-in's input; the real reading is proven on
 *    real APT by the separate control.
 * A cell whose container could not be prepared, or whose run did not end, is NOT REACHED, counts as neither passed nor failed, and
 * makes the suite exit 1. Every printed line is a fixed label or a count: no file content, no path, no tool output.
 *
 * Needs docker and the debian:12 image. Run: tsx bin/smoke/linux-package-worker.smoke.ts. With --image it prints that image
 * reference and exits, which is how desktop.yml's package-update-worker job pulls it.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

const IMAGE = "debian:12";
// The workflow pulls the image this suite runs by asking for it here, so the reference is written once.
if (process.argv.includes("--image")) { console.log(IMAGE); process.exit(0); }
if (process.platform !== "linux") skipSuite("the package worker is Linux only");
if (spawnSync("docker", ["version"], { stdio: "ignore", timeout: 30_000 }).status !== 0) skipSuite("docker is not available");

const repo = resolve(import.meta.dirname, "../..");
const WORKER = join(repo, "desktop/src-tauri/installers/linux-update/package-update");
const HOOK = join(repo, "desktop/src-tauri/installers/linux-update/package-update-pre-invoke");
const STATE = "/var/lib/cotal-package-update";
const EXPECTED_CELLS = 155;
// dnf is not among them: it is a link to the dnf5 stand-in, as on Fedora, so the worker resolves it to a binary named dnf5.
const TOOLS = ["apt-get", "apt-cache", "apt-config", "dpkg-query", "dpkg-deb", "dpkg", "rpm", "rpmkeys", "dnf5", "dnf-3", "systemctl"];
/** `dnf` as Enterprise Linux 10 has it. */
const DNF4 = "ln -sfn dnf-3 /usr/bin/dnf";
let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => { if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); } };
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };

/** One stand-in for every package tool the worker calls, chosen by the name it was called by. */
const STAND_IN = String.raw`#!/bin/bash
name=${"$"}{0##*/}
printf '%s %s\n' "$name" "$*" >> /run/standin.log
installed=$(cat /run/standin-installed 2>/dev/null || echo "${"$"}{STANDIN_INSTALLED:-0.206.0}")
candidate=${"$"}{STANDIN_CANDIDATE:-0.207.0}
# STANDIN_LATE changes one answer from its second read on: hold or selection-fails (dpkg's selection), pin or policy-fails (APT's
# policy under the pins), drift or drift-fails (the installed version dpkg-query reports). The first read answers as usual.
late() { local n; n=$(cat "/run/late-$1" 2>/dev/null || echo 0); echo $((n + 1)) > "/run/late-$1"; (( n >= 1 )); }
# apt-cache policy cotal as real APT 2.6.2 and 2.8.4 printed it, with cotal <installed> installed and <newest> newer in the
# updater's repository: pin_policy <candidate> <the installed version's priority> <newest>. The repository line is a stand-in
# path; the worker reads only the Candidate line. Only the pin fixture answers in this layout; every other cell reads the
# shorter answer below, as before.
pin_policy() {
  printf 'cotal:\n  Installed: %s\n  Candidate: %s\n  Version table:\n' "$installed" "$1"
  printf '     %s 500\n        500 file:/run/cotal-repo/apt stable/main amd64 Packages\n' "$3"
  printf ' *** %s %s\n        500 file:/run/cotal-repo/apt stable/main amd64 Packages\n        100 /var/lib/dpkg/status\n' "$installed" "$2"
}
case $name in
  dpkg-query)
    if [[ ${"$"}{STANDIN_LATE:-} == drift || ${"$"}{STANDIN_LATE:-} == drift-fails ]] && late query; then
      [[ $STANDIN_LATE == drift-fails ]] && { echo 'dpkg-query: error: cannot access the dpkg status area' >&2; exit 2; }
      printf 'installed 0.205.0\n'; exit 0
    fi
    printf 'installed %s\n' "$installed"; exit 0 ;;
  apt-config) exit "${"$"}{STANDIN_APT_CONFIG_EXIT:-0}" ;;
  apt-cache)
    # The worker sends apt-cache exactly two argument lists (package-update): apt_policy_candidate's read under the pins, its
    # apt_opts then "policy cotal"; and apt_candidate's read with the pins left out, the same apt_opts, then
    # "-o Dir::Etc::Preferences=/dev/null -o Dir::Etc::PreferencesParts=/dev/null policy cotal". The one part that varies is the
    # run's scratch folder W, taken here from the call's own Dir::Cache= argument; Dir::State::lists must then be W/lists. The whole
    # argument list is compared, element by element, with each of the two: equal to the first is the read under the pins, equal to
    # the second the read with the pins left out. Every other list is refused with an E: line on stderr and exit 100.
    w='' read=''
    for arg in "$@"; do [[ $arg == Dir::Cache=* ]] && w=${"$"}{arg#Dir::Cache=}; done
    base=(-o Dir::Etc::sourcelist=/usr/lib/Cotal/cotal.sources -o Dir::Etc::sourceparts=- -o "Dir::State::lists=$w/lists" -o "Dir::Cache=$w"
      -o Acquire::AllowInsecureRepositories=false)
    pins=("${"$"}{base[@]}" policy cotal)
    off=("${"$"}{base[@]}" -o Dir::Etc::Preferences=/dev/null -o Dir::Etc::PreferencesParts=/dev/null policy cotal)
    given=("$@")
    same() { local -n want=$1; (( ${"$"}{#want[@]} == ${"$"}{#given[@]} )) || return 1; local i; for i in "${"$"}{!want[@]}"; do [[ ${"$"}{want[i]} == "${"$"}{given[i]}" ]] || return 1; done; }
    if [[ -n $w ]] && same pins; then read=pins
    elif [[ -n $w ]] && same off; then read=off
    else echo "E: The stand-in answers only the worker's two apt-cache policy argument lists" >&2; exit 100
    fi
    [[ -n ${"$"}{STANDIN_POLICY_EXIT:-} && $read == pins ]] && exit "${"$"}STANDIN_POLICY_EXIT"
    if [[ ${"$"}{STANDIN_LATE:-} == pin || ${"$"}{STANDIN_LATE:-} == policy-fails ]] && [[ $read == pins ]] && late policy; then
      [[ $STANDIN_LATE == policy-fails ]] && exit 100
      printf 'cotal:
  Installed: %s
  Candidate: %s
' "$installed" "$installed"; exit 0
    fi
    # An inert fixture pin, read here and never by the worker (W19, W20), and only on the read under the pins; the read with the
    # pins left out never opens it and answers in the branch below. Real APT was measured with both preferences options and
    # with neither, under three fixtures: the cotal pin, the pin on another package, and a malformed record. On the read under
    # the pins, only the two files compared here byte for byte are known: "Package: cotal / Pin: version <installed> /
    # Pin-Priority: 1001" answers the installed version as the candidate at 1001, and "Package: libother / Pin: version
    # 0.206.0 / Pin-Priority: 1001" answers the newest. Real APT accepted the malformed record without an error, so the
    # stand-in does not guess an answer for any other content: by its own rule it refuses it, with an E: line on stderr and
    # exit 100.
    if [[ $read == pins && -e /etc/apt/preferences.d/cotal-fixture ]]; then
      fixture=/etc/apt/preferences.d/cotal-fixture
      if cmp -s "$fixture" <(printf 'Package: cotal\nPin: version %s\nPin-Priority: 1001\n' "$installed"); then
        pin_policy "$installed" 1001 "$candidate"
      elif cmp -s "$fixture" <(printf 'Package: libother\nPin: version 0.206.0\nPin-Priority: 1001\n'); then
        pin_policy "$candidate" 500 "$candidate"
      else
        echo "E: Invalid record in the preferences file $fixture" >&2; exit 100
      fi
      exit 0
    fi
    # With preference pins left out, the candidate is the newest signed version: STANDIN_NEWEST, or the pinned candidate when
    # none is set, so a cell that sets no pin reads both alike.
    if [[ $read == off ]]; then
      printf 'cotal:\n  Installed: %s\n  Candidate: %s\n' "$installed" "${"$"}{STANDIN_NEWEST:-$candidate}"; exit 0
    fi
    printf 'cotal:\n  Installed: %s\n  Candidate: %s\n' "$installed" "$candidate"; exit 0 ;;
  apt-get)
    case " $* " in
      *" update "*)
        # W130: hold at stage check while /run/hold-update exists, after saying so.
        if [[ -e /run/hold-update ]]; then : > /run/standin-updating; while [[ -e /run/hold-update ]]; do sleep 0.1; done; fi
        exit "${"$"}{STANDIN_UPDATE_EXIT:-0}" ;;
      *" download cotal="*)
        if [[ -n ${"$"}{STANDIN_DASH_NAME:-} ]]; then : > "-cotal_${"$"}{candidate}_amd64.deb"; else : > "cotal_${"$"}{candidate}_amd64.deb"; fi
        printf 'download\n' >> /run/standin.events
        # W125: hold in the download while /run/hold-download exists, after saying so.
        if [[ -e /run/hold-download ]]; then : > /run/standin-downloading; while [[ -e /run/hold-download ]]; do sleep 0.1; done; fi
        exit 0 ;;
      *" --simulate "*)
        # As apt 3.0.4 answers: the installed version is simulated only with --reinstall, and without it there is no Inst line.
        if [[ $installed == "$candidate" && " $* " != *" --reinstall "* ]]; then printf 'cotal is already the newest version (%s).\n' "$installed"; exit 0; fi
        printf 'Inst cotal [%s] (%s Cotal:stable [amd64])\nConf cotal (%s Cotal:stable [amd64])\n' "$installed" "$candidate" "$candidate"
        [[ -n ${"$"}{STANDIN_SIMULATE_EXTRA:-} ]] && printf 'Inst libother [1.0] (1.1 Debian:stable [amd64])\n'
        exit 0 ;;
      *" install ./"*)
        # The install, as apt answers it: the dpkg lock, then the Pre-Invoke hook run with sh -c, then dpkg. A lock held past
        # DPkg::Lock::Timeout prints the lines apt printed in the measured control and exits 100.
        timeout='' hook=''
        for arg in "$@"; do
          case $arg in DPkg::Lock::Timeout=*) timeout=${"$"}{arg#*=} ;; DPkg::Pre-Invoke::=*) hook=${"$"}{arg#DPkg::Pre-Invoke::=} ;; esac
        done
        printf 'path %s\n' "${"$"}{@: -1}" >> /run/standin.paths
        exact=other; [[ $hook == "/bin/sh /usr/lib/Cotal/package-update-pre-invoke ${"$"}{INVOCATION_ID:-}" ]] && exact=exact
        printf 'apt-install timeout=%s hook=%s\n' "$timeout" "$exact" >> /run/standin.apt
        if [[ -n ${"$"}{STANDIN_LOCK:-} ]]; then
          sleep 1
          if (( ${"$"}{STANDIN_LOCK_FOR:-0} > ${"$"}{timeout:-0} )); then
            [[ -n ${"$"}{STANDIN_OTHER_INSTALL:-} ]] && printf '%s\n' "$STANDIN_OTHER_INSTALL" > /run/standin-installed
            if [[ $STANDIN_LOCK == inner ]]; then
              echo 'E: Could not get lock /var/lib/dpkg/lock. It is held by process 4242 (dpkg)' >&2
              echo 'E: Unable to lock the administration directory (/var/lib/dpkg/), is another process using it?' >&2
            else
              echo 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242 (apt-get)' >&2
              echo 'E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?' >&2
            fi
            exit 100
          fi
        fi
        [[ -n ${"$"}{STANDIN_SKIP_HOOK:-} ]] && exit 0
        case ${"$"}{STANDIN_HOOK:-} in
          missing) rm -f /usr/lib/Cotal/package-update-pre-invoke ;;
          no-new) rm -f /var/lib/cotal-package-update/last-install.new ;;
        esac
        if ! sh -c "$hook"; then
          printf "E: Problem executing scripts DPkg::Pre-Invoke '%s'\nE: Sub-process returned an error code\n" "$hook" >&2; exit 100
        fi
        printf 'hook\ninstall\n' >> /run/standin.events
        [[ -n ${"$"}{STANDIN_INSTALL_WAIT:-} ]] && { : > /run/standin-installing; sleep "$STANDIN_INSTALL_WAIT"; }
        [[ -n ${"$"}{STANDIN_INSTALL_EXIT:-} ]] && { echo 'E: Sub-process /usr/bin/dpkg returned an error code (1)' >&2; exit 100; }
        if [[ -n ${"$"}{STANDIN_KILL_WORKER:-} ]]; then kill -KILL "$(cat /run/worker.pid)"; sleep 5; fi
        printf '%s\n' "$candidate" > /run/standin-installed; exit 0 ;;
    esac ;;
  dpkg-deb)
    printf 'path %s\n' "$2" >> /run/standin.paths
    case $3 in Package) echo cotal; exit 0 ;; Version) echo "$candidate"; exit 0 ;; Replaces*) exit 0 ;; esac ;;
  dpkg)
    case " $* " in
      *" --get-selections "*)
        if [[ ${"$"}{STANDIN_LATE:-} == hold || ${"$"}{STANDIN_LATE:-} == selection-fails ]] && late selection; then
          [[ $STANDIN_LATE == selection-fails ]] && exit 2
          STANDIN_HELD_PACKAGE=cotal
        fi
        # A labelled stand-in fact, not dpkg: the known packages are cotal and the one a cell names as held. Each line is the
        # package, a tab and exactly hold or install. Named packages restrict the answer to those names; none lists every known one.
        # STANDIN_SELECTION_FORM shapes the answer, as inert labelled inputs: one (one tab, the default), six (six tabs, the
        # separator dpkg 1.21 prints), fail (exit 2, nothing on stdout, a permission message), empty, wrong (another package only),
        # duplicate (cotal twice, hold and install) or malformed (cotal with no state).
        form=${"$"}{STANDIN_SELECTION_FORM:-one}
        case $form in
          fail) echo 'dpkg: error: cannot access the dpkg status area: Permission denied' >&2; exit 2 ;;
          empty) exit 0 ;;
          wrong) printf 'libother\t\t\t\t\t\tinstall\n'; exit 0 ;;
          duplicate) printf 'cotal\t\t\t\t\t\thold\ncotal\t\t\t\t\t\tinstall\n'; exit 0 ;;
          malformed) printf 'cotal\n'; exit 0 ;;
        esac
        sep='\t'; [[ $form == six ]] && sep='\t\t\t\t\t\t'
        held=${"$"}{STANDIN_HELD_PACKAGE:-}
        known=(cotal); [[ -n $held && $held != cotal ]] && known+=("$held")
        shift; [[ $# -gt 0 ]] && wanted=("$@") || wanted=("${"$"}{known[@]}")
        for pkg in "${"$"}{wanted[@]}"; do
          for each in "${"$"}{known[@]}"; do
            [[ $pkg == "$each" ]] || continue
            if [[ $each == "$held" ]]; then printf "%s${"$"}{sep}hold\n" "$each"; else printf "%s${"$"}{sep}install\n" "$each"; fi
          done
        done
        exit 0 ;;
    esac ;;
  rpm)
    case " $* " in
      *" -E "*) echo x86_64; exit 0 ;;
      *" -qf --queryformat %{VERSION} "*"/dnf-3 ") printf 'version\n' >> /run/standin.events; printf '%s' "${"$"}{STANDIN_DNF4:-4.20.0}"; exit 0 ;;
      *" -q "*'%{DBINSTANCE}'*) printf '%s %s\n' "$installed" "$(cat /run/standin-instance 2>/dev/null || echo 1)"; exit 0 ;;
      *" -q --queryformat "*" cotal ") printf '%s' "$installed"; exit 0 ;;
      *" -qp --obsoletes "*) exit 0 ;;
      *" -qp --queryformat "*) printf 'cotal %s x86_64' "$candidate"; exit 0 ;;
      *" --test "*) [[ -n ${"$"}{STANDIN_SIMULATE_EXTRA:-} ]] && { echo 'error: Failed dependencies: libother >= 1.1 is needed by cotal' >&2; exit 1; }; exit 0 ;;
      *" -F "*|*" --replacepkgs -U "*)
        printf 'install\n' >> /run/standin.events
        printf '%s\n' "$candidate" > /run/standin-installed
        echo "$(( $(cat /run/standin-instance 2>/dev/null || echo 1) + 1 ))" > /run/standin-instance
        exit 0 ;;
    esac ;;
  rpmkeys) exit 0 ;;
  systemctl)
    # A labelled stand-in fact for the worker's units: systemd's own ActiveState and InvocationID for the one unit named, as
    # 'systemctl show' answers them. STANDIN_UNITS lists '<mode>=<state>:<invocation>' entries, space separated; a unit it does not
    # name is inactive with no invocation.
    printf 'systemctl\n' >> /run/standin.events
    if [[ -e /run/standin-finish-install ]]; then
      rm -f /run/standin-finish-install
      cp /var/lib/cotal-package-update/last-install.json /var/lib/cotal-package-update/last-installed.json
    fi
    unit='' unit_state=inactive unit_invocation=''
    for arg in "$@"; do [[ $arg == cotal-package-update@*.service ]] && { unit=${"$"}{arg#cotal-package-update@}; unit=${"$"}{unit%.service}; }; done
    for entry in ${"$"}{STANDIN_UNITS:-}; do
      [[ -n $unit && ${"$"}{entry%%=*} == "$unit" ]] && { value=${"$"}{entry#*=}; unit_state=${"$"}{value%%:*}; unit_invocation=${"$"}{value#*:}; }
    done
    if [[ " $* " == *" show "* ]]; then
      for arg in "$@"; do
        case $arg in
          --property=ActiveState)
            case $unit_state in
              fail) exit 1 ;;
              missing) ;;
              duplicate) printf 'ActiveState=inactive\nActiveState=active\n' ;;
              *) printf 'ActiveState=%s\n' "$unit_state" ;;
            esac ;;
          --property=InvocationID) printf 'InvocationID=%s\n' "$unit_invocation" ;;
        esac
      done
      exit 0
    fi
    [[ " $* " == *" is-active "* ]] && { printf '%s\n' "$unit_state"; [[ $unit_state == active || $unit_state == activating ]]; exit $?; } ;;
  dnf5|dnf-3)
    # The version report the worker reads first: Fedora 45's DNF5 lines. DNF4 is never asked for one.
    # STANDIN_DNF_VERSION=bad makes dnf5 print a first line that is not a DNF5 version.
    # Each call's logdir and the folder it ran in, for W95. The worker passes logdir as one --setopt=logdir=<path> argument.
    logdir=''
    for arg in "$@"; do [[ $arg == --setopt=logdir=* ]] && logdir=${"$"}{arg#--setopt=logdir=}; done
    printf '%s\t%s\t%s\n' "$*" "${"$"}{logdir:-none}" "$PWD" >> /run/standin.dnf
    if [[ $name == dnf-3 && " $* " != *" --version " ]]; then
      printf 'dnf-call\n' >> /run/standin.events
      operation=none folder=''
      for arg in "$@"; do
        case $arg in upgrade|reinstall) operation=$arg ;; --downloaddir=*) folder=${"$"}{arg#--downloaddir=} ;; esac
      done
      case " $* " in
        *" repoquery "*) printf '%s' "$candidate"; exit 0 ;;
        *" --downloadonly "*" $operation cotal-$candidate ")
          [[ -d $folder && " $* " == *" --setopt=cotal-desktop.gpgcheck=0 "* ]] || { printf 'unrecognized\n' >> /run/standin.events; exit 1; }
          : > "$folder/cotal-${"$"}{candidate}-1.x86_64.rpm"; printf 'download\n' >> /run/standin.events; exit 0 ;;
        *" --assumeno $operation cotal-$candidate ")
          printf 'decision %s\n' "${"$"}{LC_ALL:-unset}" >> /run/standin.events
          if [[ ${"$"}{LC_ALL:-} != C && ${"$"}{LC_ALL:-} != C.UTF-8 ]]; then echo 'Transaktionszusammenfassung'; exit 1; fi
          # A lock counts only with its plugin switched on, and an exclude until excludes are set aside.
          offered=1
          [[ -n ${"$"}{STANDIN_DNF4_GONE:-} ]] && offered=0
          [[ " $* " == *" --enableplugin=versionlock "* ]] && grep -qs '^cotal-' /etc/dnf/plugins/versionlock.list && offered=0
          [[ " $* " != *" --setopt=disable_excludes=all "* ]] && grep -Eqs '^excludepkgs=(.*[ ,])?cotal([ ,].*)?$' /etc/dnf/dnf.conf && offered=0
          if (( offered == 0 )); then
            if [[ $operation == upgrade ]]; then echo "No match for argument: cotal-$candidate"; else echo "Installed package cotal-$candidate-1.x86_64 not available."; fi
            echo "Error: No packages marked for $operation."; exit 1
          fi
          action=Upgrading; [[ $operation == upgrade ]] || action=Reinstalling
          printf 'Dependencies resolved.\n Package        Arch            Version            Repository              Size\n%s:\n cotal          x86_64          %s-1          cotal-desktop           53 M\n\nTransaction Summary\n%s  1 Package\n\nTotal download size: 53 M\nOperation aborted.\n' "$action" "$candidate" "${"$"}{operation^}"
          exit 1 ;;
      esac
      printf 'unrecognized\n' >> /run/standin.events; exit 1
    fi
    if [[ " $* " == *" --version " ]]; then
      printf 'version\n' >> /run/standin.events
      if [[ $name == dnf-3 ]]; then exit 1
      elif [[ ${"$"}{STANDIN_DNF_VERSION:-} == bad ]]; then printf 'dnf5 version 4.20.0\ndnf5 plugin API version 2.0\nlibdnf5 version 4.20.0\n'
      else printf 'dnf5 version 5.4.6.0\ndnf5 plugin API version 2.0\nlibdnf5 version 5.4.6.0\n'; fi
      exit 0
    fi
    printf 'dnf-call\n' >> /run/standin.events
    case " $* " in
      *" repoquery "*) printf '%s' "$candidate"; exit 0 ;;
      *" download "*) : > "cotal-${"$"}{candidate}-1.x86_64.rpm"; printf 'download\n' >> /run/standin.events; exit 0 ;;
      *" --assumeno upgrade cotal-"*|*" --assumeno reinstall cotal-"*)
        # DNF5 5.2.17's measured answers (control v2) to the exact-target decision, chosen from the labelled fixture facts: a
        # lock or an exclude naming cotal, the same package already installed, or none. A non-C locale answers in another
        # language, as a translated DNF would, so a worker that does not force the C locale reads no known answer.
        printf 'decision %s\n' "${"$"}{LC_ALL:-unset}" >> /run/standin.events
        if [[ ${"$"}{LC_ALL:-} != C && ${"$"}{LC_ALL:-} != C.UTF-8 ]]; then echo 'Transaktionszusammenfassung'; exit 1; fi
        locked=0 excluded=0
        grep -qs '^cotal-' /etc/dnf/plugins/versionlock.list && locked=1
        grep -Eqs '^excludepkgs=(.*[ ,])?cotal([ ,].*)?$' /etc/dnf/dnf.conf && excluded=1
        if [[ $installed == "$candidate" && " $* " == *" upgrade "* ]]; then echo 'Nothing to do.'; exit 0
        elif (( excluded )); then echo 'Failed to resolve the transaction:'; echo 'only excluded packages'; exit 1
        elif (( locked )); then echo 'Failed to resolve the transaction:'; echo 'only packages excluded by versionlock'; exit 1
        else
          action=Upgrading
          [[ " $* " != *" reinstall "* ]] || action=Reinstalling
          printf 'Package                Arch    Version                Repository          Size\n%s:\n cotal                 x86_64  %s-1               cotal-desktop    1.0 KiB\n   replacing cotal     x86_64  %s-1               @System          1.0 KiB\n\nTransaction Summary:\n %s:          1 package\nOperation aborted by the user.\n' "$action" "$candidate" "$installed" "$action"
          exit 1
        fi ;;
    esac ;;
esac
printf 'unrecognized\n' >> /run/standin.events
exit 1
`;

/** /usr/bin/mv for W96 and W97: log the writes, and with WRAPPER_KILL_WORKER kill after publishing last-installed.json. */
const MV_WRAPPER = String.raw`#!/bin/bash
/usr/bin/mv.real "$@" || exit
dest=${"$"}{@: -1}
printf 'call %s\n' "$dest" >> /run/mv.log
# Every write of this run's file that holds an ended record, whatever its outcome, for W128.
if [[ -n ${"$"}{INVOCATION_ID:-} && $dest == /var/lib/cotal-package-update/runs/$INVOCATION_ID.json ]] && grep -qF '"state":"ended"' "$dest"; then
  printf 'ended %s\n' "$dest" >> /run/mv.log
fi
if [[ -n ${"$"}{INVOCATION_ID:-} && $dest == /var/lib/cotal-package-update/runs/$INVOCATION_ID.json ]] &&
   grep -qF '"state":"ended"' "$dest" && grep -qF '"outcome":"installed"' "$dest"; then
  printf 'match %s\n' "$dest" >> /run/mv.log
fi
if [[ -n ${"$"}{WRAPPER_KILL_WORKER:-} && $dest == /var/lib/cotal-package-update/last-installed.json ]]; then
  printf 'kill %s\n' "$dest" >> /run/mv.log
  kill -KILL "$(cat /run/worker.pid)"
fi
exit 0
`;

const scratch = mkdtempSync(join(tmpdir(), "linux-package-worker-"));
const standInFile = join(scratch, "stand-in");
writeFileSync(standInFile, STAND_IN, { mode: 0o755 });
const mvWrapperFile = join(scratch, "mv-wrapper");
writeFileSync(mvWrapperFile, MV_WRAPPER, { mode: 0o755 });
/** /usr/sbin/chmod for W102 and W103, found before the real /usr/bin/chmod on the worker's PATH. For a call on the lock it logs
 *  `<open>:<before>><after>:<bytes>`: yes or no for whether the calling worker then holds a descriptor on the lock, the lock's
 *  octal mode just before and just after the real chmod, and the lock's size in bytes at the call. Every call runs the real
 *  chmod, and the stand-in exits with its status. */
const CHMOD_STAND_IN = String.raw`#!/bin/bash
lock=/var/lib/cotal-package-update/lock
if [[ ${"$"}{@: -1} != "$lock" ]]; then exec /usr/bin/chmod "$@"; fi
open=no
for fd in /proc/$PPID/fd/*; do [[ $(readlink "$fd" 2>/dev/null) == "$lock" ]] && open=yes; done
before=$(stat -c %a -- "$lock" 2>/dev/null || echo none)
bytes=$(stat -c %s -- "$lock" 2>/dev/null || echo none)
/usr/bin/chmod "$@"
status=$?
after=$(stat -c %a -- "$lock" 2>/dev/null || echo none)
printf '%s:%s>%s:%s\n' "$open" "$before" "$after" "$bytes" >> /run/chmod.log
exit "$status"
`;
/** /usr/sbin/chown for W118 and W119, found before the real /usr/bin/chown on the worker's PATH. For a call on the lock it logs
 *  `<open>:<status>`: yes or no for whether the calling worker then holds a descriptor on the lock, and the status it returns.
 *  When /run/chown.fail names that call (`before` with no descriptor open, `after` with one open) it fails with status 1 and
 *  changes nothing; otherwise it runs the real chown and returns its status. */
const CHOWN_STAND_IN = String.raw`#!/bin/bash
lock=/var/lib/cotal-package-update/lock
if [[ ${"$"}{@: -1} != "$lock" ]]; then exec /usr/bin/chown "$@"; fi
open=no
for fd in /proc/$PPID/fd/*; do [[ $(readlink "$fd" 2>/dev/null) == "$lock" ]] && open=yes; done
when=before; [[ $open == yes ]] && when=after
if [[ $(cat /run/chown.fail 2>/dev/null) == "$when" ]]; then status=1; else /usr/bin/chown "$@"; status=$?; fi
printf '%s:%s\n' "$open" "$status" >> /run/chown.log
exit "$status"
`;
const chownStandInFile = join(scratch, "chown-stand-in");
writeFileSync(chownStandInFile, CHOWN_STAND_IN, { mode: 0o755 });
const chmodStandInFile = join(scratch, "chmod-stand-in");
writeFileSync(chmodStandInFile, CHMOD_STAND_IN, { mode: 0o755 });
/** /usr/sbin/flock for W100 and W101, found before the real /usr/bin/flock on the worker's PATH. A call on fd 9 first tries the lock
 *  without waiting and logs `free` when it takes it; otherwise it logs `held`, runs the real call with the worker's own arguments,
 *  and logs `acquired` when that takes it. Either way the lock is held through the worker's inherited fd 9. */
const FLOCK_STAND_IN = String.raw`#!/bin/bash
if [[ ${"$"}{@: -1} == 9 ]]; then
  if /usr/bin/flock -n 9; then printf 'free\n' >> /run/flock.log; exit 0; fi
  printf 'held\n' >> /run/flock.log
  /usr/bin/flock "$@"; status=$?
  (( status == 0 )) && printf 'acquired\n' >> /run/flock.log
  exit "$status"
fi
exec /usr/bin/flock "$@"
`;
const flockStandInFile = join(scratch, "flock-stand-in");
/** /usr/sbin/flock for W120-W129: the worker's own wait on descriptor 9 runs the real flock with `-w 600` replaced by
 *  STANDIN_FLOCK_WAIT, or exits STANDIN_FLOCK_EXIT without waiting. Every other call runs the real flock as it was asked. */
const FLOCK_WAIT_STAND_IN = String.raw`#!/bin/bash
if [[ ${"$"}{@: -1} == 9 && $1 == -w ]]; then
  [[ -n ${"$"}{STANDIN_FLOCK_EXIT:-} ]] && exit "$STANDIN_FLOCK_EXIT"
  [[ -n ${"$"}{STANDIN_FLOCK_WAIT:-} ]] && exec /usr/bin/flock -w "$STANDIN_FLOCK_WAIT" 9
fi
exec /usr/bin/flock "$@"
`;
const flockWaitStandInFile = join(scratch, "flock-wait-stand-in");
writeFileSync(flockWaitStandInFile, FLOCK_WAIT_STAND_IN, { mode: 0o755 });
/** /usr/sbin/mkdir for W123: fails for a path ending in /keys, which only the rpm verify stage makes, and runs the real mkdir
 *  otherwise. */
const MKDIR_STAND_IN = String.raw`#!/bin/bash
[[ ${"$"}{@: -1} == */keys ]] && { echo 'mkdir: cannot create directory: Permission denied' >&2; exit 1; }
exec /usr/bin/mkdir "$@"
`;
const mkdirStandInFile = join(scratch, "mkdir-stand-in");
writeFileSync(mkdirStandInFile, MKDIR_STAND_IN, { mode: 0o755 });
writeFileSync(flockStandInFile, FLOCK_STAND_IN, { mode: 0o755 });

const docker = (args: readonly string[], timeout = 120_000) => spawnSync("docker", args, { encoding: "utf8", timeout });

interface Box { readonly id: string }
/** A container with the worker at /usr/lib/Cotal, its state folder, a key file, and the stand-in under each tool's name. */
function prepare(format: "deb" | "rpm" = "deb"): Box | undefined {
  const created = docker(["run", "-d", "--network", "none", IMAGE, "sleep", "infinity"]);
  const id = created.stdout.trim();
  if (created.status !== 0 || !/^[0-9a-f]{64}$/.test(id)) return undefined;
  const box = { id };
  boxes.push(box);
  const steps: (readonly string[])[] = [
    ["exec", id, "install", "-d", "-m", "755", "/usr/lib/Cotal", STATE, "/usr/share/keyrings"],
    ["cp", WORKER, `${id}:/usr/lib/Cotal/package-update`],
    ["cp", HOOK, `${id}:/usr/lib/Cotal/package-update-pre-invoke`],
    ["cp", standInFile, `${id}:/run/stand-in`],
    ["exec", id, "bash", "-c", [
      `printf '${format}\\n' > /usr/lib/Cotal/package-format`,
      "chmod 644 /usr/lib/Cotal/package-update-pre-invoke",
      ": > /usr/lib/Cotal/cotal.repo",
      ": > /usr/lib/Cotal/cotal.sources",
      ": > /usr/share/keyrings/cotal-archive.asc",
      ": > /run/standin.events",
      ...TOOLS.map(tool => `install -m 755 /run/stand-in /usr/bin/${tool}`),
      "ln -sfn dnf5 /usr/bin/dnf",
    ].join(" && ")],
  ];
  return steps.every(step => docker(step).status === 0) ? box : undefined;
}

interface Run { readonly status: number | null; readonly events: readonly string[] }
/** Run the worker in `mode` as root, as its unit would, after `setup`. `id` is the INVOCATION_ID, or undefined for none. */
function work(box: Box, mode: string, id: string | undefined, env: Readonly<Record<string, string>> = {}): Run {
  const flags = [...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]), ...(id ? ["-e", `INVOCATION_ID=${id}`] : [])];
  const ran = docker(["exec", ...flags, box.id, "bash", "-c", `echo $$ > /run/worker.pid; exec bash /usr/lib/Cotal/package-update ${mode}`], 300_000);
  const events = docker(["exec", box.id, "cat", "/run/standin.events"]).stdout.split("\n").filter(line => line !== "");
  return { status: ran.status, events };
}

const shell = (box: Box, script: string) => docker(["exec", box.id, "bash", "-c", script]);

/** Use the worker's real state location inside Docker; setup and observations run as root, the query does not. */
function pauseWorkerCases(): void {
  const rows = [
    ["matched pointers", "same", "", 0, "clear"],
    ["mismatched pointers and idle units", "different", "", 0, "paused"],
    ["mismatched pointers and a live unit", "different", "install=refreshing:", 0, "running"],
    ["malformed pointer text", "text", "", 0, "paused"],
    ["a pointer link", "link", "", 0, "paused"],
    ["an unreadable regular pointer", "private", "", 1, ""],
    ["a state folder that cannot be searched", "closed", "", 1, ""],
    ["no state folder", "absent", "", 1, ""],
    ["a failed unit read", "different", "install=fail:", 1, ""],
    ["duplicate unit state", "different", "install=duplicate:", 1, ""],
    ["a live unit and a failed unit read", "different", "scheduled=fail: install=active:", 0, "running"],
    ["a removal marker", "removing", "", 1, ""],
    ["an install that finishes during the unit read", "finishes", "scheduled=active:", 0, "clear"],
  ] as const;
  for (const [label, shape, units, status, word] of rows) inBoxWhy(`paused query: ${label}`, box => {
    const pointer = (id: string) => `'{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${id.repeat(32)}"}'`;
    const setup = [
      `printf '%s\\n' ${pointer("a")} > ${STATE}/last-install.json`,
      `printf '%s\\n' ${pointer(shape === "same" ? "a" : "b")} > ${STATE}/last-installed.json`,
      "touch /run/standin.log && chmod 666 /run/standin.log /run/standin.events",
      `install -d ${STATE}/runs`,
      `printf '%s\n' '{"kind":"cotal-linux-package-update-run","schema":1,"run":"${"a".repeat(32)}","mode":"install","started":1,"state":"ended","stage":"install","outcome":"installed","code":null,"changed":"yes","installedBefore":"0.206.0","candidate":"0.207.0","installedAfter":"0.207.0","resolvedBy":null,"ended":2}' > ${STATE}/runs/${"a".repeat(32)}.json`,
    ];
    if (shape === "text") setup.push(`echo damaged > ${STATE}/last-install.json`);
    if (shape === "link") setup.push(`ln -sfn last-installed.json ${STATE}/last-install.json`);
    if (shape === "private") setup.push(`chmod 600 ${STATE}/last-install.json`);
    if (shape === "closed") setup.push(`chmod 700 ${STATE}`);
    if (shape === "absent") setup.push(`mv ${STATE} ${STATE}.fixture`);
    if (shape === "removing") setup.push(`touch ${STATE}/removing`);
    if (shape === "finishes") setup.push(`touch /run/standin-finish-install && chmod 777 ${STATE} && chmod 666 ${STATE}/last-installed.json`);
    if (shell(box, setup.join(" && ")).status !== 0) return "could not set the fixture state";
    const snap = () => shell(box, `if [ -d ${STATE} ]; then tar --sort=name -cf - -C /var/lib cotal-package-update | sha256sum; fi`).stdout;
    const before = snap();
    const query = () => docker(["exec", "-u", "65534", "-e", `STANDIN_UNITS=${units}`, box.id, "/bin/bash", "/usr/lib/Cotal/package-update", "paused"]);
    const actual = query();
    const after = snap();
    const control = shape === "finishes" ? query() : docker(["exec", "-u", "65534", box.id, "/bin/bash", "/usr/lib/Cotal/package-update", "unrecognized"]);
    const controlOk = shape === "finishes" ? control.status === 0 && control.stdout === "clear\n" && snap() === after
      : control.status === 2 && control.stdout === "" && snap() === after;
    const noLock = shell(box, `test ! -e ${STATE}/lock`).status === 0;
    return actual.status === status && actual.stdout === (word ? `${word}\n` : "") && actual.stderr === "" && controlOk && noLock
      && (shape === "finishes" ? before !== after : before === after);
  });
}
/**
 * A dpkg hold selection, as a labelled stand-in fact: the stand-in `dpkg --get-selections` answers `<package>\thold` for the package
 * named here. Nothing is installed, registered or set in a package database; what dpkg itself would answer is not claimed.
 */
const STANDIN_HOLD = (pkg: string): Readonly<Record<string, string>> => ({ STANDIN_HELD_PACKAGE: pkg });
function json(box: Box, path: string): Record<string, unknown> | undefined {
  const read = docker(["exec", box.id, "cat", path]);
  if (read.status !== 0) return undefined;
  try { return JSON.parse(read.stdout) as Record<string, unknown>; } catch { return undefined; }
}
const runFile = (box: Box, id: string) => json(box, `${STATE}/runs/${id}.json`);
const runId = (): string => randomBytes(16).toString("hex");
const count = (events: readonly string[], word: string): number => events.filter(event => event === word).length;
const line = (name: string, r: Run): void =>
  console.log(`  COUNT ${name} exit=${r.status ?? "none"} downloads=${count(r.events, "download")} installs=${count(r.events, "install")} unrecognized=${count(r.events, "unrecognized")}`);
const ended = (file: Record<string, unknown> | undefined, outcome: string, code: string | null, stage: string, changed: string): boolean =>
  file?.state === "ended" && file.outcome === outcome && file.code === code && file.stage === stage && file.changed === changed;

const names = {
  c0: "an unknown mode exits 2 and writes nothing in the state folder",
  c1: "with automatic installs on, a plain install of a newer candidate installs it once",
  c2: "the stand-in dpkg selection answers exactly hold or install, and a query for cotal never reports another package's hold",
  c3: "each stand-in selection form answers exactly as labelled",
  c4: "the stand-in apt-cache answers only the worker's two whole policy argument lists, and refuses every other list",
  w1: "a check writes its run file, ended, newer-available, changed no",
  w2: "without INVOCATION_ID the worker installs nothing and writes no run file",
  w3: "with automatic installs off, the plain install unit ends refused opted-out at check and fetches nothing",
  w4: "with automatic installs off, the administrator unit installs and its run file reads installed, changed yes",
  w5: "a held package ends refused held at check under the plain install unit and fetches nothing",
  w6: "a held package also stops the administrator unit with automatic installs off",
  w7: "an install writes both pointers, naming its run",
  w8: "after a check that fails at the network, no state file holds the version 0.0.0",
  w9: "killed during the install command, the run file stays at stage install with changed maybe",
  w10: "with 40 ended runs recorded, a check leaves at most 38 run files, its own among them",
  w11: "a simulation that would change another package ends failed metadata at verify, installs nothing and never reaches install",
  w12: "on an rpm package, a failed requirements check ends failed metadata at verify and installs nothing",
  w13: "an APT configuration that cannot be read ends failed metadata at check, and nothing is fetched or installed",
  w14: "the timer's run with automatic installs off ends newer-available at check and fetches nothing",
  w15: "the timer's run on a held package ends refused held at check and fetches nothing",
  w16: "on an rpm package with automatic installs on, a plain install installs once",
  w17: "on an rpm package with automatic installs off, the plain install unit ends refused opted-out and fetches nothing",
  w18: "an argument after the mode selects nothing: only the worker's own newest candidate is installed, once",
  w19: "an APT pin keeping cotal at its installed version refuses the plain install as held, fetching nothing",
  w20: "an APT pin for another package refuses nothing: the plain install installs once",
  w21: "an rpm versionlock entry for cotal refuses the plain install as held, fetching nothing",
  w22: "an rpm excludepkgs naming cotal refuses the plain install as held, fetching nothing",
  w23: "an rpm versionlock entry for another package refuses nothing: the plain install installs once",
  w24: "the administrator unit installing while automatic installs are off leaves them off",
  w25: "a dpkg hold on another package refuses nothing: the plain install installs once",
  w26: "an rpm excludepkgs naming another package refuses nothing: the plain install installs once",
  w27: "a hold printed with six tabs refuses the plain install as held, fetching nothing",
  w28: "an unheld cotal printed with six tabs refuses nothing: the plain install installs once",
  w29: "a selection read that fails with exit 2 and no output ends failed metadata at check: nothing fetched or installed, not held",
  w30: "an empty selection answer ends failed metadata at check: nothing fetched or installed, not held",
  w31: "a selection answer for another package only ends failed metadata at check: nothing fetched or installed, not held",
  w32: "a selection answer naming cotal twice ends failed metadata at check: nothing fetched or installed, not held",
  w33: "a selection answer for cotal with no state ends failed metadata at check: nothing fetched or installed, not held",
  w34: "with automatic installs off, a plain install refuses opted-out even when the selection read would fail",
  w35: "a check of a held package records newer-available at check and fetches nothing",
  w36: "an install stopped in the install command leaves last-install naming it and no last-installed",
  w37: "an install stopped in the install command after P leaves last-install naming it and last-installed unchanged",
  w38: "an opted-out refusal with no history creates no pointer",
  w39: "an opted-out refusal after P changes no pointer",
  w40: "a held refusal with no history creates no pointer",
  w41: "a held refusal after P changes no pointer",
  w42: "a network failure before install with no history creates no pointer",
  w43: "a network failure before install after P changes no pointer",
  w44: "a check finding a newer version with no history creates no pointer",
  w45: "a check finding a newer version after P changes no pointer",
  w46: "an up-to-date run with no history creates no pointer",
  w47: "an up-to-date run after P changes no pointer",
  w48: "under pressure from 40 newer ended runs, at least one eligible run is pruned",
  w49: "under that pressure, the run the pointers name and the current run survive",
  w50: "a German locale in the unit's environment does not change how DNF's decision is read",
  w51: "a dnf that resolves to a DNF4 older than 4.20 is unsupported before any lookup or decision",
  w53: "APT: the newest signed version equal to the installed one is up to date",
  w54: "APT: a newest signed version older than the installed one fails metadata",
  w55: "APT: a newest signed version that APT's own candidate also names installs once",
  w56: "APT: a pin keeping the installed version over a newer signed one is held, fetching nothing",
  w57: "APT: a pin to an intermediate version below the newest signed one is held, fetching nothing",
  w58: "APT: no candidate under the pins while a newer signed version exists is held, fetching nothing",
  w59: "APT: no candidate under the pins with the newest signed version installed is up to date",
  w60: "APT: a failed policy read under the pins ends failed metadata at check, never left running",
  w61: "a dpkg hold set just before the install refuses it as held, installing nothing",
  w62: "an APT pin set just before the install refuses it as held, installing nothing",
  w63: "a selection read that fails just before the install ends failed metadata, installing nothing",
  w64: "a policy read that fails just before the install ends failed metadata, installing nothing",
  w65: "a pointer that is a FIFO does not hold the run, which ends newer-available and prunes nothing",
  w66: "a pointer that is a symlink is not followed: it reads as unreadable, and nothing is pruned",
  w67: "a downloaded file name starting with a dash reaches dpkg-deb and apt-get as ./<name>",
  w52: "a dnf5 whose version report is not DNF5's is unsupported before any lookup or decision",
  w68: "with an unresolved earlier install, a plain install ends refused unresolved at check and changes no record",
  w69: "with an unresolved earlier install, the timer's run ends refused unresolved at check and changes no record",
  w70: "with an unresolved earlier install, a check still ends newer-available and changes no record",
  w71: "a last-install pointer that does not read is unresolved: a plain install refuses and changes no record",
  w72: "a last-install pointer naming a missing run is unresolved: a plain install refuses and changes no record",
  w73: "with an unresolved earlier install, the administrator unit installs once and its run resolves both pointers",
  w74: "an installed version that drifted just before the install ends the run failed metadata, installing nothing",
  w75: "an installed version read that fails just before the install ends the run failed metadata, installing nothing",
  w76: "with an unresolved earlier install, a failed administrator install leaves the pause on, now on its own run",
  w77: "with an unresolved earlier install whose unit is still active, the administrator unit refuses and changes no record",
  w78: "with an unresolved earlier install, a dpkg hold still stops the administrator unit as held",
  w79: "with an unresolved earlier install and the install lock held, the administrator unit refuses instead of waiting",
  w80: "a run that ended installed but whose last-installed pointer lags is unresolved: a plain install refuses",
  w81: "a run stopped before the install command, with both pointers on the proven install, does not trip the gate",
  w82: "with an unresolved earlier install, an APT pin keeping the installed version still stops the administrator unit as held",
  w83: "with an unresolved earlier install, an administrator install stopped inside the install command leaves the pause on",
  w84: "while an administrator install holds the install lock, a plain install and the timer's run install nothing",
  w85: "with an unresolved earlier install whose unit is active, the administrator unit refuses and changes no record",
  w86: "with an unresolved earlier install whose unit is activating, the administrator unit refuses and changes no record",
  w87: "with an unresolved earlier install whose unit is deactivating, the administrator unit refuses and changes no record",
  w88: "with an unresolved earlier install whose unit is reloading, the administrator unit refuses and changes no record",
  w89: "a local non-root user can write, create or replace neither pointer nor any run file",
  w90: "deb: with an unresolved earlier install and the newest version installed, the administrator unit reinstalls it and ends the pause",
  w91: "rpm: with an unresolved earlier install and the newest version installed, the administrator unit reinstalls it and ends the pause",
  w92: "with an unresolved earlier install and the newest version installed, a plain install refuses unresolved",
  w93: "with an unresolved earlier install and the newest version installed, the timer's run refuses unresolved",
  w94: "with an unresolved earlier install, the newest version installed and automatic installs off, the timer's run ends none",
  w95: "rpm: every dnf call of an install, the version read included, names the run's own folder as its logdir, and the folder is gone at the end",
  w96: "with an mv wrapper that kills nothing, a plain install ends installed and both pointers name its run",
  w97: "a worker killed after last-installed and before its ended record leaves the next install paused",
  w98: "a new install lock is 0600 root:root, and the run folder, the run file and both pointers have their modes afterwards",
  w99: "an install lock left 0644 by an earlier worker is narrowed to 0600 as the same file",
  w100: "a non-root user cannot open the narrowed install lock, and a check's wait then finds it free",
  w102: "the first narrowing of a 0644 install lock comes before the worker's own open, which truncates the lock, and a second after",
  w104: "an install lock owned by another user is made root-owned 0600 as the same file, and that user's open is then refused",
  w105: "a symlink at the install lock's path is refused and is the same entry afterwards, pointing where it did; its target has the same owner, mode and content afterwards; and no package tool runs",
  w106: "a FIFO at the install lock's path is refused and is the same FIFO afterwards, and no package tool runs",
  w117: "a dangling symlink at the install lock's path is refused and is the same entry afterwards, its target is absent afterwards, and no package tool runs",
  w118: "a chown of the install lock that fails before the worker's own open stops the run, which leaves the lock's bytes as they were, and no package tool runs",
  w119: "a chown of the install lock that fails after the open stops the run, and no package tool runs",
  w120: "a lock wait that runs out records failed lock-wait at the lock, changed no",
  w121: "a lock wait that fails otherwise records failed stopped at the lock",
  w122: "a command that fails at check records failed stopped at check",
  w123: "an rpm install whose verify step fails records failed stopped at verify and installs nothing",
  w124: "SIGTERM while waiting at the lock records failed stopped at the lock, and SIGKILL records nothing",
  w125: "SIGTERM during the download records failed stopped at download and installs nothing",
  w126: "SIGINT and SIGHUP while waiting at the lock record failed stopped at the lock",
  w127: "SIGTERM during the install writes nothing new: the record stays running at install, changed maybe",
  w128: "a run that recorded its own end is written ended exactly once",
  w129: "enable stopped while it waits writes no run file",
  w130: "a check stopped by SIGTERM at stage check records failed stopped at check",
  w131: "DNF4: an install goes through once, from the run's own folder and without DNF's own signature check",
  w132: "DNF4: a version lock on cotal is held, fetching nothing",
  w133: "DNF4: an exclude naming cotal is held, fetching nothing",
  w134: "DNF4: a version lock on another package refuses nothing",
  w135: "DNF4: a version that isn't offered with the policy set aside either is no hold",
  w136: "DNF4: with an unresolved earlier install and the newest version installed, the administrator unit reinstalls it and ends the pause",
  w103: "with no install lock before the run, the one narrowing comes after the open",
  w101: "a descriptor a non-root user opened before the narrowing makes a check wait, and it takes the lock only after that holder ends",
  w107: "a deb install with no dpkg lock goes through apt-get, its lock wait and its hook, and ends installed",
  w108: "a dpkg frontend lock held past the wait ends failed busy, changed no, with both pointers as they were",
  w109: "a dpkg administration lock held past the wait ends failed busy, changed no, with both pointers as they were",
  w110: "a busy run does not pause the next install, as an unresolved one does",
  w111: "a missing install hook stops apt before dpkg: failed install, changed no, both pointers as they were",
  w112: "a hook that finds no pending pointer stops apt before dpkg: failed install, changed no, both pointers as they were",
  w113: "dpkg failing after the hook published the pointer ends failed install, changed maybe, and pauses",
  w114: "a lock line with the installed version moved by another install ends failed install, changed maybe",
  w115: "a busy administrator install leaves an earlier unresolved install's pause as it was",
  w116: "apt exiting 0 without running the hook ends failed install, changed maybe",
};

const cellNames = names;
const POINTERS = ["last-install.json", "last-installed.json"] as const;
/** A file's exact text, or undefined when it cannot be read (absent included). */
const raw = (box: Box, path: string): string | undefined => {
  const read = docker(["exec", box.id, "cat", path]);
  return read.status === 0 ? read.stdout : undefined;
};
const eventsNow = (box: Box): readonly string[] => docker(["exec", box.id, "cat", "/run/standin.events"]).stdout.split("\n").filter(event => event !== "");
const pointerNames = (p: Record<string, unknown> | undefined, id: string): boolean =>
  p?.kind === "cotal-linux-package-update-pointer" && p.schema === 1 && p.run === id;
/**
 * P: a genuine prior run the worker itself ends installed (0.206.0 to 0.207.0), then both pointers seeded naming it in v8 section 2's
 * shape. Undefined when the install did not end verified.
 */
function provenP(box: Box): string | undefined {
  const id = runId();
  const r = work(box, "install", id);
  if (r.status !== 0 || count(r.events, "install") !== 1 || !ended(runFile(box, id), "installed", null, "install", "yes")) return undefined;
  const text = `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${id}"}`;
  const seeded = shell(box, POINTERS.map(file => `printf '%s\\n' '${text}' > ${STATE}/${file}`).join(" && "));
  return seeded.status === 0 ? id : undefined;
}
/** One cell in its own container, with the reason it was not reached when it was not. */
function inBoxWhy(name: string, body: (box: Box) => boolean | string, format: "deb" | "rpm" = "deb"): void {
  const box = prepare(format);
  if (!box) { notReached(name, "the container could not be prepared"); return; }
  const result = body(box);
  if (typeof result === "string") notReached(name, result);
  else cell(name, result);
}
const NO_P = "the prior verified install P could not be set up, so there is no history to keep";

/** One cell in its own container: NOT REACHED when the container could not be prepared or the run did not end. */
function inBox(name: string, body: (box: Box) => boolean | "unreached", format: "deb" | "rpm" = "deb"): void {
  const box = prepare(format);
  if (!box) { notReached(name, "the container could not be prepared"); return; }
  const result = body(box);
  if (result === "unreached") notReached(name, "the worker run did not end");
  else cell(name, result);
}

/** A pointer's text read as a run only in the exact form package-update's pointer() writes, and as other otherwise. */
const POINTER_FORM = /^\{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"([0-9a-f]{32})"\}\n$/;
function pointerReading(text: string | undefined, id: string, who: Readonly<Record<string, string>>): string {
  if (text === undefined) return "absent";
  const run = POINTER_FORM.exec(text)?.[1];
  return run === undefined ? "other" : run === id ? "R" : who[run] ?? "other";
}
/** Both pointer files' whole bytes, absent read as undefined, to compare one moment with another. */
const pointerBytes = (box: Box): readonly (string | undefined)[] => POINTERS.map(file => raw(box, `${STATE}/${file}`));
const sameBytes = (a: readonly (string | undefined)[], b: readonly (string | undefined)[]): boolean => a.every((text, i) => text === b[i]);
/**
 * The three fields of a cell that promises both pointers as they were: whether both files' bytes are those from before the run;
 * the control, a copy of last-install's earlier text with the same run and another kind, written outside the state folder after
 * the run, which the same comparison must call changed; and how the pointer reading reads that copy, which must be other.
 */
function keptFields(box: Box, kept: readonly (string | undefined)[], who: Readonly<Record<string, string>>): string {
  const now = pointerBytes(box);
  const earlier = kept[0] ?? "";
  const copy = earlier.replace('"kind":"cotal-linux-package-update-pointer"', '"kind":"wrong"');
  const written = shell(box, `printf '%s' '${copy.replace(/'/g, "'\\''")}' > /run/pointer-control.json`).status === 0;
  const control = written ? raw(box, "/run/pointer-control.json") : undefined;
  const changed = control !== undefined && copy !== earlier && !sameBytes([control, kept[1]], kept);
  return ` pointers_kept=${sameBytes(now, kept) ? 1 : 0} compare_control=${changed ? 1 : 0} control_reads=${pointerReading(control, "", who)}`;
}

/** One run as the predictions write it: exit, the run file's words, the install and hook events it caused, the pointers by who
 *  they name in the exact form the worker writes, and whether a pending pointer is left. With `kept`, the bytes of both
 *  pointers before the run, it adds keptFields. */
function runLine(box: Box, id: string, r: Run, before: readonly string[], who: Readonly<Record<string, string>>,
  kept?: readonly (string | undefined)[]): string {
  const file = runFile(box, id);
  const after = eventsNow(box);
  const named = (name: string): string => pointerReading(raw(box, `${STATE}/${name}`), id, who);
  const pending = shell(box, `test -e ${STATE}/last-install.new`).status === 0 ? "present" : "absent";
  return `exit=${r.status ?? "none"} outcome=${String(file?.outcome ?? "none")} code=${String(file?.code ?? null)} stage=${String(file?.stage ?? "none")} `
    + `changed=${String(file?.changed ?? "none")} installs=${count(after, "install") - count(before, "install")} hooks=${count(after, "hook") - count(before, "hook")} `
    + `last_install=${named("last-install.json")} last_installed=${named("last-installed.json")} pending=${pending}`
    + (kept ? keptFields(box, kept, who) : "");
}
const INSTALLED_LINE = "exit=0 outcome=installed code=null stage=install changed=yes installs=1 hooks=1 last_install=R last_installed=R pending=absent";
const BUSY_LINE = "exit=1 outcome=failed code=busy stage=install changed=no installs=0 hooks=0 last_install=P last_installed=P pending=absent";
const KEPT = " pointers_kept=1 compare_control=1 control_reads=other";

/** W107-W116: the deb install through apt-get, its lock wait and its hook. */
function lockWaitCells(names: typeof cellNames, unresolvedU: (box: Box) => { p: string; u: string } | undefined, NO_U: string): void {
  const AFTER_P = { STANDIN_CANDIDATE: "0.208.0" };
  // One run after P in its own container, with its line, or the reason it was not reached. With `keep`, the line carries the
  // pointers' byte comparison and its control.
  const afterP = (env: Readonly<Record<string, string>>, then?: (box: Box, p: string, first: string) => string[], keep = false): string[] | string => {
    const box = prepare();
    if (!box) return "the container could not be prepared";
    const p = provenP(box);
    if (!p) return NO_P;
    shell(box, ": > /run/standin.apt");
    const before = eventsNow(box);
    const kept = pointerBytes(box);
    const id = runId();
    const r = work(box, "install", id, { ...AFTER_P, ...env });
    if (r.status === null) return "the worker run did not end";
    const first = runLine(box, id, r, before, { [p]: "P" }, keep ? kept : undefined);
    return [first, ...(then ? then(box, p, id) : [])];
  };
  const judge = (name: string, label: string, lines: readonly (string[] | string)[], want: readonly (readonly string[])[]): void => {
    const missing = lines.find(entry => typeof entry === "string");
    if (typeof missing === "string") { notReached(name, missing); return; }
    lines.forEach((entry, i) => (entry as string[]).forEach((text, j) => console.log(`  COUNT ${label}_${i === 0 ? "case" : "control"}${j ? `_${j + 1}` : ""} ${text}`)));
    cell(name, lines.every((entry, i) => JSON.stringify(entry) === JSON.stringify(want[i])));
  };
  const receiptReason = (box: Box): string => String((json(box, `${STATE}/receipt.json`) ?? {}).reason ?? "none");
  const thenPlain = (box: Box, p: string, first: string): string[] => {
    const before = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id, { STANDIN_CANDIDATE: "0.208.0" });
    return [runLine(box, id, r, before, { [p]: "P", [first]: "F" })];
  };
  const withReason = (box: Box): string[] => [`receipt=${receiptReason(box)}`];
  const apt = (box: Box): string[] => [`apt=${(raw(box, "/run/standin.apt") ?? "").trim()}`];

  judge(names.w107, "lock_none", [afterP({}, apt)], [[INSTALLED_LINE, "apt=apt-install timeout=300 hook=exact"]]);
  for (const [name, label, lock] of [[names.w108, "lock_frontend", "frontend"], [names.w109, "lock_inner", "inner"]] as const) {
    judge(name, label, [afterP({ STANDIN_LOCK: lock, STANDIN_LOCK_FOR: "400" }, withReason, true), afterP({ STANDIN_LOCK: lock, STANDIN_LOCK_FOR: "5" })],
      [[BUSY_LINE + KEPT, "receipt=busy"], [INSTALLED_LINE]]);
  }
  // W110's control: after U, a plain install refuses unresolved.
  const afterU = (): string[] | string => {
    const box = prepare();
    if (!box) return "the control's container could not be prepared";
    const prior = unresolvedU(box);
    if (!prior) return NO_U;
    const before = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id, { STANDIN_CANDIDATE: "0.209.0" });
    if (r.status === null) return "the worker run did not end";
    return [runLine(box, id, r, before, { [prior.p]: "P", [prior.u]: "U" })];
  };
  judge(names.w110, "busy_then_install", [afterP({ STANDIN_LOCK: "frontend", STANDIN_LOCK_FOR: "400" }, thenPlain), afterU()],
    [[BUSY_LINE, INSTALLED_LINE], ["exit=0 outcome=refused code=unresolved stage=check changed=no installs=0 hooks=0 last_install=U last_installed=P pending=absent"]]);
  const HOOK_FAILED = "exit=1 outcome=failed code=install stage=install changed=no installs=0 hooks=0 last_install=P last_installed=P pending=absent";
  judge(names.w111, "hook_missing", [afterP({ STANDIN_HOOK: "missing" }, undefined, true), afterP({})], [[HOOK_FAILED + KEPT], [INSTALLED_LINE]]);
  judge(names.w112, "hook_no_pending", [afterP({ STANDIN_HOOK: "no-new" }, undefined, true), afterP({})], [[HOOK_FAILED + KEPT], [INSTALLED_LINE]]);
  judge(names.w113, "dpkg_fails_after_hook", [afterP({ STANDIN_INSTALL_EXIT: "1" }, thenPlain), afterP({})],
    [["exit=1 outcome=failed code=install stage=install changed=maybe installs=1 hooks=1 last_install=R last_installed=P pending=absent",
      "exit=0 outcome=refused code=unresolved stage=check changed=no installs=0 hooks=0 last_install=F last_installed=P pending=absent"], [INSTALLED_LINE]]);
  judge(names.w114, "lock_with_other_install", [afterP({ STANDIN_LOCK: "frontend", STANDIN_LOCK_FOR: "400", STANDIN_OTHER_INSTALL: "0.207.5" }),
    afterP({ STANDIN_LOCK: "frontend", STANDIN_LOCK_FOR: "400" })],
  [["exit=1 outcome=failed code=install stage=install changed=maybe installs=0 hooks=0 last_install=P last_installed=P pending=absent"], [BUSY_LINE]]);
  // W115: after U, the administrator install with the lock held, then a plain install; its control has no lock.
  const adminAfterU = (env: Readonly<Record<string, string>>, plain: boolean): string[] | string => {
    const box = prepare();
    if (!box) return "the container could not be prepared";
    const prior = unresolvedU(box);
    if (!prior) return NO_U;
    const who = { [prior.p]: "P", [prior.u]: "U" };
    const before = eventsNow(box);
    const kept = pointerBytes(box);
    const id = runId();
    const r = work(box, "admin-install", id, { STANDIN_CANDIDATE: "0.209.0", ...env });
    if (r.status === null) return "the administrator run did not end";
    const lines = [runLine(box, id, r, before, who, plain ? kept : undefined)];
    if (plain) {
      const next = eventsNow(box);
      const later = runId();
      lines.push(runLine(box, later, work(box, "install", later, { STANDIN_CANDIDATE: "0.209.0" }), next, who));
    }
    return lines;
  };
  judge(names.w115, "busy_admin_after_u", [adminAfterU({ STANDIN_LOCK: "frontend", STANDIN_LOCK_FOR: "400" }, true), adminAfterU({}, false)],
    [["exit=1 outcome=failed code=busy stage=install changed=no installs=0 hooks=0 last_install=U last_installed=P pending=absent" + KEPT,
      "exit=0 outcome=refused code=unresolved stage=check changed=no installs=0 hooks=0 last_install=U last_installed=P pending=absent"], [INSTALLED_LINE]]);
  judge(names.w116, "apt_exit_0_without_hook", [afterP({ STANDIN_SKIP_HOOK: "1" }), afterP({})],
    [["exit=1 outcome=failed code=install stage=install changed=maybe installs=0 hooks=0 last_install=P last_installed=P pending=absent"], [INSTALLED_LINE]]);
}

const boxes: Box[] = [];
try {
  inBox(names.c0, box => {
    const r = work(box, "unknown", runId());
    line("unknown_mode", r);
    if (r.status === null) return "unreached";
    return r.status === 2 && shell(box, `[ -z "$(ls -A ${STATE})" ]`).status === 0;
  });
  inBox(names.c2, box => {
    const ask = (held: string | undefined, query: string) => shell(box, `${held ? `STANDIN_HELD_PACKAGE=${held} ` : ""}dpkg --get-selections ${query}`);
    const answers = [
      [ask(undefined, "cotal"), "cotal\tinstall\n"],
      [ask("cotal", "cotal"), "cotal\thold\n"],
      [ask("libother", "cotal"), "cotal\tinstall\n"],
      [ask("libother", ""), "cotal\tinstall\nlibother\thold\n"],
    ] as const;
    const exact = answers.filter(([got, want]) => got.status === 0 && got.stdout === want).length;
    console.log(`  COUNT stand_in_selection queries=${answers.length} exact=${exact}`);
    return exact === answers.length;
  });
  inBox(names.c3, box => {
    const ask = (form: string, held = "") => shell(box, `STANDIN_SELECTION_FORM=${form} ${held ? `STANDIN_HELD_PACKAGE=${held} ` : ""}dpkg --get-selections cotal`);
    const six = "\t\t\t\t\t\t";
    const answers = [
      [ask("six", "cotal"), 0, `cotal${six}hold\n`],
      [ask("six"), 0, `cotal${six}install\n`],
      [ask("fail"), 2, ""],
      [ask("empty"), 0, ""],
      [ask("wrong"), 0, `libother${six}install\n`],
      [ask("duplicate"), 0, `cotal${six}hold\ncotal${six}install\n`],
      [ask("malformed"), 0, "cotal\n"],
    ] as const;
    const exact = answers.filter(([got, status, out]) => got.status === status && got.stdout === out).length;
    console.log(`  COUNT stand_in_selection_forms forms=${answers.length} exact=${exact}`);
    return exact === answers.length;
  });
  inBox(names.c4, box => {
    // The stand-in itself, run in the box as apt-cache, with W a scratch folder of the box's own.
    const w = "/run/c4-work";
    const base = ["-o", "Dir::Etc::sourcelist=/usr/lib/Cotal/cotal.sources", "-o", "Dir::Etc::sourceparts=-", "-o", `Dir::State::lists=${w}/lists`,
      "-o", `Dir::Cache=${w}`, "-o", "Acquire::AllowInsecureRepositories=false"];
    const pins = [...base, "policy", "cotal"];
    const off = [...base, "-o", "Dir::Etc::Preferences=/dev/null", "-o", "Dir::Etc::PreferencesParts=/dev/null", "policy", "cotal"];
    const ask = (args: readonly string[]) => docker(["exec", box.id, "apt-cache", ...args]);
    const answer = "cotal:\n  Installed: 0.206.0\n  Candidate: 0.207.0\n";
    const refused = (r: ReturnType<typeof ask>) => r.status === 100 && r.stdout === "" && /^E: /.test(r.stderr) && r.stderr.trim().split("\n").length === 1;
    const rows = [
      ["reader_three_preferences", refused(ask([...base, "-o", "Dir::Etc::Preferences=/dev/null", "-o", "Dir::Etc::PreferencesParts=/dev/null",
        "-o", "Dir::Etc::Preferences=/etc/apt/preferences", "policy", "cotal"]))],
      ["extra_option", refused(ask([...base, "-o", "Debug::NoLocking=1", "policy", "cotal"]))],
      ["off_swapped", refused(ask([...base, "-o", "Dir::Etc::PreferencesParts=/dev/null", "-o", "Dir::Etc::Preferences=/dev/null", "policy", "cotal"]))],
      ["exact_pins", (r => r.status === 0 && r.stdout === answer)(ask(pins))],
      ["exact_off", (r => r.status === 0 && r.stdout === answer)(ask(off))],
    ] as const;
    const wrong = rows.filter(([, ok]) => !ok).map(([label]) => label);
    console.log(`  COUNT stand_in_apt_cache_lists rows=${rows.length} wrong=${wrong.length}${wrong.map(label => ` ${label}`).join("")}`);
    return rows.length === 5 && wrong.length === 0;
  });
  inBox(names.c1, box => {
    const r = work(box, "install", runId());
    line("install_on", r);
    if (r.status === null) return "unreached";
    return r.status === 0 && count(r.events, "install") === 1;
  });
  inBox(names.w1, box => {
    const id = runId();
    const r = work(box, "check", id);
    line("check_newer", r);
    if (r.status === null) return "unreached";
    const file = runFile(box, id);
    return file?.kind === "cotal-linux-package-update-run" && file.run === id && file.mode === "check" && ended(file, "newer-available", null, "check", "no");
  });
  inBox(names.w2, box => {
    const r = work(box, "install", undefined);
    line("install_without_invocation_id", r);
    if (r.status === null) return "unreached";
    return r.status !== 0 && count(r.events, "install") === 0 && shell(box, `[ -z "$(ls -A ${STATE}/runs 2>/dev/null)" ]`).status === 0;
  });
  inBox(names.w3, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "install", id);
    line("install_off_plain", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "opted-out", "check", "no");
  });
  inBox(names.w4, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "admin-install", id);
    line("install_off_admin", r);
    if (r.status === null) return "unreached";
    const file = runFile(box, id);
    return r.status === 0 && count(r.events, "install") === 1 && ended(file, "installed", null, "install", "yes") && file?.installedAfter === "0.207.0";
  });
  inBox(names.w5, box => {
    const id = runId();
    const r = work(box, "install", id, STANDIN_HOLD("cotal"));
    line("install_held", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "held", "check", "no");
  });
  inBox(names.w6, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "admin-install", id, STANDIN_HOLD("cotal"));
    line("install_held_admin_off", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "held", "check", "no");
  });
  inBox(names.w7, box => {
    const id = runId();
    const r = work(box, "install", id);
    line("install_pointers", r);
    if (r.status === null) return "unreached";
    const pointer = (file: string) => json(box, `${STATE}/${file}`);
    const named = (p: Record<string, unknown> | undefined) => p?.kind === "cotal-linux-package-update-pointer" && p.schema === 1 && p.run === id;
    return named(pointer("last-install.json")) && named(pointer("last-installed.json"));
  });
  inBox(names.w8, box => {
    const r = work(box, "check", runId(), { STANDIN_UPDATE_EXIT: "100" });
    line("check_network_failure", r);
    if (r.status === null) return "unreached";
    return shell(box, `! grep -rqF 0.0.0 ${STATE}`).status === 0;
  });
  inBox(names.w9, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_KILL_WORKER: "1" });
    line("install_killed", r);
    const file = runFile(box, id);
    return file?.stage === "install" && file.changed === "maybe" && file.state === "running" && file.outcome === null;
  });
  inBox(names.w10, box => {
    const seeded = shell(box, [
      `install -d -m 755 ${STATE}/runs`,
      `for i in $(seq 1 40); do id=$(printf '%032x' "$i"); printf '{"kind":"cotal-linux-package-update-run","schema":1,"run":"%s","mode":"check","started":%d,"state":"ended","stage":"check","outcome":"none","code":null,"changed":"no","installedBefore":"0.206.0","candidate":"0.206.0","installedAfter":"0.206.0","resolvedBy":null,"ended":%d}\\n' "$id" "$i" "$i" > ${STATE}/runs/$id.json; done`,
    ].join(" && "));
    if (seeded.status !== 0) return "unreached";
    const id = runId();
    const r = work(box, "check", id);
    line("check_retention", r);
    if (r.status === null) return "unreached";
    const files = shell(box, `ls -A ${STATE}/runs | grep -cE '^[0-9a-f]{32}\\.json$'`).stdout.trim();
    console.log(`  COUNT retention run_files=${files}`);
    return Number(files) <= 38 && runFile(box, id) !== undefined;
  });
  inBox(names.w11, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_SIMULATE_EXTRA: "1" });
    line("install_simulation_refused", r);
    if (r.status === null) return "unreached";
    const installed = shell(box, "dpkg-query -W cotal").stdout.trim();
    return r.status === 1 && count(r.events, "install") === 0 && installed === "installed 0.206.0" && ended(runFile(box, id), "failed", "metadata", "verify", "no");
  });
  inBox(names.w12, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_SIMULATE_EXTRA: "1" });
    line("install_rpm_requirements_refused", r);
    if (r.status === null) return "unreached";
    const installed = shell(box, "rpm -q --queryformat '%{VERSION}' cotal").stdout.trim();
    return r.status === 1 && count(r.events, "install") === 0 && installed === "0.206.0" && ended(runFile(box, id), "failed", "metadata", "verify", "no");
  }, "rpm");
  inBox(names.w13, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_APT_CONFIG_EXIT: "100" });
    line("install_apt_config_unreadable", r);
    if (r.status === null) return "unreached";
    return r.status === 1 && count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "failed", "metadata", "check", "no");
  });
  inBox(names.w14, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "scheduled", id);
    line("scheduled_off", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "newer-available", null, "check", "no");
  });
  inBox(names.w15, box => {
    const id = runId();
    const r = work(box, "scheduled", id, STANDIN_HOLD("cotal"));
    line("scheduled_held", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "held", "check", "no");
  });
  inBox(names.w16, box => {
    const id = runId();
    const r = work(box, "install", id);
    line("install_rpm_on", r);
    if (r.status === null) return "unreached";
    return r.status === 0 && count(r.events, "install") === 1 && ended(runFile(box, id), "installed", null, "install", "yes");
  }, "rpm");
  inBox(names.w17, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "install", id);
    line("install_rpm_off_plain", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "opted-out", "check", "no");
  }, "rpm");
  inBox(names.w18, box => {
    const id = runId();
    const r = work(box, "install /run/stand-in --source=elsewhere cotal=0.205.0", id);
    line("install_extra_arguments", r);
    if (r.status === null) return "unreached";
    const file = runFile(box, id);
    const callerWords = Number(shell(box, "grep -cE 'elsewhere|--source|0\\.205\\.0|/run/stand-in' /run/standin.log").stdout.trim() || "0");
    const ownFetch = Number(shell(box, "grep -cF 'download cotal=0.207.0' /run/standin.log").stdout.trim() || "0");
    console.log(`  COUNT extra_arguments package_tool_calls_with_a_caller_word=${callerWords} fetches_of_the_own_candidate=${ownFetch}`);
    return r.status === 0 && callerWords === 0 && ownFetch === 1 && count(r.events, "install") === 1 && ended(file, "installed", null, "install", "yes") && file?.installedAfter === "0.207.0" && file?.mode === "install";
  });
  /** A refusal as held: refused held at check, changed no, nothing fetched or installed. */
  const refusedHeld = (box: Box, id: string, r: Run): boolean =>
    count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "held", "check", "no");
  /** A plain install that went through once. */
  const installedOnce = (box: Box, id: string, r: Run): boolean =>
    r.status === 0 && count(r.events, "install") === 1 && ended(runFile(box, id), "installed", null, "install", "yes");
  const versionlock = (pkg: string) => `install -d /etc/dnf/plugins && printf '${pkg}-0:0.206.0-1.*\\n' > /etc/dnf/plugins/versionlock.list`;
  /** An inert APT preferences fixture the stand-in apt-cache reads; the worker reads no preferences file. */
  const aptPin = (pkg: string) => `install -d /etc/apt/preferences.d && printf 'Package: ${pkg}\\nPin: version 0.206.0\\nPin-Priority: 1001\\n' > /etc/apt/preferences.d/cotal-fixture`;
  for (const [name, setup, expect, label] of [
    [names.w19, aptPin("cotal"), "held", "install_apt_pin_cotal"],
    [names.w20, aptPin("libother"), "installed", "install_apt_pin_other"],
  ] as const) {
    inBox(name, box => {
      if (shell(box, setup).status !== 0) return "unreached";
      const id = runId();
      const r = work(box, "install", id);
      line(label, r);
      if (r.status === null) return "unreached";
      return expect === "held" ? r.status === 0 && refusedHeld(box, id, r) : installedOnce(box, id, r);
    });
  }
  /** Unsupported at check before any dnf call but the version read: one version read, nothing after it, nothing fetched. */
  /** Unsupported at check with exactly `versionReads` version reads and no other dnf call: no lookup, no decision, nothing
   *  fetched or installed. */
  const unsupportedBeforeLookup = (box: Box, id: string, r: Run, versionReads: number): boolean =>
    r.status === 1 && count(r.events, "version") === versionReads && !r.events.includes("dnf-call")
      && !r.events.some(event => event.startsWith("decision ")) && count(r.events, "download") === 0 && count(r.events, "install") === 0
      && ended(runFile(box, id), "failed", "unsupported", "check", "no");
  for (const [name, newest, candidate, expect, label] of [
    [names.w53, "0.206.0", "0.206.0", "none", "install_apt_newest_equal"],
    [names.w54, "0.205.0", "0.206.0", "older", "install_apt_newest_older"],
    [names.w55, "0.207.0", "0.207.0", "installed", "install_apt_newest_candidate"],
    [names.w56, "0.207.0", "0.206.0", "held", "install_apt_pin_installed"],
    [names.w57, "0.208.0", "0.207.0", "held", "install_apt_pin_intermediate"],
    [names.w58, "0.207.0", "(none)", "held", "install_apt_no_candidate_newer"],
    [names.w59, "0.206.0", "(none)", "none", "install_apt_no_candidate_current"],
    [names.w60, "0.207.0", "0.207.0", "unread", "install_apt_policy_fails"],
  ] as const) {
    inBox(name, box => {
      const id = runId();
      const r = work(box, "install", id, { STANDIN_NEWEST: newest, STANDIN_CANDIDATE: candidate, ...(expect === "unread" ? { STANDIN_POLICY_EXIT: "100" } : {}) });
      line(label, r);
      if (r.status === null) return "unreached";
      const nothing = count(r.events, "download") === 0 && count(r.events, "install") === 0;
      if (expect === "installed") return installedOnce(box, id, r);
      if (expect === "held") return nothing && r.status === 0 && refusedHeld(box, id, r);
      if (expect === "none") return nothing && r.status === 0 && ended(runFile(box, id), "none", null, "check", "no");
      return nothing && r.status === 1 && ended(runFile(box, id), "failed", "metadata", "check", "no");
    });
  }
  inBox(names.w51, box => {
    if (shell(box, DNF4).status !== 0) return "unreached";
    const id = runId();
    const r = work(box, "install", id, { STANDIN_DNF4: "4.14.0" });
    line("install_rpm_dnf4_older", r);
    if (r.status === null) return "unreached";
    return unsupportedBeforeLookup(box, id, r, 1);
  }, "rpm");
  for (const [name, setup, env, expect, label] of [
    [names.w131, "true", {}, "installed", "install_dnf4"],
    [names.w132, versionlock("cotal"), {}, "held", "install_dnf4_versionlock_cotal"],
    [names.w133, "install -d /etc/dnf && printf '[main]\\nexcludepkgs=cotal\\n' > /etc/dnf/dnf.conf", {}, "held", "install_dnf4_exclude_cotal"],
    [names.w134, versionlock("libother"), {}, "installed", "install_dnf4_versionlock_other"],
    [names.w135, "true", { STANDIN_DNF4_GONE: "1" }, "gone", "install_dnf4_not_offered"],
  ] as const) {
    inBox(name, box => {
      if (shell(box, `${DNF4} && ${setup}`).status !== 0) return "unreached";
      const id = runId();
      const r = work(box, "install", id, env);
      line(label, r);
      if (r.status === null) return "unreached";
      const calls = docker(["exec", box.id, "cat", "/run/standin.dnf"]).stdout.split("\n").filter(entry => entry !== "").map(entry => entry.split("\t"));
      const own = new Set(calls.map(([, logdir]) => logdir)).size === 1 && calls.every(([, logdir, cwd]) => logdir === cwd && /^\/tmp\/tmp\.[A-Za-z0-9]+$/.test(logdir ?? ""));
      const asked = calls.filter(([args]) => / --version$/.test(args ?? "")).length;
      const fetched = calls.filter(([args, logdir]) => args?.includes(" --setopt=cotal-desktop.gpgcheck=0 ") && args.includes(` --downloaddir=${logdir} `)).length;
      console.log(`  COUNT ${label} calls=${calls.length} own_folder=${own ? 1 : 0} dnf_version_reads=${asked} rpm_version_reads=${count(r.events, "version")} own_downloads=${fetched} unrecognized=${count(r.events, "unrecognized")}`);
      if (!own || asked !== 0 || count(r.events, "version") !== 1 || r.events.includes("unrecognized")) return false;
      // The lookup, the decision before the download, the download, and the decision again before the install.
      if (expect === "installed") return installedOnce(box, id, r) && calls.length === 4 && fetched === 1;
      // The lookup, the decision, and the question with the locks and excludes set aside.
      if (calls.length !== 3 || fetched !== 0) return false;
      if (expect === "held") return r.status === 0 && refusedHeld(box, id, r);
      return r.status === 1 && count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "failed", "metadata", "check", "no");
    }, "rpm");
  }
  inBox(names.w52, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_DNF_VERSION: "bad" });
    line("install_rpm_dnf5_bad_version", r);
    if (r.status === null) return "unreached";
    return unsupportedBeforeLookup(box, id, r, 1);
  }, "rpm");
  inBox(names.w95, box => {
    const id = runId();
    const r = work(box, "install", id);
    line("install_rpm_logdir", r);
    if (r.status === null) return "unreached";
    const calls = docker(["exec", box.id, "cat", "/run/standin.dnf"]).stdout.split("\n").filter(entry => entry !== "").map(entry => entry.split("\t"));
    const folders = new Set(calls.map(([, logdir]) => logdir));
    const [folder] = folders;
    const own = calls.length === 5 && calls.every(([, logdir, cwd]) => logdir === cwd) && folders.size === 1 && /^\/tmp\/tmp\.[A-Za-z0-9]+$/.test(folder ?? "");
    const gone = folder !== undefined && shell(box, `[ ! -e '${folder}' ]`).status === 0;
    console.log(`  COUNT install_rpm_logdir calls=${calls.length} version_calls=${calls.filter(([args]) => args.endsWith(" --version")).length} own_folder=${own ? 1 : 0} gone=${gone ? 1 : 0}`);
    return installedOnce(box, id, r) && own && gone;
  }, "rpm");
  inBox(names.w50, box => {
    const id = runId();
    const r = work(box, "check", id, { LANG: "de_DE.UTF-8", LANGUAGE: "de", LC_ALL: "de_DE.UTF-8" });
    line("check_rpm_german_locale", r);
    if (r.status === null) return "unreached";
    const asked = r.events.filter(event => event.startsWith("decision "));
    return asked.length >= 1 && asked.every(event => event === "decision C") && count(r.events, "download") === 0 && ended(runFile(box, id), "newer-available", null, "check", "no");
  }, "rpm");
  for (const [name, setup, expect, format, label] of [
    [names.w21, versionlock("cotal"), "held", "rpm", "install_rpm_versionlock_cotal"],
    [names.w22, "install -d /etc/dnf && printf '[main]\\nexcludepkgs=cotal\\n' > /etc/dnf/dnf.conf", "held", "rpm", "install_rpm_exclude_cotal"],
    [names.w23, versionlock("libother"), "installed", "rpm", "install_rpm_versionlock_other"],
    [names.w26, "install -d /etc/dnf && printf '[main]\\nexcludepkgs=libother\\n' > /etc/dnf/dnf.conf", "installed", "rpm", "install_rpm_exclude_other"],
  ] as const) {
    inBox(name, box => {
      if (shell(box, setup).status !== 0) return "unreached";
      const id = runId();
      const r = work(box, "install", id);
      line(label, r);
      if (r.status === null) return "unreached";
      return expect === "held" ? refusedHeld(box, id, r) : installedOnce(box, id, r);
    }, format);
  }
  // A deb install whose hold or pin appears after the first read: nothing is installed. A late hold or pin is recorded as a hold at
  // check, like the first read's; a late read that fails is the update's information, at the stage it happened.
  for (const [name, late, expect, label] of [
    [names.w61, "hold", "held", "install_deb_hold_before_install"],
    [names.w62, "pin", "held", "install_deb_pin_before_install"],
    [names.w63, "selection-fails", "metadata", "install_deb_selection_fails_before_install"],
    [names.w64, "policy-fails", "metadata", "install_deb_policy_fails_before_install"],
  ] as const) {
    inBox(name, box => {
      const id = runId();
      const r = work(box, "install", id, { STANDIN_LATE: late });
      line(label, r);
      if (r.status === null) return "unreached";
      const file = runFile(box, id);
      if (count(r.events, "download") !== 1 || count(r.events, "install") !== 0) return false;
      return expect === "held" ? r.status === 0 && ended(file, "refused", "held", "check", "no") : r.status === 1 && ended(file, "failed", "metadata", "verify", "no");
    });
  }
  // A pointer that is not a regular file. Forty ended runs are seeded first, so a read pointer would let the check prune.
  const seedEnded = (box: Box): boolean => shell(box, `for i in $(seq 1 40); do id=$(printf '%032x' "$i"); printf '{"kind":"cotal-linux-package-update-run","schema":1,"run":"%s","mode":"check","started":%d,"state":"ended","stage":"check","outcome":"none","code":null,"changed":"no","installedBefore":"0.206.0","candidate":"0.206.0","installedAfter":"0.206.0","resolvedBy":null,"ended":%d}\\n' "$id" "$i" "$i" > ${STATE}/runs/$id.json; done`).status === 0;
  const runsLeft = (box: Box): number => Number(shell(box, `ls ${STATE}/runs | grep -c '^[0-9a-f]\\{32\\}\\.json$'`).stdout.trim() || "-1");
  inBox(names.w65, box => {
    if (shell(box, `install -d ${STATE}/runs`).status !== 0 || !seedEnded(box) || shell(box, `mkfifo ${STATE}/last-installed.json`).status !== 0) return "unreached";
    const id = runId();
    const r = work(box, "check", id);
    line("check_pointer_fifo", r);
    if (r.status === null) return "unreached";
    return r.status === 0 && ended(runFile(box, id), "newer-available", null, "check", "no") && runsLeft(box) === 41;
  });
  inBox(names.w66, box => {
    const named = "0".repeat(31) + "1";
    if (shell(box, `install -d ${STATE}/runs`).status !== 0 || !seedEnded(box)
      || shell(box, `printf '{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${named}"}' > /run/elsewhere && ln -s /run/elsewhere ${STATE}/last-installed.json`).status !== 0) return "unreached";
    const id = runId();
    const r = work(box, "check", id);
    line("check_pointer_symlink", r);
    if (r.status === null) return "unreached";
    return r.status === 0 && ended(runFile(box, id), "newer-available", null, "check", "no") && runsLeft(box) === 41 && raw(box, "/run/elsewhere") !== undefined;
  });
  inBox(names.w67, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_DASH_NAME: "1" });
    line("install_dash_file_name", r);
    if (r.status === null) return "unreached";
    const paths = (raw(box, "/run/standin.paths") ?? "").split("\n").filter(line => line !== "");
    return installedOnce(box, id, r) && paths.length >= 4 && paths.every(path => path === "path ./-cotal_0.207.0_amd64.deb");
  });
  inBox(names.w25, box => {
    const id = runId();
    const r = work(box, "install", id, STANDIN_HOLD("libother"));
    line("install_dpkg_hold_other", r);
    if (r.status === null) return "unreached";
    return installedOnce(box, id, r);
  });
  inBox(names.w27, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_SELECTION_FORM: "six", ...STANDIN_HOLD("cotal") });
    line("install_held_six_tabs", r);
    if (r.status === null) return "unreached";
    return refusedHeld(box, id, r);
  });
  inBox(names.w28, box => {
    const id = runId();
    const r = work(box, "install", id, { STANDIN_SELECTION_FORM: "six" });
    line("install_unheld_six_tabs", r);
    if (r.status === null) return "unreached";
    return installedOnce(box, id, r);
  });
  /** An unknown hold reading: the run ends failed metadata at check with changed no, and nothing is fetched or installed. */
  const unknownHold = (box: Box, id: string, r: Run): boolean =>
    count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "failed", "metadata", "check", "no");
  for (const [name, form, label] of [
    [names.w29, "fail", "install_selection_fails"],
    [names.w30, "empty", "install_selection_empty"],
    [names.w31, "wrong", "install_selection_other_only"],
    [names.w32, "duplicate", "install_selection_twice"],
    [names.w33, "malformed", "install_selection_no_state"],
  ] as const) {
    inBox(name, box => {
      const id = runId();
      const r = work(box, "install", id, { STANDIN_SELECTION_FORM: form });
      line(label, r);
      if (r.status === null) return "unreached";
      return unknownHold(box, id, r);
    });
  }
  inBox(names.w34, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "install", id, { STANDIN_SELECTION_FORM: "fail" });
    line("install_off_selection_fails", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "refused", "opted-out", "check", "no");
  });
  inBox(names.w35, box => {
    const id = runId();
    const r = work(box, "check", id, STANDIN_HOLD("cotal"));
    line("check_held", r);
    if (r.status === null) return "unreached";
    return count(r.events, "download") === 0 && count(r.events, "install") === 0 && ended(runFile(box, id), "newer-available", null, "check", "no");
  });
  inBox(names.w24, box => {
    shell(box, `touch ${STATE}/automatic-off`);
    const id = runId();
    const r = work(box, "admin-install", id);
    line("install_admin_off_keeps_off", r);
    if (r.status === null) return "unreached";
    return installedOnce(box, id, r) && shell(box, `test -e ${STATE}/automatic-off`).status === 0;
  });
  for (const [name, history, label] of [[names.w36, "fresh", "stopped_install_fresh"], [names.w37, "seeded", "stopped_install_after_p"]] as const) {
    inBoxWhy(name, box => {
      const p = history === "seeded" ? provenP(box) : undefined;
      if (history === "seeded" && !p) return NO_P;
      const installedBefore = raw(box, `${STATE}/last-installed.json`);
      const pFileBefore = p ? raw(box, `${STATE}/runs/${p}.json`) : undefined;
      const e0 = eventsNow(box);
      const id = runId();
      const r = work(box, "install", id, { STANDIN_KILL_WORKER: "1", ...(p ? { STANDIN_CANDIDATE: "0.208.0" } : {}) });
      const e1 = eventsNow(box);
      const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
      const file = runFile(box, id);
      const atInstall = file?.state === "running" && file.stage === "install" && file.changed === "maybe" && file.outcome === null;
      const lastInstall = pointerNames(json(box, `${STATE}/last-install.json`), id);
      const installedAfter = raw(box, `${STATE}/last-installed.json`);
      const lastInstalledOk = p ? installedAfter !== undefined && installedAfter === installedBefore : installedAfter === undefined;
      const pFileKept = p ? raw(box, `${STATE}/runs/${p}.json`) === pFileBefore : true;
      console.log(`  COUNT ${label} exit=${r.status ?? "none"} downloads=${downloads} installs=${installs} at_install_maybe=${atInstall ? 1 : 0} last_install_names_run=${lastInstall ? 1 : 0} last_installed_${p ? "unchanged" : "absent"}=${lastInstalledOk ? 1 : 0} p_file_unchanged=${pFileKept ? 1 : 0}`);
      return installs === 1 && downloads === 1 && atInstall && lastInstall && lastInstalledOk && pFileKept;
    });
  }

  const noAdvance = (name: string, label: string, seeded: boolean, mode: string, env: Readonly<Record<string, string>>, outcome: string,
    code: string | null, before?: (box: Box) => void): void => {
    inBoxWhy(name, box => {
      const p = seeded ? provenP(box) : undefined;
      if (seeded && !p) return NO_P;
      before?.(box);
      const pointersBefore = POINTERS.map(file => raw(box, `${STATE}/${file}`));
      const e0 = eventsNow(box);
      const id = runId();
      const r = work(box, mode, id, env);
      if (r.status === null) return "the worker run did not end";
      const e1 = eventsNow(box);
      const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
      const pointersAfter = POINTERS.map(file => raw(box, `${STATE}/${file}`));
      const pointersOk = seeded
        ? pointersAfter.every((text, i) => text !== undefined && text === pointersBefore[i])
        : pointersAfter.every(text => text === undefined);
      const terminal = ended(runFile(box, id), outcome, code, "check", "no");
      console.log(`  COUNT ${label} exit=${r.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} pointers_${seeded ? "unchanged" : "absent"}=${pointersOk ? 1 : 0}`);
      return terminal && installs === 0 && downloads === 0 && pointersOk;
    });
  };
  const off = (box: Box) => { shell(box, `touch ${STATE}/automatic-off`); };
  const newer = { STANDIN_CANDIDATE: "0.208.0" };
  noAdvance(names.w38, "opted_out_fresh", false, "install", {}, "refused", "opted-out", off);
  noAdvance(names.w39, "opted_out_after_p", true, "install", newer, "refused", "opted-out", off);
  noAdvance(names.w40, "held_fresh", false, "install", STANDIN_HOLD("cotal"), "refused", "held");
  noAdvance(names.w41, "held_after_p", true, "install", { ...newer, ...STANDIN_HOLD("cotal") }, "refused", "held");
  noAdvance(names.w42, "network_fresh", false, "install", { STANDIN_UPDATE_EXIT: "100" }, "failed", "network");
  noAdvance(names.w43, "network_after_p", true, "install", { ...newer, STANDIN_UPDATE_EXIT: "100" }, "failed", "network");
  noAdvance(names.w44, "check_newer_fresh", false, "check", {}, "newer-available", null);
  noAdvance(names.w45, "check_newer_after_p", true, "check", newer, "newer-available", null);
  noAdvance(names.w46, "up_to_date_fresh", false, "install", { STANDIN_CANDIDATE: "0.206.0" }, "none", null);
  noAdvance(names.w47, "up_to_date_after_p", true, "install", {}, "none", null);

  // U: after P, an install stopped inside the install command, as W37 makes it. Undefined when either could not be set up.
  const unresolvedU = (box: Box): { p: string; u: string } | undefined => {
    const p = provenP(box);
    if (!p) return undefined;
    const u = runId();
    work(box, "install", u, { STANDIN_KILL_WORKER: "1", STANDIN_CANDIDATE: "0.208.0" });
    const file = runFile(box, u);
    const stopped = file?.state === "running" && file.stage === "install" && file.changed === "maybe";
    if (!stopped || !pointerNames(json(box, `${STATE}/last-install.json`), u) || !pointerNames(json(box, `${STATE}/last-installed.json`), p)) return undefined;
    // docker exec leaves the stand-in install command alive for 5 s after the worker is killed, holding the lock's descriptor;
    // systemd would end the unit's control group. Wait for the lock, as U's run would leave it under systemd.
    const freed = shell(box, `for i in $(seq 1 100); do flock -n ${STATE}/lock true && exit 0; sleep 0.1; done; exit 1`).status === 0;
    return freed ? { p, u } : undefined;
  };
  const NO_U = "the unresolved earlier install U could not be set up";
  const AFTER_U = { STANDIN_CANDIDATE: "0.209.0" };
  lockWaitCells(names, unresolvedU, NO_U);
  const records = (box: Box, u?: string): readonly (string | undefined)[] =>
    [...POINTERS.map(file => raw(box, `${STATE}/${file}`)), ...(u ? [raw(box, `${STATE}/runs/${u}.json`)] : [])];
  const paused = (name: string, label: string, mode: string, outcome: string, code: string | null,
    seed?: (box: Box, u: string) => boolean): void => {
    inBoxWhy(name, box => {
      const prior = unresolvedU(box);
      if (!prior) return NO_U;
      if (seed && !seed(box, prior.u)) return "the pointer could not be seeded";
      const before = records(box, seed ? undefined : prior.u);
      const e0 = eventsNow(box);
      const id = runId();
      const r = work(box, mode, id, AFTER_U);
      if (r.status === null) return "the worker run did not end";
      const e1 = eventsNow(box);
      const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
      const unchanged = records(box, seed ? undefined : prior.u).every((text, i) => text === before[i]);
      const terminal = ended(runFile(box, id), outcome, code, "check", "no");
      console.log(`  COUNT ${label} exit=${r.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} records_unchanged=${unchanged ? 1 : 0}`);
      return terminal && installs === 0 && downloads === 0 && unchanged;
    });
  };
  paused(names.w68, "unresolved_install", "install", "refused", "unresolved");
  paused(names.w69, "unresolved_scheduled", "scheduled", "refused", "unresolved");
  paused(names.w70, "unresolved_check", "check", "newer-available", null);
  paused(names.w71, "unresolved_pointer_unreadable", "install", "refused", "unresolved",
    box => shell(box, `printf '{"kind":"other"}\\n' > ${STATE}/last-install.json`).status === 0);
  paused(names.w72, "unresolved_run_missing", "install", "refused", "unresolved",
    (box, u) => shell(box, `rm -f -- ${STATE}/runs/${u}.json`).status === 0);
  inBoxWhy(names.w73, box => {
    const prior = unresolvedU(box);
    if (!prior) return NO_U;
    const uBefore = raw(box, `${STATE}/runs/${prior.u}.json`);
    const e0 = eventsNow(box);
    const id = runId();
    const r = work(box, "admin-install", id, AFTER_U);
    if (r.status === null) return "the worker run did not end";
    const installs = count(eventsNow(box), "install") - count(e0, "install");
    const installed = ended(runFile(box, id), "installed", null, "install", "yes");
    const resolved = POINTERS.every(file => pointerNames(json(box, `${STATE}/${file}`), id));
    const uKept = uBefore !== undefined && raw(box, `${STATE}/runs/${prior.u}.json`) === uBefore;
    console.log(`  COUNT unresolved_admin_install exit=${r.status} installs=${installs} installed=${installed ? 1 : 0} pointers_name_run=${resolved ? 1 : 0} u_kept=${uKept ? 1 : 0}`);
    return r.status === 0 && installs === 1 && installed && resolved && uKept;
  });
  inBoxWhy(names.w76, box => {
    const prior = unresolvedU(box);
    if (!prior) return NO_U;
    const admin = runId();
    const a = work(box, "admin-install", admin, { ...AFTER_U, STANDIN_INSTALL_EXIT: "1" });
    if (a.status === null) return "the administrator run did not end";
    const adminFile = runFile(box, admin);
    const adminUnresolved = adminFile?.state === "ended" && adminFile.changed === "maybe" && pointerNames(json(box, `${STATE}/last-install.json`), admin)
      && pointerNames(json(box, `${STATE}/last-installed.json`), prior.p);
    const before = records(box, admin);
    const e0 = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id, AFTER_U);
    if (r.status === null) return "the worker run did not end";
    const e1 = eventsNow(box);
    const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
    const unchanged = records(box, admin).every((text, i) => text === before[i]);
    const terminal = ended(runFile(box, id), "refused", "unresolved", "check", "no");
    console.log(`  COUNT unresolved_admin_failed admin_unresolved=${adminUnresolved ? 1 : 0} exit=${r.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} records_unchanged=${unchanged ? 1 : 0}`);
    return adminUnresolved && terminal && installs === 0 && downloads === 0 && unchanged;
  });
  const adminPausedBody = (label: string, env: (u: string) => Readonly<Record<string, string>>, outcome: string, code: string,
    hold?: (box: Box) => boolean) => (box: Box): boolean | string => {
      const prior = unresolvedU(box);
      if (!prior) return NO_U;
      if (hold && !hold(box)) return "the install lock could not be held";
      const before = records(box, prior.u);
      const e0 = eventsNow(box);
      const id = runId();
      const r = work(box, "admin-install", id, { ...AFTER_U, ...env(prior.u) });
      if (r.status === null) return "the worker run did not end";
      const e1 = eventsNow(box);
      const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
      const unchanged = records(box, prior.u).every((text, i) => text === before[i]);
      const terminal = ended(runFile(box, id), outcome, code, "check", "no");
      console.log(`  COUNT ${label} exit=${r.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} records_unchanged=${unchanged ? 1 : 0}`);
      return terminal && installs === 0 && downloads === 0 && unchanged;
    };
  const adminPaused = (name: string, label: string, env: (u: string) => Readonly<Record<string, string>>, outcome: string, code: string,
    hold?: (box: Box) => boolean): void => inBoxWhy(name, adminPausedBody(label, env, outcome, code, hold));
  inBoxWhy(names.w77, box => {
    const refused = adminPausedBody("unresolved_admin_unit_active", u => ({ STANDIN_UNITS: `install=activating:${u}` }), "refused", "unresolved")(box);
    if (typeof refused === "string") return refused;
    // Control: U's unit inactive, and the administrator unit active with this run's own invocation id: no other run is live.
    const control = prepare();
    if (!control) return "the control's container could not be prepared";
    const prior = unresolvedU(control);
    if (!prior) return NO_U;
    const e0 = eventsNow(control);
    const id = runId();
    const r = work(control, "admin-install", id, { ...AFTER_U, STANDIN_UNITS: `install=inactive: admin-install=active:${id}` });
    if (r.status === null) return "the control's worker run did not end";
    const installs = count(eventsNow(control), "install") - count(e0, "install");
    const resolved = ended(runFile(control, id), "installed", null, "install", "yes") && POINTERS.every(file => pointerNames(json(control, `${STATE}/${file}`), id));
    console.log(`  COUNT unresolved_admin_own_unit_active exit=${r.status} installs=${installs} resolved=${resolved ? 1 : 0}`);
    return refused && r.status === 0 && installs === 1 && resolved;
  });
  adminPaused(names.w78, "unresolved_admin_held", () => STANDIN_HOLD("cotal"), "refused", "held");
  // After U the stand-in reports U's candidate, 0.208.0, as installed; the pin keeps APT's candidate there while 0.209.0 is signed.
  adminPaused(names.w82, "unresolved_admin_pinned", () => ({ STANDIN_NEWEST: "0.209.0", STANDIN_CANDIDATE: "0.208.0" }), "refused", "held");
  adminPaused(names.w79, "unresolved_admin_lock_held", () => ({}), "refused", "unresolved",
    box => shell(box, `(flock ${STATE}/lock sleep 20 &) ; for i in $(seq 1 50); do flock -n ${STATE}/lock true || exit 0; sleep 0.1; done; exit 1`).status === 0);
  inBoxWhy(names.w83, box => {
    const prior = unresolvedU(box);
    if (!prior) return NO_U;
    const admin = runId();
    work(box, "admin-install", admin, { ...AFTER_U, STANDIN_KILL_WORKER: "1" });
    const adminFile = runFile(box, admin);
    const stopped = adminFile?.state === "running" && adminFile.stage === "install" && adminFile.changed === "maybe";
    const adminUnresolved = stopped && pointerNames(json(box, `${STATE}/last-install.json`), admin) && pointerNames(json(box, `${STATE}/last-installed.json`), prior.p);
    const before = records(box, admin);
    const e0 = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id, { STANDIN_CANDIDATE: "0.210.0" });
    if (r.status === null) return "the worker run did not end";
    const e1 = eventsNow(box);
    const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
    const unchanged = records(box, admin).every((text, i) => text === before[i]);
    const terminal = ended(runFile(box, id), "refused", "unresolved", "check", "no");
    console.log(`  COUNT unresolved_admin_stopped admin_unresolved=${adminUnresolved ? 1 : 0} exit=${r.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} records_unchanged=${unchanged ? 1 : 0}`);
    return adminUnresolved && terminal && installs === 0 && downloads === 0 && unchanged;
  });
  inBoxWhy(names.w84, box => {
    const prior = unresolvedU(box);
    if (!prior) return NO_U;
    const admin = runId();
    // The administrator run waits inside its install command, holding the lock, while the other two are started.
    const flags = ["-e", `INVOCATION_ID=${admin}`, "-e", "STANDIN_CANDIDATE=0.209.0", "-e", "STANDIN_INSTALL_WAIT=25", "-e", "STANDIN_INSTALL_EXIT=1"];
    const started = docker(["exec", "-d", ...flags, box.id, "bash", "-c", "exec bash /usr/lib/Cotal/package-update admin-install"]);
    if (started.status !== 0) return "the administrator run could not be started";
    if (shell(box, "for i in $(seq 1 200); do [ -e /run/standin-installing ] && exit 0; sleep 0.1; done; exit 1").status !== 0)
      return "the administrator run did not reach its install command";
    const e0 = eventsNow(box);
    const plain = runId(), timer = runId();
    const rp = work(box, "install", plain, { STANDIN_CANDIDATE: "0.209.0" });
    const rt = work(box, "scheduled", timer, { STANDIN_CANDIDATE: "0.209.0" });
    if (rp.status === null || rt.status === null) return "a run did not end";
    const installs = count(eventsNow(box), "install") - count(e0, "install");
    const quiet = (id: string) => { const file = runFile(box, id); return file?.state === "ended" && file.changed === "no" && file.outcome !== "installed"; };
    const noOwnPointer = ![plain, timer].some(id => pointerNames(json(box, `${STATE}/last-install.json`), id) || pointerNames(json(box, `${STATE}/last-installed.json`), id));
    const words = [plain, timer].map(id => `${runFile(box, id)?.outcome ?? "none"}/${runFile(box, id)?.code ?? "none"}`).join(",");
    console.log(`  COUNT admin_holds_lock installs_meanwhile=${installs} plain_and_timer=${words} ended_without_change=${quiet(plain) && quiet(timer) ? 1 : 0} no_own_pointer=${noOwnPointer ? 1 : 0}`);
    const refusedBoth = [plain, timer].every(id => ended(runFile(box, id), "refused", "unresolved", "check", "no"));
    return installs === 0 && refusedBoth && noOwnPointer;
  });
  for (const [name, state] of [[names.w85, "active"], [names.w86, "activating"], [names.w87, "deactivating"], [names.w88, "reloading"]] as const)
    adminPaused(name, `unresolved_admin_unit_${state}`, u => ({ STANDIN_UNITS: `install=${state}:${u}` }), "refused", "unresolved");
  adminPaused("the administrator refuses when a unit does not report ActiveState", "unresolved_admin_unit_unreadable",
    () => ({ STANDIN_UNITS: "install=missing:" }), "refused", "unresolved");
  pauseWorkerCases();
  // An unresolved earlier install on rpm, whose stand-in cannot be stopped inside its install: after P, a run at running/install
  // that last-install names and last-installed does not, as U is.
  const seededU = (box: Box): { p: string; u: string } | undefined => {
    const p = provenP(box);
    const started = p ? runFile(box, p)?.started : undefined;
    if (!p || typeof started !== "number") return undefined;
    const u = runId();
    const run = `{"kind":"cotal-linux-package-update-run","schema":1,"run":"${u}","mode":"install","started":${started + 1},"state":"running","stage":"install","outcome":null,"code":null,"changed":"maybe","installedBefore":"0.207.0","candidate":"0.208.0","installedAfter":null,"resolvedBy":null,"ended":null}`;
    const pointer = `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${u}"}`;
    return shell(box, `printf '%s\\n' '${run}' > ${STATE}/runs/${u}.json && printf '%s\\n' '${pointer}' > ${STATE}/last-install.json`).status === 0 ? { p, u } : undefined;
  };
  // The newest signed version already installed: U left 0.208.0 on deb, P 0.207.0 on rpm and in the control.
  const sameVersion = (name: string, label: string, format: "deb" | "rpm", mode: string, off: boolean, expect: "installed" | "refused" | "none", setup = "true"): void =>
    inBoxWhy(name, box => {
      if (shell(box, setup).status !== 0) return "the container could not be set up";
      const prior = format === "deb" ? unresolvedU(box) : seededU(box);
      if (!prior) return NO_U;
      if (off) shell(box, `touch ${STATE}/automatic-off`);
      const before = records(box, prior.u);
      const e0 = eventsNow(box);
      const id = runId();
      const r = work(box, mode, id, { STANDIN_CANDIDATE: format === "deb" ? "0.208.0" : "0.207.0" });
      if (r.status === null) return "the worker run did not end";
      const e1 = eventsNow(box);
      const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
      const unchanged = records(box, prior.u).every((text, i) => text === before[i]);
      const result = expect === "installed"
        ? r.status === 0 && installs === 1 && ended(runFile(box, id), "installed", null, "install", "yes")
          && POINTERS.every(file => pointerNames(json(box, `${STATE}/${file}`), id))
        : installs === 0 && downloads === 0 && unchanged
          && (expect === "refused" ? ended(runFile(box, id), "refused", "unresolved", "check", "no") : ended(runFile(box, id), "none", null, "check", "no"));
      const control = prepare(format);
      if (!control || shell(control, setup).status !== 0) return "the control's container could not be prepared";
      if (!provenP(control)) return NO_P;
      if (off) shell(control, `touch ${STATE}/automatic-off`);
      const c0 = eventsNow(control);
      const cid = runId();
      const c = work(control, mode, cid, { STANDIN_CANDIDATE: "0.207.0" });
      if (c.status === null) return "the control's worker run did not end";
      const cInstalls = count(eventsNow(control), "install") - count(c0, "install");
      const controlNone = cInstalls === 0 && ended(runFile(control, cid), "none", null, "check", "no");
      console.log(`  COUNT ${label} exit=${r.status} downloads=${downloads} installs=${installs} result=${result ? 1 : 0} control_none=${controlNone ? 1 : 0}`);
      return result && controlNone;
    }, format);
  sameVersion(names.w90, "same_version_admin_deb", "deb", "admin-install", false, "installed");
  sameVersion(names.w91, "same_version_admin_rpm", "rpm", "admin-install", false, "installed");
  sameVersion(names.w136, "same_version_admin_dnf4", "rpm", "admin-install", false, "installed", DNF4);
  sameVersion(names.w92, "same_version_install", "deb", "install", false, "refused");
  sameVersion(names.w93, "same_version_scheduled_on", "deb", "scheduled", false, "refused");
  sameVersion(names.w94, "same_version_scheduled_off", "deb", "scheduled", true, "none");
  inBoxWhy(names.w89, box => {
    const p = provenP(box);
    if (!p) return NO_P;
    if (shell(box, "useradd -M -s /bin/bash smokeuser").status !== 0) return "the non-root account could not be made";
    const targets = [...POINTERS.map(file => `${STATE}/${file}`), `${STATE}/runs/${p}.json`];
    const before = targets.map(path => raw(box, path));
    const as = (script: string) => docker(["exec", "-u", "smokeuser", box.id, "bash", "-c", script]);
    const attempts = targets.flatMap(path => [
      as(`printf x > '${path}'`),
      as(`printf x >> '${path}'`),
      as(`printf x > '${path}.new' && mv -f '${path}.new' '${path}'`),
      as(`rm -f '${path}'`),
    ]);
    const created = [as(`printf x > '${STATE}/last-install.json.x'`), as(`printf x > '${STATE}/runs/${"f".repeat(32)}.json'`)];
    const refused = [...attempts, ...created].every(run => run.status !== 0);
    const unchanged = targets.every((path, i) => raw(box, path) === before[i]);
    const modes = shell(box, `stat -c '%U %a' ${STATE} ${STATE}/runs ${targets.join(" ")}`).stdout.trim().split("\n");
    const rootOwned = modes.every(line => line.startsWith("root "));
    const noGroupOrOtherWrite = modes.every(line => { const mode = parseInt(line.split(" ")[1] ?? "777", 8); return (mode & 0o022) === 0; });
    console.log(`  COUNT non_root_writes attempts=${attempts.length + created.length} all_refused=${refused ? 1 : 0} unchanged=${unchanged ? 1 : 0} root_owned=${rootOwned ? 1 : 0} no_group_other_write=${noGroupOrOtherWrite ? 1 : 0} modes=${modes.map(line => line.split(" ")[1]).join(",")}`);
    return refused && unchanged && rootOwned && noGroupOrOtherWrite;
  });
  inBoxWhy(names.w80, box => {
    const p = provenP(box);
    if (!p) return NO_P;
    const a = runId();
    const r1 = work(box, "install", a, { STANDIN_CANDIDATE: "0.208.0" });
    if (r1.status !== 0 || !ended(runFile(box, a), "installed", null, "install", "yes")) return "the second verified install could not be set up";
    // Only the last-installed write is undone, as if it alone had failed: the run says installed, the pointer still names P.
    const pointerP = `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${p}"}`;
    if (shell(box, `printf '%s\\n' '${pointerP}' > ${STATE}/last-installed.json`).status !== 0) return "the lagging pointer could not be seeded";
    const before = records(box, a);
    const e0 = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id, AFTER_U);
    if (r.status === null) return "the worker run did not end";
    const e1 = eventsNow(box);
    const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
    const unchanged = records(box, a).every((text, i) => text === before[i]);
    const terminal = ended(runFile(box, id), "refused", "unresolved", "check", "no");
    console.log(`  COUNT installed_pointer_lags exit=${r.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} records_unchanged=${unchanged ? 1 : 0}`);
    return terminal && installs === 0 && downloads === 0 && unchanged;
  });
  inBoxWhy(names.w81, box => {
    const p = provenP(box);
    if (!p) return NO_P;
    const pStarted = runFile(box, p)?.started;
    if (typeof pStarted !== "number") return NO_P;
    const s = runId();
    const stopped = `{"kind":"cotal-linux-package-update-run","schema":1,"run":"${s}","mode":"scheduled","started":${pStarted + 1},"state":"running","stage":"download","outcome":null,"code":null,"changed":"no","installedBefore":"0.207.0","candidate":"0.208.0","installedAfter":null,"resolvedBy":null,"ended":null}`;
    if (shell(box, `printf '%s\\n' '${stopped}' > ${STATE}/runs/${s}.json`).status !== 0) return "the stopped run could not be seeded";
    // The events file is per box, and provenP already installed once in this one: count this run's events only.
    const e0 = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id, { STANDIN_CANDIDATE: "0.208.0" });
    if (r.status === null) return "the worker run did not end";
    const e1 = eventsNow(box);
    const installs = count(e1, "install") - count(e0, "install"), downloads = count(e1, "download") - count(e0, "download");
    console.log(`  COUNT stopped_before_install_not_gated exit=${r.status} downloads=${downloads} installs=${installs}`);
    return r.status === 0 && installs === 1 && ended(runFile(box, id), "installed", null, "install", "yes");
  });
  // W96 and W97: the mv wrapper in place of /usr/bin/mv, its log emptied, so its counts are this cell's runs only.
  const withMvWrapper = (box: Box): boolean =>
    docker(["cp", mvWrapperFile, `${box.id}:/run/mv-wrapper`]).status === 0 &&
    shell(box, "/usr/bin/mv /usr/bin/mv /usr/bin/mv.real && install -m 755 /run/mv-wrapper /usr/bin/mv && : > /run/mv.log").status === 0;
  const mvLog = (box: Box): readonly string[] => (raw(box, "/run/mv.log") ?? "").split("\n").filter(entry => entry !== "");
  const mvCount = (log: readonly string[], kind: string, path?: string): number =>
    log.filter(entry => path ? entry === `${kind} ${path}` : entry.startsWith(`${kind} `)).length;
  /** W96's control: with the wrapper and no kill, a plain install of 0.207.0 ends installed and both pointers name its run. */
  const wrapperControl = (box: Box): boolean | string => {
    if (!withMvWrapper(box)) return "the mv wrapper could not be installed";
    const e0 = eventsNow(box);
    const r = runId();
    const ran = work(box, "install", r);
    if (ran.status === null) return "the worker run did not end";
    const installs = count(eventsNow(box), "install") - count(e0, "install");
    const log = mvLog(box), file = `${STATE}/runs/${r}.json`;
    const calls = mvCount(log, "call"), matches = mvCount(log, "match"), matchR = mvCount(log, "match", file), kills = mvCount(log, "kill");
    const installed = ended(runFile(box, r), "installed", null, "install", "yes");
    const both = POINTERS.every(name => pointerNames(json(box, `${STATE}/${name}`), r));
    console.log(`  COUNT mv_wrapper_no_kill exit=${ran.status} installs=${installs} installed=${installed ? 1 : 0} pointers_name_run=${both ? 1 : 0} calls=${calls} matches=${matches} match_run=${matchR} kills=${kills}`);
    return ran.status === 0 && installs === 1 && installed && both && calls >= 1 && matches === 1 && matchR === 1 && kills === 0;
  };
  inBoxWhy(names.w96, wrapperControl);
  inBoxWhy(names.w97, box => {
    const p = provenP(box);
    if (!p) return NO_P;
    if (!withMvWrapper(box)) return "the mv wrapper could not be installed";
    const e0 = eventsNow(box);
    const r = runId();
    const killed = work(box, "install", r, { STANDIN_CANDIDATE: "0.208.0", WRAPPER_KILL_WORKER: "1" });
    // The wrapper, a child of the worker, keeps the lock's descriptor until it exits; wait for the lock, as unresolvedU does.
    if (shell(box, `for i in $(seq 1 100); do flock -n ${STATE}/lock true && exit 0; sleep 0.1; done; exit 1`).status !== 0) return "the install lock was not freed";
    const rInstalls = count(eventsNow(box), "install") - count(e0, "install");
    const pointer = `${STATE}/last-installed.json`, log = mvLog(box);
    const matches = mvCount(log, "match"), kills = mvCount(log, "kill"), killPointer = mvCount(log, "kill", pointer);
    const lastCall = log.filter(entry => entry.startsWith("call ")).at(-1);
    const record = runFile(box, r);
    const running = record?.state === "running" && record.stage === "install" && record.changed === "maybe";
    const matched = POINTERS.every(name => pointerNames(json(box, `${STATE}/${name}`), r));
    console.log(`  COUNT mv_wrapper_kill exit=${killed.status ?? "none"} installs=${rInstalls} running=${running ? 1 : 0} matched=${matched ? 1 : 0} ended=${matches} kills=${kills}`);
    const reached = killed.status === 137 && rInstalls === 1 && running && matched && matches === 0 && kills === 1 && killPointer === 1 &&
      lastCall === `call ${pointer}`;
    if (!reached) return false;
    const before = records(box, r);
    const e1 = eventsNow(box);
    const id = runId();
    const after = work(box, "install", id, AFTER_U);
    if (after.status === null) return "the worker run did not end";
    const e2 = eventsNow(box);
    const installs = count(e2, "install") - count(e1, "install"), downloads = count(e2, "download") - count(e1, "download");
    const unchanged = records(box, r).every((text, i) => text === before[i]);
    const terminal = ended(runFile(box, id), "refused", "unresolved", "check", "no");
    const logAfter = mvLog(box);
    const stillOnce = mvCount(logAfter, "match") === 0 && mvCount(logAfter, "kill") === 1;
    console.log(`  COUNT mv_wrapper_kill_then_install exit=${after.status} terminal_outcome=${terminal ? 1 : 0} downloads=${downloads} installs=${installs} records_unchanged=${unchanged ? 1 : 0} match_kill_still_once=${stillOnce ? 1 : 0}`);
    if (!(terminal && installs === 0 && downloads === 0 && unchanged && stillOnce)) return false;
    // W96's control, in its own container: the same wrapper without the kill changes nothing.
    const control = prepare();
    if (!control) return "the control's container could not be prepared";
    const controlled = wrapperControl(control);
    return typeof controlled === "string" ? `the control: ${controlled}` : controlled;
  });
  // W98-W101: the install lock. LOCK_0644 makes the lock file as an earlier worker made it, a truncating open under umask 022.
  const LOCK = `${STATE}/lock`;
  const LOCK_0644 = `(umask 022; : > ${LOCK})`;
  /** The 0644 lock with 11 known bytes, so a truncating open shows as an emptied lock whether or not it is still held. */
  const LOCK_SEEDED = `(umask 022; printf 'cotal-seed\\n' > ${LOCK})`;
  const lockBytes = (box: Box): string => shell(box, `stat -c %s ${LOCK}`).stdout.trim();
  const seededKept = (box: Box): boolean => shell(box, `[[ $(cat ${LOCK}) == cotal-seed ]] && [[ $(stat -c %s ${LOCK}) == 11 ]]`).status === 0;
  const lockStat = (box: Box): string => shell(box, `stat -c '%a %U:%G' ${LOCK}`).stdout.trim();
  /** A hard link to the lock, made by root before the run in a root-only folder on the lock's own filesystem. sameFile then asks
   *  the kernel whether the lock's path still names that file, so a reused inode number cannot pass for it. */
  const WITNESS = "/var/lib/cotal-lock-witness";
  const witness = (box: Box, path = LOCK): boolean => shell(box, `install -d -m 700 ${WITNESS} && ln -- ${path} ${WITNESS}/lock`).status === 0;
  const sameFile = (box: Box, path = LOCK): boolean => shell(box, `[[ ${path} -ef ${WITNESS}/lock ]]`).status === 0;
  /** A hard link to the entry at the lock's path itself, never its target: `ln -P` links a symlink or a FIFO as it is. sameEntry
   *  then compares device and inode of the path and of that link, read with stat and no -L, so neither is followed. */
  const entryWitness = (box: Box): boolean => shell(box, `install -d -m 700 ${WITNESS} && ln -P -- ${LOCK} ${WITNESS}/entry`).status === 0;
  const sameEntry = (box: Box): boolean => {
    const ids = shell(box, `stat -c %d:%i -- ${LOCK} ${WITNESS}/entry`);
    const [path, entry] = ids.stdout.trim().split("\n");
    return ids.status === 0 && path !== undefined && path !== "" && path === entry;
  };
  /** nobody's (uid 65534) open and shared lock of the install lock, without waiting: flock exits 66 when it cannot open the file. */
  const nobodyOpen = (box: Box): number | null => docker(["exec", "-u", "65534", box.id, "flock", "-n", "-s", LOCK, "true"]).status;
  inBoxWhy(names.w98, box => {
    const absent = shell(box, `stat ${LOCK}`).status !== 0;
    const e0 = eventsNow(box);
    const id = runId();
    const r = work(box, "install", id);
    if (r.status === null) return "the worker run did not end";
    const installs = count(eventsNow(box), "install") - count(e0, "install");
    const lock = lockStat(box);
    const modes = shell(box, `stat -c %a ${STATE}/runs ${STATE}/runs/${id}.json ${STATE}/last-install.json ${STATE}/last-installed.json`).stdout.trim().split("\n").join(",");
    console.log(`  COUNT lock_new absent_before=${absent ? 1 : 0} exit=${r.status} installs=${installs} lock=${lock.replace(" ", "_")} modes=${modes}`);
    return absent && r.status === 0 && installs === 1 && lock === "600 root:root" && modes === "755,644,644,644";
  });
  inBoxWhy(names.w99, box => {
    if (shell(box, LOCK_0644).status !== 0) return "the 0644 lock could not be made";
    if (!witness(box)) return "the witness link could not be made";
    const before = lockStat(box);
    const id = runId();
    const r = work(box, "check", id);
    if (r.status === null) return "the worker run did not end";
    const after = lockStat(box), same = sameFile(box);
    // Control for the reading itself: a new file moved into the lock's place is not the same file.
    if (shell(box, `: > ${STATE}/lock.replacement && mv -f -- ${STATE}/lock.replacement ${LOCK}`).status !== 0) return "the lock could not be replaced";
    const replaced = sameFile(box);
    console.log(`  COUNT lock_narrowed before=${before.replace(" ", "_")} exit=${r.status} after=${after.replace(" ", "_")} same_file=${same ? 1 : 0} replaced_same_file=${replaced ? 1 : 0}`);
    return before === "644 root:root" && r.status === 0 && ended(runFile(box, id), "newer-available", null, "check", "no") && after === "600 root:root" && same && !replaced;
  });
  const withFlockStandIn = (box: Box): boolean =>
    docker(["cp", flockStandInFile, `${box.id}:/run/flock-stand-in`]).status === 0 &&
    shell(box, "install -m 755 /run/flock-stand-in /usr/sbin/flock && : > /run/flock.log").status === 0;
  const flockLog = (box: Box): string[] => (raw(box, "/run/flock.log") ?? "").trim().split("\n").filter(line => line !== "");
  inBoxWhy(names.w104, box => {
    // Root makes this lock: only root can create a file in the root-owned 0755 state folder.
    if (shell(box, `${LOCK_0644} && chown 65534:65534 ${LOCK}`).status !== 0) return "the nobody-owned lock could not be made";
    if (!witness(box)) return "the witness link could not be made";
    const before = lockStat(box), control = nobodyOpen(box);
    const id = runId();
    const r = work(box, "check", id);
    if (r.status === null) return "the worker run did not end";
    const after = lockStat(box), same = sameFile(box), refused = nobodyOpen(box);
    console.log(`  COUNT lock_owner_reset before=${before.replace(" ", "_")} nobody_before=${control ?? "none"} exit=${r.status} after=${after.replace(" ", "_")} same_file=${same ? 1 : 0} nobody_after=${refused ?? "none"}`);
    return before === "644 nobody:nogroup" && control === 0 && r.status === 0 && ended(runFile(box, id), "newer-available", null, "check", "no") &&
      after === "600 root:root" && same && refused === 66;
  });
  /** The refusal W105, W106 and W117 expect: exit 1, the run ended failed unsupported at check with changed no, and no receipt. */
  const refusedLock = (box: Box, id: string, r: Run): boolean =>
    r.status === 1 && ended(runFile(box, id), "failed", "unsupported", "check", "no") && shell(box, `[ ! -e ${STATE}/receipt.json ]`).status === 0;
  /** The package-tool stand-in's calls so far: it adds one line to /run/standin.log per call, and the box keeps the log for its
   *  life, so a cell counts the lines a run adds. */
  const toolCalls = (box: Box): number => (raw(box, "/run/standin.log") ?? "").split("\n").filter(line => line !== "").length;
  /** One check, with the package-tool calls it made. */
  const countedCheck = (box: Box): { id: string; r: Run; calls: number } => {
    const id = runId(), start = toolCalls(box);
    const r = work(box, "check", id);
    return { id, r, calls: toolCalls(box) - start };
  };
  /** The control: with the entry at the lock's path removed, one more check makes package-tool calls. */
  const controlCalls = (box: Box): number | undefined => {
    if (shell(box, `rm -f -- ${LOCK}`).status !== 0) return undefined;
    const { r, calls } = countedCheck(box);
    return r.status === null ? undefined : calls;
  };
  inBoxWhy(names.w105, box => {
    // nobody's own folder outside the state folder, its 0644 file there with known content, and root's symlink to it at the lock's path.
    const made = shell(box, `install -d -o 65534 -g 65534 -m 755 /srv/nobody && printf 'nobody content\\n' > /srv/nobody/lock && ` +
      `chown 65534:65534 /srv/nobody/lock && chmod 644 /srv/nobody/lock && ln -s /srv/nobody/lock ${LOCK}`);
    if (made.status !== 0) return "the symlinked lock could not be made";
    if (!witness(box, "/srv/nobody/lock")) return "the witness link could not be made";
    if (!entryWitness(box)) return "the entry witness link could not be made";
    const digest = () => shell(box, "sha256sum /srv/nobody/lock").stdout.split(" ")[0] ?? "";
    const before = digest();
    const { id, r, calls } = countedCheck(box);
    if (r.status === null) return "the worker run did not end";
    const target = shell(box, "stat -c '%a %U:%G' /srv/nobody/lock").stdout.trim(), same = sameFile(box, "/srv/nobody/lock");
    const kept = before !== "" && digest() === before;
    const link = shell(box, `readlink ${LOCK}`).stdout.trim(), entry = sameEntry(box);
    const refused = refusedLock(box, id, r);
    // Control for the reading itself: a new symlink to the same target in the entry's place is not the same entry.
    if (shell(box, `ln -sfn /srv/nobody/lock ${LOCK}`).status !== 0) return "the symlink could not be replaced";
    const replaced = sameEntry(box);
    const control = controlCalls(box);
    if (control === undefined) return "the control check could not be run";
    console.log(`  COUNT lock_symlink_refused exit=${r.status} refused=${refused ? 1 : 0} calls=${calls} target=${target.replace(" ", "_")} target_same_file=${same ? 1 : 0} target_content_kept=${kept ? 1 : 0} link_kept=${link === "/srv/nobody/lock" ? 1 : 0} same_entry=${entry ? 1 : 0} replaced_same_entry=${replaced ? 1 : 0} control_calls_above_0=${control > 0 ? 1 : 0}`);
    return refused && calls === 0 && target === "644 nobody:nogroup" && same && kept && link === "/srv/nobody/lock" && entry && !replaced && control > 0;
  });
  inBoxWhy(names.w106, box => {
    if (shell(box, `mkfifo -m 644 ${LOCK}`).status !== 0) return "the FIFO could not be made";
    if (!entryWitness(box)) return "the entry witness link could not be made";
    const { id, r, calls } = countedCheck(box);
    if (r.status === null) return "the worker run did not end";
    const fifo = shell(box, `[ -p ${LOCK} ]`).status === 0, entry = sameEntry(box);
    const refused = refusedLock(box, id, r);
    // Control for the reading itself: a new FIFO in the entry's place is not the same entry.
    if (shell(box, `rm -f -- ${LOCK} && mkfifo -m 644 ${LOCK}`).status !== 0) return "the FIFO could not be replaced";
    const replaced = sameEntry(box);
    const control = controlCalls(box);
    if (control === undefined) return "the control check could not be run";
    console.log(`  COUNT lock_fifo_refused exit=${r.status} refused=${refused ? 1 : 0} calls=${calls} still_fifo=${fifo ? 1 : 0} same_entry=${entry ? 1 : 0} replaced_same_entry=${replaced ? 1 : 0} control_calls_above_0=${control > 0 ? 1 : 0}`);
    return refused && calls === 0 && fifo && entry && !replaced && control > 0;
  });
  inBoxWhy(names.w117, box => {
    if (shell(box, `install -d -o 65534 -g 65534 -m 755 /srv/nobody && ln -s /srv/nobody/absent ${LOCK}`).status !== 0) return "the dangling symlink could not be made";
    if (!entryWitness(box)) return "the entry witness link could not be made";
    const { id, r, calls } = countedCheck(box);
    if (r.status === null) return "the worker run did not end";
    const absent = shell(box, "[ ! -e /srv/nobody/absent ] && [ ! -L /srv/nobody/absent ]").status === 0;
    const link = shell(box, `readlink ${LOCK}`).stdout.trim(), entry = sameEntry(box);
    const refused = refusedLock(box, id, r);
    // Control for the reading itself: a new symlink to the same target in the entry's place is not the same entry.
    if (shell(box, `ln -sfn /srv/nobody/absent ${LOCK}`).status !== 0) return "the symlink could not be replaced";
    const replaced = sameEntry(box);
    const control = controlCalls(box);
    if (control === undefined) return "the control check could not be run";
    console.log(`  COUNT lock_dangling_refused exit=${r.status} refused=${refused ? 1 : 0} calls=${calls} target_absent=${absent ? 1 : 0} link_kept=${link === "/srv/nobody/absent" ? 1 : 0} same_entry=${entry ? 1 : 0} replaced_same_entry=${replaced ? 1 : 0} control_calls_above_0=${control > 0 ? 1 : 0}`);
    return refused && calls === 0 && absent && link === "/srv/nobody/absent" && entry && !replaced && control > 0;
  });
  // W118 and W119: a chown of the lock that fails, read by the chown stand-in.
  const withChownStandIn = (box: Box, fail: "before" | "after"): boolean =>
    docker(["cp", chownStandInFile, `${box.id}:/run/chown-stand-in`]).status === 0 &&
    shell(box, `install -m 755 /run/chown-stand-in /usr/sbin/chown && : > /run/chown.log && printf '%s\\n' ${fail} > /run/chown.fail`).status === 0;
  const chownLog = (box: Box): string => (raw(box, "/run/chown.log") ?? "").trim().split("\n").filter(line => line !== "").join(",");
  /** The control for both: every chown passes, and a second check makes the lock root's own and ends newer-available. */
  const chownControl = (box: Box): { exit: number | null; log: string; lock: string; ended: boolean } => {
    shell(box, "rm -f /run/chown.fail && : > /run/chown.log");
    const id = runId();
    const r = work(box, "check", id);
    return { exit: r.status, log: chownLog(box), lock: lockStat(box), ended: ended(runFile(box, id), "newer-available", null, "check", "no") };
  };
  inBoxWhy(names.w118, box => {
    if (shell(box, LOCK_SEEDED).status !== 0) return "the seeded 0644 lock could not be made";
    if (!witness(box)) return "the witness link could not be made";
    if (!withChownStandIn(box, "before")) return "the chown stand-in could not be installed";
    const { id, r, calls } = countedCheck(box);
    if (r.status === null) return "the worker run did not end";
    const refused = refusedLock(box, id, r), log = chownLog(box), lock = lockStat(box), same = sameFile(box), kept = seededKept(box);
    const c = chownControl(box);
    if (c.exit === null) return "the control check did not end";
    const controlBytes = lockBytes(box);
    console.log(`  COUNT lock_chown_before_refused exit=${r.status} refused=${refused ? 1 : 0} chown_calls=${log} lock=${lock.replace(" ", "_")} same_file=${same ? 1 : 0} content_kept=${kept ? 1 : 0} calls=${calls} control_exit=${c.exit} control_chown_calls=${c.log} control_lock=${c.lock.replace(" ", "_")} control_bytes=${controlBytes}`);
    return refused && log === "no:1" && lock === "644 root:root" && same && kept && calls === 0 &&
      c.exit === 0 && c.ended && c.log === "no:0,yes:0" && c.lock === "600 root:root" && controlBytes === "0";
  });
  inBoxWhy(names.w119, box => {
    if (shell(box, LOCK_SEEDED).status !== 0) return "the seeded 0644 lock could not be made";
    if (!withChownStandIn(box, "after")) return "the chown stand-in could not be installed";
    const { id, r, calls } = countedCheck(box);
    if (r.status === null) return "the worker run did not end";
    const refused = refusedLock(box, id, r), log = chownLog(box), bytes = lockBytes(box);
    console.log(`  COUNT lock_chown_after_refused exit=${r.status} refused=${refused ? 1 : 0} chown_calls=${log} lock_bytes=${bytes} calls=${calls}`);
    return refused && log === "no:0,yes:1" && bytes === "0" && calls === 0;
  });
  // W120-W129: the worker records its own end before the install stage.
  const withFlockWait = (box: Box): boolean =>
    docker(["cp", flockWaitStandInFile, `${box.id}:/run/flock-wait-stand-in`]).status === 0 &&
    shell(box, "install -m 755 /run/flock-wait-stand-in /usr/sbin/flock").status === 0;
  /** A root holder of the install lock, released by removing /run/release-lock. */
  const holdLock = (box: Box): boolean =>
    shell(box, `: > /run/release-lock && (umask 077; : > ${STATE}/lock)`).status === 0 &&
    docker(["exec", "-d", box.id, "flock", "-x", `${STATE}/lock`, "bash", "-c", "while [ -e /run/release-lock ]; do sleep 0.1; done"]).status === 0 &&
    shell(box, `for i in $(seq 1 50); do flock -n ${STATE}/lock true || exit 0; sleep 0.1; done; exit 1`).status === 0;
  /** The worker started in the background in its own process group; its exit status lands in /run/bg.done. */
  const startWorker = (box: Box, mode: string, id: string, env: Readonly<Record<string, string>> = {}): boolean => {
    const flags = [...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]), "-e", `INVOCATION_ID=${id}`];
    const script = `rm -f /run/bg.done; setsid bash -c 'echo $$ > /run/bg.pgid; exec bash /usr/lib/Cotal/package-update ${mode}'; ` +
      "printf '%s\\n' $? > /run/bg.new; mv /run/bg.new /run/bg.done";
    return docker(["exec", "-d", ...flags, box.id, "bash", "-c", script]).status === 0;
  };
  const waitFor = (box: Box, test: string, tenths = 300): boolean =>
    shell(box, `for i in $(seq 1 ${tenths}); do ${test} && exit 0; sleep 0.1; done; exit 1`).status === 0;
  const bgExit = (box: Box): number | undefined => {
    if (!waitFor(box, "[ -e /run/bg.done ]", 600)) return undefined;
    const value = Number((raw(box, "/run/bg.done") ?? "").trim());
    return Number.isInteger(value) ? value : undefined;
  };
  /** The signal in the order systemd's stop sends it: unit_kill_context in systemd v256 src/core/unit.c signals the unit's main
   *  process first, then its control process, then the rest of its control group. The worker leads its own session, so its pid
   *  is the session id, and it stands in for the main process; this oneshot unit has no control process; every other process in
   *  the session stands in for the rest of the control group. A process group is not enough for the rest: timeout(1) moves
   *  itself and its command into a group of their own. A missing session id, or a worker already gone, fails the call, so the
   *  cell reads NOT REACHED rather than going on as if the signal had been sent. */
  const signalGroup = (box: Box, signal: string): boolean => shell(box, `sid=$(cat /run/bg.pgid) && kill -${signal} "$sid" && { ` +
    `for p in /proc/[0-9]*; do pid=\${p#/proc/}; [ "$pid" = "$sid" ] && continue; st=$(cat "$p/stat" 2>/dev/null) || continue; ` +
    `set -- \${st##*) }; [ "$4" = "$sid" ] && kill -${signal} "$pid" 2>/dev/null; done; true; }`).status === 0;
  const waitingAt = (id: string): string => `grep -qF '"state":"waiting"' ${STATE}/runs/${id}.json 2>/dev/null`;
  const ownEnd = (label: string, exit: number | undefined, file: Record<string, unknown> | undefined, extra = ""): void =>
    console.log(`  COUNT ${label} exit=${exit ?? "none"} outcome=${file?.outcome ?? "none"} code=${file?.code ?? "none"} stage=${file?.stage ?? "none"} changed=${file?.changed ?? "none"}${extra}`);
  inBoxWhy(names.w120, box => {
    if (!withFlockWait(box) || !holdLock(box)) return "the lock could not be held";
    const id = runId(), calls = toolCalls(box);
    const r = work(box, "check", id, { STANDIN_FLOCK_WAIT: "2" });
    if (r.status === null) return "the worker run did not end";
    const file = runFile(box, id), tools = toolCalls(box) - calls;
    shell(box, "rm -f /run/release-lock");
    if (!waitFor(box, `flock -n ${STATE}/lock true`, 50)) return "the holder did not let go";
    // The control: a holder that lets go after one second, inside a two-second wait.
    if (!holdLock(box)) return "the lock could not be held for the control";
    docker(["exec", "-d", box.id, "bash", "-c", "sleep 1; rm -f /run/release-lock"]);
    const control = runId();
    const c = work(box, "check", control, { STANDIN_FLOCK_WAIT: "5" });
    ownEnd("own_end_lock_wait", r.status, file, ` tool_calls=${tools} control_exit=${c.status ?? "none"}`);
    return r.status === 1 && ended(file, "failed", "lock-wait", "lock", "no") && tools === 0 && c.status === 0 && ended(runFile(box, control), "newer-available", null, "check", "no");
  });
  inBoxWhy(names.w121, box => {
    if (!withFlockWait(box)) return "the flock stand-in could not be installed";
    const id = runId();
    const r = work(box, "check", id, { STANDIN_FLOCK_EXIT: "2" });
    if (r.status === null) return "the worker run did not end";
    const file = runFile(box, id);
    ownEnd("own_end_flock_failed", r.status, file);
    return r.status === 2 && ended(file, "failed", "stopped", "lock", "no");
  });
  inBoxWhy(names.w122, box => {
    const control = runId();
    const c = work(box, "check", control);
    if (c.status === null) return "the control did not end";
    if (shell(box, "rm -f /usr/lib/Cotal/package-format").status !== 0) return "the format file could not be removed";
    const id = runId(), calls = toolCalls(box);
    const r = work(box, "check", id);
    if (r.status === null) return "the worker run did not end";
    const file = runFile(box, id), tools = toolCalls(box) - calls;
    ownEnd("own_end_failed_at_check", r.status, file, ` tool_calls=${tools} control_exit=${c.status}`);
    return r.status !== 0 && ended(file, "failed", "stopped", "check", "no") && tools === 0 && c.status === 0 && ended(runFile(box, control), "newer-available", null, "check", "no");
  });
  inBoxWhy(names.w123, box => {
    const control = runId();
    const c = work(box, "install", control);
    if (c.status === null) return "the control did not end";
    const controlInstalled = ended(runFile(box, control), "installed", null, "install", "yes");
    // A second container for the failing run: the control's install has already moved the stand-in's installed version.
    const failing = prepare("rpm");
    if (!failing) return "the second container could not be prepared";
    if (docker(["cp", mkdirStandInFile, `${failing.id}:/run/mkdir-stand-in`]).status !== 0 ||
      shell(failing, "install -m 755 /run/mkdir-stand-in /usr/sbin/mkdir").status !== 0) return "the mkdir stand-in could not be installed";
    const id = runId();
    const r = work(failing, "install", id);
    if (r.status === null) return "the worker run did not end";
    const file = runFile(failing, id), installs = count(r.events, "install");
    const noPointer = json(failing, `${STATE}/last-install.json`) === undefined;
    ownEnd("own_end_failed_at_verify", r.status, file, ` installs=${installs} last_install_absent=${noPointer ? 1 : 0} control_installed=${controlInstalled ? 1 : 0}`);
    return r.status !== 0 && ended(file, "failed", "stopped", "verify", "no") && installs === 0 && noPointer && c.status === 0 && controlInstalled;
  }, "rpm");
  inBoxWhy(names.w124, box => {
    if (!holdLock(box)) return "the lock could not be held";
    const id = runId();
    if (!startWorker(box, "check", id) || !waitFor(box, waitingAt(id))) return "the run did not reach the lock";
    if (!signalGroup(box, "TERM")) return "the signal could not be sent";
    const exit = bgExit(box), file = runFile(box, id);
    // The control: SIGKILL, which no trap sees, leaves the record waiting.
    const killed = runId();
    if (!startWorker(box, "check", killed) || !waitFor(box, waitingAt(killed))) return "the control did not reach the lock";
    if (!signalGroup(box, "KILL")) return "the control's signal could not be sent";
    bgExit(box);
    const left = runFile(box, killed);
    shell(box, "rm -f /run/release-lock");
    ownEnd("own_end_term_at_lock", exit, file, ` kill_state=${left?.state ?? "none"} kill_stage=${left?.stage ?? "none"}`);
    return exit === 143 && ended(file, "failed", "stopped", "lock", "no") && left?.state === "waiting" && left.stage === "lock" && left.changed === "no" && left.ended === null;
  });
  inBoxWhy(names.w125, box => {
    const p = provenP(box);
    if (!p) return NO_P;
    const before = records(box);
    if (shell(box, ": > /run/hold-download").status !== 0) return "the download could not be held";
    const id = runId(), e0 = eventsNow(box);
    if (!startWorker(box, "install", id, { STANDIN_CANDIDATE: "0.208.0" }) || !waitFor(box, "[ -e /run/standin-downloading ]", 600)) return "the run did not reach the download";
    if (!signalGroup(box, "TERM")) return "the signal could not be sent";
    const exit = bgExit(box), file = runFile(box, id);
    shell(box, "rm -f /run/hold-download");
    const installs = count(eventsNow(box), "install") - count(e0, "install");
    const pending = shell(box, `[ -e ${STATE}/last-install.new ]`).status === 0;
    const kept = records(box).every((text, i) => text === before[i]);
    const control = runId();
    const c = work(box, "install", control, { STANDIN_CANDIDATE: "0.208.0" });
    const controlInstalled = c.status === 0 && ended(runFile(box, control), "installed", null, "install", "yes");
    ownEnd("own_end_term_at_download", exit, file, ` installs=${installs} pending_pointer=${pending ? 1 : 0} pointers_kept=${kept ? 1 : 0} control_installed=${controlInstalled ? 1 : 0}`);
    return exit === 143 && ended(file, "failed", "stopped", "download", "no") && installs === 0 && !pending && kept && controlInstalled;
  });
  inBoxWhy(names.w126, box => {
    const read: string[] = [];
    for (const [signal, want] of [["INT", 130], ["HUP", 129]] as const) {
      if (!holdLock(box)) return "the lock could not be held";
      const id = runId();
      if (!startWorker(box, "check", id) || !waitFor(box, waitingAt(id))) return "the run did not reach the lock";
      if (!signalGroup(box, signal)) return "the signal could not be sent";
      const exit = bgExit(box), file = runFile(box, id);
      shell(box, "rm -f /run/release-lock");
      waitFor(box, `flock -n ${STATE}/lock true`, 50);
      read.push(`${signal}:${exit ?? "none"}:${file?.code ?? "none"}:${file?.stage ?? "none"}`);
      if (!(exit === want && ended(file, "failed", "stopped", "lock", "no"))) { console.log(`  COUNT own_end_int_hup ${read.join(",")}`); return false; }
    }
    console.log(`  COUNT own_end_int_hup ${read.join(",")}`);
    return true;
  });
  inBoxWhy(names.w127, box => {
    const id = runId();
    if (!startWorker(box, "install", id, { STANDIN_INSTALL_WAIT: "25" }) || !waitFor(box, "[ -e /run/standin-installing ]", 600)) return "the run did not reach the install";
    if (!signalGroup(box, "TERM")) return "the signal could not be sent";
    const exit = bgExit(box), file = runFile(box, id);
    const stays = file?.state === "running" && file.stage === "install" && file.changed === "maybe" && file.ended === null;
    const control = prepare();
    if (!control) return "the control's container could not be prepared";
    const cid = runId();
    const c = work(control, "install", cid, { STANDIN_INSTALL_EXIT: "1" });
    const controlFailed = ended(runFile(control, cid), "failed", "install", "install", "maybe");
    ownEnd("own_end_term_at_install", exit, file, ` state=${file?.state ?? "none"} control_exit=${c.status ?? "none"} control_failed_install=${controlFailed ? 1 : 0}`);
    return exit === 143 && stays && controlFailed;
  });
  inBoxWhy(names.w128, box => {
    if (!withMvWrapper(box)) return "the mv wrapper could not be installed";
    const id = runId();
    const r = work(box, "check", id, { STANDIN_UPDATE_EXIT: "100" });
    if (r.status === null) return "the worker run did not end";
    const file = `${STATE}/runs/${id}.json`;
    const writes = mvCount(mvLog(box), "ended", file);
    const control = runId();
    const c = work(box, "check", control);
    const controlWrites = mvCount(mvLog(box), "ended", `${STATE}/runs/${control}.json`);
    const read = runFile(box, id);
    ownEnd("own_end_never_overwritten", r.status, read, ` ended_writes=${writes} control_ended_writes=${controlWrites}`);
    return r.status === 1 && ended(read, "failed", "network", "check", "no") && writes === 1 && c.status === 0 && controlWrites === 1 &&
      ended(runFile(box, control), "newer-available", null, "check", "no");
  });
  inBoxWhy(names.w130, box => {
    if (shell(box, ": > /run/hold-update").status !== 0) return "the check could not be held";
    const id = runId(), e0 = eventsNow(box);
    if (!startWorker(box, "check", id) || !waitFor(box, "[ -e /run/standin-updating ]", 600)) return "the run did not reach stage check";
    if (!signalGroup(box, "TERM")) return "the signal could not be sent";
    const exit = bgExit(box), file = runFile(box, id);
    shell(box, "rm -f /run/hold-update");
    const downloads = count(eventsNow(box), "download") - count(e0, "download");
    const control = runId();
    const c = work(box, "check", control);
    const controlNewer = c.status === 0 && ended(runFile(box, control), "newer-available", null, "check", "no");
    ownEnd("own_end_term_at_check", exit, file, ` downloads=${downloads} control_newer=${controlNewer ? 1 : 0}`);
    return exit === 143 && ended(file, "failed", "stopped", "check", "no") && downloads === 0 && controlNewer;
  });
  inBoxWhy(names.w129, box => {
    if (!holdLock(box)) return "the lock could not be held";
    const id = runId();
    if (!startWorker(box, "enable", id)) return "the run could not be started";
    if (!waitFor(box, "[ -e /run/bg.pgid ]")) return "the run did not start";
    shell(box, "sleep 1");
    if (!signalGroup(box, "TERM")) return "the signal could not be sent";
    const exit = bgExit(box);
    shell(box, "rm -f /run/release-lock");
    const written = shell(box, `[ -e ${STATE}/runs/${id}.json ]`).status === 0;
    console.log(`  COUNT own_end_enable_stopped exit=${exit ?? "none"} run_file=${written ? 1 : 0}`);
    return exit === 143 && !written;
  });
  inBoxWhy(names.w100, box => {
    if (shell(box, LOCK_0644).status !== 0) return "the 0644 lock could not be made";
    if (!witness(box)) return "the witness link could not be made";
    const control = nobodyOpen(box);
    const first = work(box, "check", runId());
    if (first.status === null) return "the first check did not end";
    const afterFirst = lockStat(box), same = sameFile(box);
    const refused = nobodyOpen(box);
    if (!withFlockStandIn(box)) return "the flock stand-in could not be installed";
    const id = runId();
    const r = work(box, "check", id);
    if (r.status === null) return "the worker run did not end";
    const log = flockLog(box).join(",");
    console.log(`  COUNT lock_refused nobody_at_644=${control ?? "none"} after_first=${afterFirst.replace(" ", "_")} same_file=${same ? 1 : 0} nobody_after=${refused ?? "none"} exit=${r.status} wait=${log}`);
    return control === 0 && first.status === 0 && afterFirst === "600 root:root" && same && refused === 66 && r.status === 0 &&
      ended(runFile(box, id), "newer-available", null, "check", "no") && log === "free";
  });
  inBoxWhy(names.w101, box => {
    if (shell(box, LOCK_0644).status !== 0) return "the 0644 lock could not be made";
    if (!withFlockStandIn(box)) return "the flock stand-in could not be installed";
    // The holder appends its last step to the stand-in's log, so the log is the one order of events.
    if (shell(box, "chmod 666 /run/flock.log").status !== 0) return "the stand-in's log could not be opened to the holder";
    const id = runId();
    // The holder's last steps before it exits: once the check's wait shows in the stand-in's log, copy the check's run file, then
    // append holder-exit to that log. Its lock goes with its exit.
    const last = `for i in $(seq 1 300); do grep -qx held /run/flock.log && break; sleep 0.1; done; ` +
      `cp ${STATE}/runs/${id}.json /tmp/w101.copy; printf 'holder-exit\\n' >> /run/flock.log`;
    if (docker(["exec", "-d", "-u", "65534", box.id, "flock", "-s", LOCK, "bash", "-c", last]).status !== 0) return "the non-root holder could not be started";
    if (shell(box, `for i in $(seq 1 50); do flock -n ${LOCK} true || exit 0; sleep 0.1; done; exit 1`).status !== 0) return "the non-root holder did not take the lock";
    const script = "bash /usr/lib/Cotal/package-update check; printf '%s\\n' $? > /run/w101.new; mv /run/w101.new /run/w101.done";
    if (docker(["exec", "-d", "-e", `INVOCATION_ID=${id}`, box.id, "bash", "-c", script]).status !== 0) return "the check could not be started";
    if (shell(box, "for i in $(seq 1 600); do [ -e /run/w101.done ] && exit 0; sleep 0.1; done; exit 1").status !== 0) return "the check did not end within a minute";
    const exit = Number((raw(box, "/run/w101.done") ?? "").trim());
    const refused = nobodyOpen(box);
    let copy: Record<string, unknown> | undefined;
    try { copy = JSON.parse(raw(box, "/tmp/w101.copy") ?? "") as Record<string, unknown>; } catch { copy = undefined; }
    const log = flockLog(box);
    const file = runFile(box, id);
    const waited = copy?.state === "waiting" && copy.stage === "lock";
    const order = log.join(",") === "held,holder-exit,acquired";
    console.log(`  COUNT lock_stale_descriptor copy_waiting=${waited ? 1 : 0} log=${log.join(",")} nobody_new_open=${refused ?? "none"} exit=${exit}`);
    return waited && order && refused === 66 && exit === 0 && ended(file, "newer-available", null, "check", "no");
  });
  // W102 and W103: the order of the narrowing and the open, read by the chmod stand-in.
  const withChmodStandIn = (box: Box): boolean =>
    docker(["cp", chmodStandInFile, `${box.id}:/run/chmod-stand-in`]).status === 0 &&
    shell(box, "install -m 755 /run/chmod-stand-in /usr/sbin/chmod && : > /run/chmod.log").status === 0;
  const chmodLog = (box: Box): string => (raw(box, "/run/chmod.log") ?? "").trim().split("\n").join(",");
  inBoxWhy(names.w102, box => {
    if (shell(box, LOCK_SEEDED).status !== 0) return "the seeded 0644 lock could not be made";
    if (!witness(box)) return "the witness link could not be made";
    if (!withChmodStandIn(box)) return "the chmod stand-in could not be installed";
    const id = runId();
    const r = work(box, "check", id);
    if (r.status === null) return "the worker run did not end";
    const log = chmodLog(box), lock = lockStat(box), same = sameFile(box);
    console.log(`  COUNT lock_narrowed_first exit=${r.status} chmod_calls=${log} lock=${lock.replace(" ", "_")} same_file=${same ? 1 : 0}`);
    return r.status === 0 && ended(runFile(box, id), "newer-available", null, "check", "no") && log === "no:644>600:11,yes:600>600:0" && lock === "600 root:root" && same;
  });
  inBoxWhy(names.w103, box => {
    const absent = shell(box, `stat ${LOCK}`).status !== 0;
    if (!withChmodStandIn(box)) return "the chmod stand-in could not be installed";
    const id = runId();
    const r = work(box, "check", id);
    if (r.status === null) return "the worker run did not end";
    const log = chmodLog(box), lock = lockStat(box);
    console.log(`  COUNT lock_created absent_before=${absent ? 1 : 0} exit=${r.status} chmod_calls=${log} lock=${lock.replace(" ", "_")}`);
    return absent && r.status === 0 && ended(runFile(box, id), "newer-available", null, "check", "no") && log === "yes:600>600:0" && lock === "600 root:root";
  });
  for (const [name, late, label] of [[names.w74, "drift", "drift_before_install"], [names.w75, "drift-fails", "drift_read_fails"]] as const) {
    inBoxWhy(name, box => {
      const id = runId();
      const r = work(box, "install", id, { STANDIN_LATE: late });
      if (r.status === null) return "the worker run did not end";
      const file = runFile(box, id);
      const terminal = ended(file, "failed", "metadata", "verify", "no");
      const pointers = POINTERS.every(pointer => raw(box, `${STATE}/${pointer}`) === undefined);
      console.log(`  COUNT ${label} exit=${r.status} state=${file?.state ?? "none"} terminal_outcome=${terminal ? 1 : 0} downloads=${count(r.events, "download")} installs=${count(r.events, "install")} pointers_absent=${pointers ? 1 : 0}`);
      return terminal && count(r.events, "install") === 0 && pointers;
    });
  }

  {
    const box = prepare("deb");
    const p = box ? provenP(box) : undefined;
    const pStarted = box && p ? runFile(box, p)?.started : undefined;
    if (!box) { notReached(names.w48, "the container could not be prepared"); notReached(names.w49, "the container could not be prepared"); }
    else if (!p || typeof pStarted !== "number") { notReached(names.w48, NO_P); notReached(names.w49, NO_P); }
    else {
      const seed = shell(box, `for i in $(seq 1 40); do id=$(printf 'f%031x' "$i"); s=$((${pStarted} + i)); printf '{"kind":"cotal-linux-package-update-run","schema":1,"run":"%s","mode":"check","started":%d,"state":"ended","stage":"check","outcome":"none","code":null,"changed":"no","installedBefore":"0.207.0","candidate":"0.207.0","installedAfter":"0.207.0","resolvedBy":null,"ended":%d}\\n' "$id" "$s" "$s" > ${STATE}/runs/$id.json; done`);
      const pFile = raw(box, `${STATE}/runs/${p}.json`);
      const id = runId();
      const r = seed.status === 0 ? work(box, "check", id) : undefined;
      if (!r || r.status === null) { notReached(names.w48, "the history could not be seeded or the check did not end"); notReached(names.w49, "the check did not end"); }
      else {
        const seedsLeft = Number(shell(box, `n=0; for i in $(seq 1 40); do [ -e ${STATE}/runs/$(printf 'f%031x' "$i").json ] && n=$((n + 1)); done; echo $n`).stdout.trim() || "0");
        const pSurvived = pFile !== undefined && raw(box, `${STATE}/runs/${p}.json`) === pFile;
        const currentSurvived = runFile(box, id) !== undefined;
        console.log(`  COUNT retention_pointers seeded=40 seeds_left=${seedsLeft} pointer_named_survived=${pSurvived ? 1 : 0} current_survived=${currentSurvived ? 1 : 0}`);
        cell(names.w48, seedsLeft < 40);
        if (seedsLeft >= 40) notReached(names.w49, "no eligible run was pruned, so survival proves nothing about what is always kept");
        else cell(names.w49, pSurvived && currentSurvived);
      }
    }
  }
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
} finally {
  for (const box of boxes) docker(["rm", "-f", box.id]);
  rmSync(scratch, { recursive: true, force: true });
}

if (passed + failed + unreached !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`linux-package-worker.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
