/**
 * The shipped install and client against a live daemon, with a recording systemd runner.
 *
 * Predictions, as literals:
 *  - a recorded default home at 0755 stays at 0755 in the preview and ends at 0700 after install; its 0700 control stays at 0700:
 *    `ROW recorded default home | 0755: dry run would-install (already installed), mode 0755; real install installed (already installed), mode 0700 | 0700 control: dry run would-install (already installed), mode 0700; real install installed (already installed), mode 0700`;
 *  - at 0755 an unreadable service record refuses in both forms before any mode change. The intact record is its control:
 *    `ROW recorded default home at 0755 | invalid record: dry run CONFLICT: Cotal couldn't read its background service record., mode 0755; real install CONFLICT: Cotal couldn't read its background service record., mode 0755 | intact control: dry run would-install (already installed), mode 0755; real install installed (already installed), mode 0700`.
 *    The recorded-home cells add two checks: the default-home install section has twelve ROW lines, outside the nine lock-entry rows.
 *  - control, the daemon home removed while the service runs: `install --dry-run` answers recovered true, and the real
 *    install answers recovered true and writes the service receipt again;
 *  - the same home holding state but missing its retained service Node copy and its receipt: `install --dry-run` and the
 *    real install each refuse with CONFLICT, "the surviving daemon source does not match this installation's protected
 *    unit; nothing was changed", and the receipt stays absent;
 *  - the home emptied while the service runs, so the folder stays and holds nothing: `install --dry-run` answers recovered
 *    true, and the real install answers recovered true and writes the receipt. Its control, in the same cell: the same empty
 *    home plus one unrelated file, `kept.txt`; the dry run and the real install each refuse with CONFLICT and that same
 *    message, and the receipt stays absent;
 *  - the default daemon home, `<root>/home/.cotal/daemon` (COTAL_HOME is set to `<root>/home/.cotal`; endpoint.ts:197-199),
 *    with calls that pass no --daemon-home, and the fixture told of the default unit, daemonUnitName(undefined), only for this
 *    cell. Set up in this order: a default install, which leaves that unit and its retained Node; then the default home removed;
 *    then recreated empty at mode 0755, owned by this user. `install --dry-run` answers recovered true, and the real install
 *    answers recovered true and writes the receipt. The dry run leaves the home 0755; the real install leaves it 0700, the mode its
 *    own hardening sets once its decision says it goes ahead (install.ts:422, hardenHome, which fchmods 0700 on the descriptor it
 *    opened for the folder it read). Printed: `ROW an empty default home at 0755 | dry run: recovered | real install: recovered |
 *    receipt: written | mode after the dry run: 755 | mode after the real install: 700`. Its control, in the same cell: the default
 *    home removed and recreated at 0755 holding `kept.txt`. The dry run refuses with CONFLICT and that message: the home is not
 *    lost, so renderRecoveredLinuxUnit's catch (install-service-node.ts) does not tolerate the DIR_WRONG_MODE its check raises, and
 *    recoveredLinuxUnit's catch turns that into CONFLICT (install.ts:557), which the command reports as that CommandFailure
 *    (command.ts:1370). The real install refuses the same way, with CONFLICT and that message, from its decision before the lock
 *    and so before any hardening: the home stays 0755, and the receipt stays absent. Printed: `ROW a default home at 0755 holding
 *    kept.txt | dry run: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was
 *    changed | real install: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was
 *    changed | receipt: absent | mode after the dry run: 755 | mode after the real install: 755`. The
 *    native calls the stand-in logs from just after the cell's fresh default install to the end of the kept.txt control's
 *    real install match none of start, stop, restart, enable, disable or daemon-reload, as the earlier recoveries' calls do.
 *    Their control, in the same cell: the fresh install's own calls, from the cell's start to just after it, include at least
 *    one of those operations, so the absence is read from a log that records them. Printed: `CALLS default install:
 *    start-class present | default recovery: none`. The CALLS slice covers every recovery call in the cell, the rows below
 *    included;
 *  - in the same cell, a home its owner cannot list as found. Both paths reach one shared refusal from the same read, snapshotHome,
 *    on Linux, ahead of anything else in either path that reads the home: in the command's install branch (command.ts:531), before
 *    repairMissingInstalledProgram and before the dry run's plan, which decides from that same read, and again in applyInstall's
 *    decision read after the resume, for every caller. The refusal is CONFLICT, names the path and the mode found, and carries its
 *    fix in the CommandFailure remedy field, as the other refusals in install.ts do (install.ts:356), which the JSON envelope
 *    reports as error.remedy; it never changes the mode itself. For a home <path> found at mode <mode>, four octal digits, its
 *    message is `<path> has mode <mode> and this account can't list it; nothing was changed`, and its remedy is the word run, a
 *    space, chmod 700 and <path> as one shell word (shellPath, local-record-source.ts:43) in single backticks (a codeSpan, as at
 *    :356), then `, then rerun`; <path> here needs no quoting. Below, M(<mode>) stands for that message and F for that remedy, both
 *    with <path> = <root>/home/.cotal/daemon; the printed lines carry them in full. So the first line below, in full, is: ROW an
 *    empty default home at 0100 | dry run: CONFLICT:
 *    <root>/home/.cotal/daemon has mode 0100 and this account can't list it; nothing was changed | remedy: run
 *    `chmod 700 <root>/home/.cotal/daemon`, then rerun | real install: CONFLICT: <root>/home/.cotal/daemon has mode 0100 and
 *    this account can't list it; nothing was changed | remedy: run `chmod 700 <root>/home/.cotal/daemon`, then rerun |
 *    receipt: absent | mode after the dry run: 100 | mode after the real install: 100. Every row prints `| remedy: ` and
 *    the remedy after each refusal. The 0755 row above, and the 0500 row below, are their controls. For each, the receipt
 *    stays absent and the mode is left as found:
 *      the default home removed and recreated empty at mode 0100 (search without read), then at 0300 (write and search
 *        without read). Printed: `ROW an empty default home at 0100 | dry run: CONFLICT: M(0100) | remedy: F | real install:
 *        CONFLICT: M(0100) | remedy: F | receipt: absent | mode after the dry run: 100 | mode after the real install: 100`,
 *        and the same with 0300 and the mode 300 after both;
 *      the default home at mode 000, which has no search bit either. Observed at 5791a3db on unchanged code: the dry run was
 *        refused in readReceipt (install.ts:352, whose open fails and install-receipt.ts:33 turns into the unreadable-record
 *        CONFLICT), and the real install in resumeSourceEdit (install-source-edit.ts:36, its read at :18) through
 *        resumeInterruptedServiceChange (install.ts:843 in repairMissingInstalledProgram, reached from command.ts:536). Printed
 *        then: `ROW an empty default home at 000 | dry run: CONFLICT: Cotal couldn't read its background service record. |
 *        real install: PERMISSION_DENIED: <root>/home/.cotal/daemon cannot be read by this account (EACCES), so
 *        <root>/home/.cotal/daemon/service-source-edit.json was not read | receipt: absent | mode after the dry run: 0 | mode
 *        after the real install: 0`. Predicted now, with the read step ahead of both: `ROW an empty default home at 000 | dry
 *        run: CONFLICT: M(0000) | remedy: F | real install: CONFLICT: M(0000) | remedy: F | receipt: absent | mode after the
 *        dry run: 0 | mode after the real install: 0`;
 *      a home that is not lost: the default home holding its retained Node, at 0300, with its receipt removed. Observed at
 *        a8032b62 on unchanged code: the dry run refused with CONFLICT and the plan's message, while the real install
 *        hardened the home to 0700 and recovered. Predicted now: `ROW a default home holding its Node at 0300 | dry run:
 *        CONFLICT: M(0300) | remedy: F | real install: CONFLICT: M(0300) | remedy: F | receipt: absent | mode after the dry
 *        run: 300 | mode after the real install: 300`;
 *      a home with an unfinished service change: a fresh default install, then a service-source-edit.json record for a
 *        change to the unit's PATH, published (the unit file holds the new source) but not yet recorded in the receipt, as
 *        an interrupted change leaves it, with the home at 0100. Observed at 7e753d04 on unchanged product code, in a
 *        throwaway copy, and not a prediction: the real install refused with OPERATION_UNKNOWN (`<path> has mode 0100, not
 *        0700`, from the checkDir before the resume's lock) and the dry run with a different CONFLICT; after chmod 700 the
 *        real install resumed the change and completed it. Predicted now: the real install gives the shared refusal before
 *        the change resumes, and the change record, the receipt and the unit file are byte-identical to before (sha256);
 *        after chmod 700 a rerun of the real install answers installed, the change record is gone, and the receipt and the
 *        unit both carry the change's new source, as before this fold. Printed: `ROW a default home at 0100 with an
 *        unfinished service change | real install: CONFLICT: M(0100) | remedy: F | change record, receipt and unit:
 *        unchanged | mode after: 100 | after chmod 700, the real install: installed | change record: gone | receipt and unit:
 *        the change's new source`;
 *    and the positive, in the same cell: the default home removed and recreated empty at 0500 (read and search without
 *    write), which its owner can list. The dry run answers recovered true and leaves it 0500; the real install opens it,
 *    hardens it to 0700 through the descriptor, keeps the same folder, and recovers. Printed: `ROW an empty default home at
 *    0500 | dry run: recovered | real install: recovered | receipt: written | mode after the dry run: 500 | mode after the
 *    real install: 700`;
 *    and, observed at bfbd6794 on unchanged product code in a throwaway copy and kept: the default home holding its retained
 *    Node at 0755, its receipt removed. Its decision goes ahead without the home's entries, since the Node's own check
 *    decides under the lock: the real install hardens it and recovers. The dry run refuses it, since its catch tolerates the
 *    mode only for a lost home, as main's dry run does. Printed: `ROW a default home holding its Node at 0755 | dry run:
 *    CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed | real
 *    install: recovered | receipt: written | mode after the dry run: 755 | mode after the real install: 700`;
 *  - in the same cell, a home owned by another account: the default home recreated empty at 0755 and chowned, inside
 *    `unshare --map-root-user --map-auto`, to the namespace's uid 1, which the host maps into this account's subuid range,
 *    inside the run's own temp root. Both paths refuse it at the command's read, before any change, with CONFLICT
 *    `<home> is owned by uid <foreign>, not this account (uid <me>); nothing was changed`, <foreign> read from lstat and <me>
 *    from process.geteuid(). It is removed from inside the same namespace, and a walk of the temp root then counts the
 *    entries this account does not own. Its control, in the same cell: the home recreated empty at 0755 by this account,
 *    which the real install recovers. Printed: `ROW an empty default home owned by another account | dry run: CONFLICT:
 *    <home> is owned by uid <foreign>, not this account (uid <me>); nothing was changed | real install: CONFLICT: <home> is
 *    owned by uid <foreign>, not this account (uid <me>); nothing was changed | receipt: absent | mode after both: 755 |
 *    owner after both: <foreign> | foreign-owned left: 0 | control, owned by this account: recovered`. If unshare or
 *    newuidmap is missing, or the chown fails, it prints `NOT REACHED: <what> is not available` and fails. GitHub's hosted Ubuntu
 *    refuses a chown inside a user namespace, so there the same chown and rmdir of that one empty folder run through sudo;
 *  - the remedy as one shell word: the exported unlistableHome for <root>/a b'c/daemon at 0100. Its remedy quotes the path,
 *    and the command between its backticks, run through sh, sets that folder to 0700. Its control, in the same cell: a
 *    plain path, left unquoted. Printed, the backticks and quotes being the remedy's own: `REMEDY at 0100, a path with a space
 *    and a quote | remedy: run `chmod 700 '<root>/a b'\''c/daemon'`, then rerun | run through sh: mode 700 | control, a plain
 *    path: run `chmod 700 <root>/plain/daemon`, then rerun`;
 *  - the dry run's catch consults the home's one read, a snapshot it takes when none is given, and acts on its answer, which
 *    the command cannot show, since
 *    recoveredLinuxUnit's catch (install.ts:557) turns every cause into one CONFLICT. A pair, in one cell, through the shipped,
 *    exported renderRecoveredLinuxUnit with { dryRun: true } on the empty default home, the default unit present and its Node
 *    gone; only the mode differs. At 0100 it throws DIR_WRONG_MODE: the error its check raised, rethrown because the
 *    read found the home not listable. At 0755, its control, it returns the rendered unit, with no throw: its check
 *    raises the same DIR_WRONG_MODE, and only the read's answer that the home is listable and empty lets the catch
 *    return. So a catch that never consults the read fails the 0755 half, and one that consults it but ignores
 *    not-listable fails the 0100 half. Printed: `DIRECT dry run at 0100 throws DIR_WRONG_MODE | at 0755 returns the unit`;
 *  - the read itself, snapshotHome, on a 0755 folder, a 0100 folder, a missing path, a regular file in a folder's place and
 *    a dangling link. Printed: `CLASSIFY 0755: dir | 0100: not-listable | missing: absent | file: not-directory | dangling
 *    link: symlink`;
 *  - the real install's own read and hardening, on Linux, in exported steps that applyInstall calls in order in place of the
 *    create: snapshotHome(state), the one read, which lstats the home and, for a directory this account owns, opens it with
 *    O_RDONLY | O_DIRECTORY | O_NOFOLLOW, checks the descriptor's fstat against the lstat, and lists it once through the
 *    descriptor; refuseHome, which refuses a symlink, anything that is not a directory, another owner, a directory it cannot
 *    list and a read that changed under it, before any change; then, once the decision says the install goes ahead,
 *    hardenHome(state, snapshot), which for a directory opens the path the same way, refuses with nothing changed unless its
 *    fstat matches the snapshot and an lstat of the path taken just then (step 3), and fchmods 0700 on that descriptor. For
 *    an absent home it creates the parents as mkSecretDir does and the leaf without recursion, and on EEXIST reads it again
 *    and decides from that read; then it opens and checks the leaf the same way and fchmods 0700 on the descriptor, so
 *    the umask cannot leave it at another mode. It keeps the descriptor for the check under the lock. darwin and win32 keep
 *    mkSecretDir. Each is driven directly, the swap done by the cell between the read and the hardening:
 *      a home read at 0755, then replaced by another directory at 0755 before the hardening: refused, the swapped-in folder's
 *        mode still 755. Printed: `HARDEN swapped directory: refused | its mode: 755`;
 *      a home read at 0755, then replaced by a symlink to a directory at 0755: refused, the target's mode still 755. Printed:
 *        `HARDEN swapped symlink: refused | its target's mode: 755`;
 *      controls, in the same cell: a home at 0755, read and hardened with no swap, is mode 700 through the descriptor; a home
 *        at 0500 is opened and hardened to 0700 the same way, and is the same folder (device and inode) afterwards; a home at
 *        0100 is refused at the read step, its mode still 100; a missing home is created at 0700. Printed: `HARDEN 0755:
 *        hardened to 700 | 0500: hardened to 700, same folder | 0100: refused, mode 100 | missing: created at 700`;
 *      a missing home created with the process umask set to 0277, which would leave a plain create at 0500: it still ends
 *        at 0700. The umask is restored after. Printed: `HARDEN missing under umask 0277: created at 700`;
 *  - the real install's held read carries the identity of the folder it hardened and the one listing it took under the
 *    lock, and the decision compares the two, so a folder swapped in after the read is not counted lost. Through
 *    the shipped, exported renderRecoveredLinuxUnit with a held read, on the default home at 0700 whose single entry is
 *    service-repair.lock held by this cell through the shipped acquireLock, with its Node gone and the default unit present:
 *    the missing Node raises
 *    ENOENT, which a held read tolerates only for a lost home. A held read whose recorded identity is another directory's
 *    throws ENOENT, rethrown since the home is not lost. Its control, in the same cell: the same lock and folder, with the
 *    folder's own identity, returns the rendered unit. Printed: `HELD read naming another folder throws ENOENT | naming this
 *    folder returns the unit`;
 *  - the exported planInstall(paths, daemonHome) plans as the dry run does, whatever else it is passed: a fake held object
 *    passed as an extra argument is ignored, since only applyInstall's own, unexported plan takes a held read, built from the
 *    lock it took on service-repair.lock. On the default home at 0700 whose single entry is service-repair.lock held by a
 *    live process, its Node gone, a call with a fake held object naming that holder's nonce is refused with CONFLICT and
 *    that message, as the dry run is. Its control, in the same cell: the same folder with a stale lock (the holder gone)
 *    answers recovered true. Printed: `PLAN with a fake held read on a live lock: CONFLICT: the surviving daemon source does
 *    not match this installation's protected unit; nothing was changed | on a stale lock: recovered`.
 *  - one read per decision, each against its control, placed by a hook on node:fs rather than timing. For the command, the
 *    hook is a module the child loads through NODE_OPTIONS=--import, so its execArgv, and so the unit it renders, is
 *    unchanged; it wraps one fs function, acts once at the named call, and is inert in any process that is not the CLI. In
 *    this process the same wrap of readdirSync serves the direct call. R below is `<home> changed after it was read; resuming
 *    an unfinished service change may have written there, and its mode was left as it is`:
 *      the dry run's one listing: the exported renderRecoveredLinuxUnit with { dryRun: true } on the empty 0700 home, its
 *        Node gone, the home removed just after its read's listing (readdirSync of /proc/self/fd/<n>). It answers from that
 *        read. Printed: `ONE-READ removed after the snapshot's one listing | dry run: returns the unit | listings: 1 |
 *        control, no removal: returns the unit | listings: 1`;
 *      the real install's decision read: the empty 0755 home removed just after the second listing of it, the decision's,
 *        after the command's. Its hardening finds the path gone and refuses with nothing changed. Printed: `ONE-READ real
 *        install, the home removed after the decision's listing | CONFLICT: <home> changed after it was read; nothing was
 *        changed | home: absent`;
 *      the decision read against the command's: applyInstall compares their dev/ino after the resume, and an absent home at
 *        both is the same. The hook acts just before the resume's first fs call, readSourceEdit's openSync of
 *        <home>/service-source-edit.json (install-source-edit.ts:18, local-record-source.ts:51). Three swaps, each refused
 *        with R and nothing hardened: the empty 0755 home replaced by another empty 0755 folder; an absent home created at
 *        0700; and the empty 0755 home removed. Its control, in the same cell: the same 0755 home with no swap, recovered.
 *        Printed: `ONE-READ swapped during the resume | a directory replaced: CONFLICT: R | absent, then a directory:
 *        CONFLICT: R | a directory, then absent: CONFLICT: R | modes left: 755, 700, absent | control, no swap: recovered`,
 *        with R in full;
 *      4c and 4d: the empty 0755 home swapped for another empty 0755 folder, with the hook on fchmodSync of the home's
 *        descriptor, just before it (after step 3's check) and just after it. The 0700 lands on the folder opened, through
 *        its descriptor; the swapped-in folder keeps 755; the lock, taken by path, lands in the swapped-in folder and its
 *        release removes it; the check under the lock (step 6: an lstat of the path against the descriptor's fstat)
 *        refuses. Printed: `ONE-READ 4c swapped just before the fchmod | real install: CONFLICT: <home> changed after it was
 *        read: the folder read there was moved or replaced after its mode was set to 0700 | opened folder: 700 | swapped-in
 *        folder: 755 | lock file: none in either`, and the same with `4d swapped just after the fchmod`;
 *      a refusal after hardening that is not a swap: the hook on that fchmodSync, just after it, appends a line to the
 *        surviving unit, so the plan under the lock refuses. Every refusal after a hardening that changed the mode is
 *        rewritten in one place, afterHardening, to say so, without "nothing was changed". Its control, in the same cell:
 *        the unit unchanged, recovered. Printed: `ONE-READ refused after hardening, the unit changed just after the fchmod
 *        | real install: CONFLICT: <home> was read at mode 0755 and its mode was set to 0700; the surviving daemon source
 *        does not match this installation's protected unit | mode after: 700 | receipt: absent | control, the unit
 *        unchanged: recovered`.
 *    Including the recorded-home checks above, these are the cell's own lines, twelve ROW lines, one REMEDY, one CALLS, one DIRECT, one CLASSIFY, four HARDEN, one HELD,
 *    one PLAN and six ONE-READ, outside the lock-entry rows below, whose count stays 9;
 *  - what the command's read step leaves unreachable from `cotal daemon install`: a home it cannot list never reaches a
 *    plan. The real install's held read carries no listable flag, since its decision read refuses such a home before the
 *    lock. The dry run's not-listable answer in homeLost is kept: setup's planInstall (setup.ts:390) still reaches it, with
 *    a read of its own and no refusal before it. The DIRECT and CLASSIFY lines keep covering it;
 *  - the same 0755 shape with an explicit --daemon-home, observed at c66723f2 with the uncommitted change, before this
 *    commit, and not a prediction: an explicit home at 0755 is refused before any plan by unchanged code, target()'s
 *    checkDir at command.ts:101, mapped to PERMISSION_DENIED (guidance.ts:21). Printed then: `ROW an empty home at 0755 |
 *    dry run: PERMISSION_DENIED: <root>/daemon has mode 0755, not 0700 | real install: PERMISSION_DENIED: <root>/daemon has
 *    mode 0755, not 0700 | receipt: absent | mode after: 755`. The suite keeps this row and asserts that line;
 *  - the home's lock entry, each row with the dry run and the real install side by side and the same outcome from each:
 *    recovered in both, with the receipt written, or refused in both, with the receipt absent and the home's entries the
 *    same after both as before. The number of rows is asserted as 9:
 *      a directory at service-repair.lock: the dry run refuses with CONFLICT and that message; the real install refuses
 *        before any plan, at acquireLock (install.ts:406), whose owner read refuses a directory there
 *        (packages/core/src/advisory-lock.ts:160-163) with "advisory lock path <home>/service-repair.lock is unreadable
 *        (EISDIR) - remove the stray file or directory there and retry", which the command reports as OPERATION_UNKNOWN
 *        with that message (implementations/cli/src/command.ts:1403, an error that is not a CommandFailure);
 *      a mode-000 regular file at service-repair.lock: the same, with EACCES;
 *      a regular file at service-repair.lock holding `not json`, which inspectLock reads stale because its content does not
 *        parse (advisory-lock.ts:172-175, :190-199): both answer recovered true, and after the real install
 *        the entry the reclaim removed is gone (the home holds no file with that content);
 *      a symlink at service-repair.lock to such a file outside the home: both answer recovered true, and after the real
 *        install the home holds no symlink there;
 *      a leftover `service-repair.lock.0123456789abcdef.tmp`: both refuse with CONFLICT and that message;
 *      a leftover `service-repair.lock.reclaim`: both refuse with CONFLICT and that message;
 *      a parked `service-startup-recovery.json` in an otherwise emptied home: both refuse with CONFLICT and that message;
 *      a live holder, a child that takes service-repair.lock through the shipped acquireLock and keeps it: the dry run refuses
 *        with CONFLICT and that message, the receipt stays absent, and the home's entries are unchanged. The real install is
 *        not run in this row: it would wait for the lock and refuse at acquireLock's timeout (advisory-lock.ts:359, the
 *        300 s default, and :370, where it throws), with the home unchanged;
 *      a symlink at service-repair.lock to a path that does not exist: the dry run refuses with CONFLICT and that message,
 *        because inspectLock reads a dangling link as absent; the real install refuses at acquireLock (install.ts:406), where
 *        refuseDanglingLink (advisory-lock.ts:340-343, called at :330 when the inspection reads absent) throws "advisory lock
 *        path <home>/service-repair.lock is a symbolic link with an unreadable target - remove the stray link there and
 *        retry", which the command reports as OPERATION_UNKNOWN with that message (command.ts:1403); the link stays a
 *        symlink to the same missing target, and the receipt stays absent;
 *    The codes differ in the directory, mode-000 and dangling-link rows because the dry run reads the home without the lock,
 *    while the real install must take the lock first, and the lock refuses an entry it cannot read before the plan runs.
 *  - startup recovery cannot take the repair lock while another process holds it: a child holds service-repair.lock through
 *    the shipped acquireLock while the shipped withNativeStartupRecoveryReconcile runs, in a second child, on the same home
 *    with its receipt in place. It throws the lock's own refusal, a message starting "the daemon service lock is held by a
 *    live process (pid <child>) and did not release within 5s" (its acquire at startup-recovery.ts:534, the label at :535
 *    and the 5 s wait at :536). The second child wraps node:fs's renameSync before it loads the module and counts every
 *    rename to service-startup-recovery.json and every rename from it: 0 and 0; no such file exists after the call; and the
 *    receipt is byte for byte as before. An fs.watch cannot show that absence, since it misses events once its queue
 *    overflows. Its control, in the same cell: the same call with no holder parks and restores the receipt, one rename
 *    each way, and leaves it byte for byte as before. Printed: `STARTUP threw=1 renames_to_parked=0 renames_back=0
 *    parked_after=0 receipt_same=1 | control, no holder: renames_to_parked=1 renames_back=1 receipt_same=1`;
 *  - the suite ends exit 0 with its last line "lost-home recovery: stock client verifies the same daemon and refuses an
 *    unverified native owner".
 *
 * The rule the install's plan follows. A missing retained service Node copy is tolerated when the daemon home is absent, or,
 * for the install's own plan only, when it holds nothing but its lock:
 *  - the real install reads the home once to refuse early, at the command, and once to decide, in applyInstall after the
 *    resume; every decision comes from one read. From the decision read, before the lock, the same classifier gives one of
 *    three answers: refuse now, with nothing changed; go ahead; or busy, a lone lock a live process holds or one the lock
 *    must judge itself (unreadable, or a dangling link), which hardens and waits at acquireLock as before. It goes ahead
 *    without consulting the home's entries for a recorded install, a fresh one, a surviving unit whose Node is not retained
 *    in this home, or a home holding service-node, whose Node's own check decides under the lock. Under the lock it lists
 *    the hardened descriptor once (install.ts:407), the last read before its own writes, the Node copy (:470), the lifetime
 *    record daemon.lock in the home through restoreLinuxLifetime (:471) and the receipt (:472), after an lstat of the path
 *    against the descriptor's fstat. Where the decision used the entries, the names must be the decision's plus
 *    service-repair.lock; inodes are not compared, since a reclaim replaces a stale lock. It counts the home lost only if
 *    that listing is of the folder it hardened and its single entry is the service-repair.lock this command holds:
 *    inspectLock reads it active with the held lock's nonce. Anything another process adds to the home after that listing
 *    is not seen;
 *  - the dry run holds no lock and counts the home lost if it is absent, empty, or its single entry is service-repair.lock
 *    and inspectLock reads it stale. A lock it reads active is held by a live process, so the real install could not take
 *    it, and it is refused; so are an entry inspectLock reads absent and an inspectLock that throws. For a home it counts
 *    lost, the dry run answers as the real install would after its hardening: a home whose only fault is its mode, which
 *    checkDir refuses as DIR_WRONG_MODE after it has checked for a symlink, the type and the owner (endpoint.ts:273-277), is
 *    tolerated as the missing copy is, since the real install's hardening sets that mode to 0700 before its plan. A symlink, a
 *    home that is not a directory, or the wrong owner still refuses;
 *  - any other entry, in either, is state, and the plan refuses with CONFLICT. The other callers of the same recovery keep the
 *    older rule, tolerating the missing copy only while the home is absent: the receipt repair that Repair plans and
 *    restores, the lifetime repair's receipt read, and a recorded unit read with recovery.
 * A parked receipt and that read, a source reading not exercised here. Startup recovery creates
 * service-startup-recovery.json at one place, startup-recovery.ts:547, `renameSync(receipt, parked)`, under
 * service-repair.lock taken at :534. Its two put-backs, :474 and :571, only rename an existing parked file back to the
 * receipt. The real install holds that lock from before :407 to after :472, so at :407 a parked receipt is either in the
 * home, where it is an entry and is refused, or does not exist.
 * Not run here: a FIFO at the lock path.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { lostHomeNativeFixture } from "./fixtures/daemon-lost-home.js";
import { acquireLock, inspectLock } from "@cotal-ai/core";
import { hardenHome, refuseHome, renderRecoveredLinuxUnit, snapshotHome, unlistableHome, type HomeSnapshot } from "../daemon/install-service-node.js";
import { refreshedDaemonPath } from "../daemon/install.js";
import { sourceEditFile } from "../daemon/install-source-edit.js";

if (process.platform !== "linux") skipSuite("daemon lost-home recovery requires Linux");
// The wrap the direct one-read cell uses: every readdirSync of a descriptor that names `listed.home` is counted, and one
// planned action runs just after the planned listing. It is installed before anything lists the home.
const nodeFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const realReaddir = nodeFs.readdirSync;
const listed: { home: string; count: number; after?: { at: number; act: () => void } } = { home: "", count: 0 };
(nodeFs as { readdirSync: unknown }).readdirSync = (...args: unknown[]) => {
  let mine = false;
  if (listed.home && typeof args[0] === "string" && args[0].startsWith("/proc/self/fd/")) {
    try { mine = readlinkSync(args[0]) === listed.home; } catch { mine = false; }
  }
  if (mine) listed.count++;
  const out = (realReaddir as (...a: unknown[]) => unknown)(...args);
  const step = mine && listed.after?.at === listed.count ? listed.after : undefined;
  if (step) { listed.after = undefined; step.act(); }
  return out;
};
syncBuiltinESMExports();
const root = mkdtempSync(join(tmpdir(), "lost-home-"));
const runtime = mkdtempSync(join(tmpdir(), "cotal-rt-"));
const home = join(root, "daemon");
const receipt = join(home, "service-unit.json");
const native = lostHomeNativeFixture(root, home, join(root, "home"));
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const env = { ...native.env, HOME: join(root, "home"), USER: process.env.USER, LOGNAME: process.env.LOGNAME, COTAL_HOME: join(root, "home", ".cotal"), XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, "state"), DO_NOT_TRACK: "1" };
const args = (op: string) => [cli, "daemon", op, "--daemon-home", home];

function call(op: string, ...flags: string[]) {
  const child = spawnSync(process.execPath, [...args(op), "--json", ...flags], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
  assert.ok(child.stdout, child.stderr || child.error?.message);
  return JSON.parse(child.stdout) as { result?: { state?: string; alreadyInstalled?: boolean; recovered?: boolean; pid?: number; startedAt?: string }; error?: { code: string; message?: string; remedy?: string; cause?: { code: string } } };
}

function desktop(request: Record<string, unknown>) {
  const child = spawnSync(process.execPath, args("desktop"), { env, cwd: root, encoding: "utf8", input: `${JSON.stringify(request)}\n`, timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { ok?: boolean; result?: { digest?: string; steps?: { step: string; outcome?: string; changed?: string; failed?: string }[] } };
}

let daemon: ChildProcess | undefined;
try {
  for (const dir of [home, env.HOME, env.COTAL_HOME, env.XDG_STATE_HOME]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  assert.equal(call("install").result?.state, "installed");
  daemon = spawn(process.execPath, args("serve"), { env, cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  let incumbent = call("status");
  for (let attempt = 0; incumbent.result?.pid === undefined && attempt < 20; attempt++) {
    await delay(250);
    incumbent = call("status");
  }
  assert.equal(incumbent.result?.pid, daemon.pid, JSON.stringify(incumbent));
  assert.ok(incumbent.result?.startedAt);
  native.running(daemon.pid!, undefined, 0);
  const before = readFileSync(native.calls, "utf8").length;
  // A home that held state before the command, missing only its retained service Node copy and its receipt: both are refused.
  rmSync(join(home, "service-node"), { recursive: true });
  rmSync(receipt);
  assert.ok(readdirSync(home).length > 0, "the home still holds state");
  const keptDry = call("install", "--dry-run"), kept = call("install");
  const conflict = "the surviving daemon source does not match this installation's protected unit; nothing was changed";
  assert.equal(keptDry.error?.code, "CONFLICT", JSON.stringify(keptDry));
  assert.equal(keptDry.error?.message, conflict);
  assert.equal(kept.error?.code, "CONFLICT", JSON.stringify(kept));
  assert.equal(kept.error?.message, conflict);
  assert.equal(existsSync(receipt), false);
  // The control: the whole home removed, which the dry run and the real install both recover.
  rmSync(home, { recursive: true });
  assert.equal(call("install", "--dry-run").result?.recovered, true);
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));
  // The home emptied, so the folder stays and holds nothing: both recover. Its control adds one unrelated file: both refuse.
  // A mode-000 entry is made removable first; a symlink is removed as itself.
  const empty = () => {
    for (const entry of readdirSync(home)) {
      const path = join(home, entry), stat = lstatSync(path);
      if (stat.isFile()) chmodSync(path, 0o600);
      rmSync(path, { recursive: true });
    }
  };
  empty();
  writeFileSync(join(home, "kept.txt"), "state\n");
  const heldDry = call("install", "--dry-run"), held = call("install");
  assert.equal(heldDry.error?.code, "CONFLICT", JSON.stringify(heldDry));
  assert.equal(heldDry.error?.message, conflict);
  assert.equal(held.error?.code, "CONFLICT", JSON.stringify(held));
  assert.equal(held.error?.message, conflict);
  assert.equal(existsSync(receipt), false);
  empty();
  assert.deepEqual(readdirSync(home), [], "the home is empty");
  assert.equal(call("install", "--dry-run").result?.recovered, true);
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));
  const said = (r: ReturnType<typeof call>) => r.result?.recovered === true ? "recovered" : `${r.error?.code}: ${r.error?.message}`;
  const modeOf = (dir: string) => (lstatSync(dir).mode & 0o777).toString(8);
  // An explicit --daemon-home at 0755, kept as observed: the command's own directory check refuses it before any plan.
  {
    empty();
    chmodSync(home, 0o755);
    const dry = call("install", "--dry-run"), real = call("install");
    const line = `ROW an empty home at 0755 | dry run: ${said(dry)} | real install: ${said(real)} | receipt: ${existsSync(receipt) ? "written" : "absent"} | mode after: ${modeOf(home)}`;
    console.log(`  ${line}`);
    const refused = `PERMISSION_DENIED: ${home} has mode 0755, not 0700`;
    assert.equal(line, `ROW an empty home at 0755 | dry run: ${refused} | real install: ${refused} | receipt: absent | mode after: 755`);
    chmodSync(home, 0o700);
    // Uninstall in the same explicit folder, empty at 0700: both forms name that folder in each command of the remedy.
    for (const flag of ["--dry-run", "--yes"]) {
      const refusedEmpty = call("uninstall", flag);
      assert.deepEqual([refusedEmpty.error?.code, refusedEmpty.error?.message, refusedEmpty.error?.remedy], ["CONFLICT", "The daemon folder is empty. Nothing was removed.",
        `Run \`cotal daemon install --daemon-home ${home}\` to rebuild the local state. If it succeeds, run \`cotal daemon uninstall --daemon-home ${home}\` again.`], flag);
      assert.deepEqual([readdirSync(home), modeOf(home)], [[], "700"], flag);
    }
    assert.equal(call("install").result?.recovered, true);
    assert.ok(existsSync(receipt));
  }
  /** A child that takes service-repair.lock through the shipped acquireLock and keeps it until its stdin ends. */
  const holdLock = async (path?: string) => {
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireLock } from "@cotal-ai/core";
const held = acquireLock(process.argv[1]); process.stdout.write("held\\n"); process.stdin.resume(); process.stdin.on("end", () => { held.release(); process.exit(0); });`, path ?? lockPath],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => { holder.stdout!.once("data", () => resolve()); holder.once("exit", code => reject(new Error(`the lock holder exited ${code}`))); });
    return { pid: holder.pid!, release: async () => { holder.stdin!.end(); await once(holder, "exit"); },
      kill: async () => { holder.kill("SIGKILL"); await once(holder, "exit"); } };
  };
  // The home's lock entry: the dry run and the real install side by side, the same outcome from each.
  const lockPath = join(home, "service-repair.lock");
  const outside = join(root, "garbled");
  writeFileSync(outside, "not json\n");
  const missing = join(root, "no-such-lock-target");
  const unreadable = (code: string) => `advisory lock path ${lockPath} is unreadable (${code}) - remove the stray file or directory there and retry`;
  // `lockRefusal`: the real install refuses at taking the lock, before any plan, with the lock's own message.
  const rows: { name: string; make: () => void; recovers: boolean; lockRefusal?: string; after?: () => void }[] = [
    { name: "a directory at the lock", make: () => mkdirSync(lockPath), recovers: false, lockRefusal: unreadable("EISDIR") },
    { name: "a mode-000 file at the lock", make: () => { writeFileSync(lockPath, "x"); chmodSync(lockPath, 0); }, recovers: false, lockRefusal: unreadable("EACCES") },
    { name: "a garbled file at the lock", make: () => writeFileSync(lockPath, "not json\n"), recovers: true,
      after: () => assert.ok(readdirSync(home).every(entry => !existsSync(join(home, entry)) || lstatSync(join(home, entry)).isDirectory()
        || readFileSync(join(home, entry), "utf8") !== "not json\n"), "the reclaimed garbled entry is gone") },
    { name: "a symlink at the lock to a garbled file", make: () => symlinkSync(outside, lockPath), recovers: true,
      after: () => assert.equal(lstatSync(lockPath, { throwIfNoEntry: false })?.isSymbolicLink() ?? false, false, "no symlink is left at the lock") },
    { name: "a .tmp leftover", make: () => writeFileSync(join(home, "service-repair.lock.0123456789abcdef.tmp"), "x"), recovers: false },
    { name: "a .reclaim leftover", make: () => writeFileSync(join(home, "service-repair.lock.reclaim"), "x"), recovers: false },
    { name: "a parked startup receipt", make: () => writeFileSync(join(home, "service-startup-recovery.json"), "{}\n"), recovers: false },
    { name: "a dangling link at the lock", make: () => symlinkSync(missing, lockPath), recovers: false,
      lockRefusal: `advisory lock path ${lockPath} is a symbolic link with an unreadable target - remove the stray link there and retry`,
      after: () => assert.equal(readlinkSync(lockPath), missing, "the link stays a symlink to the same missing target") },
  ];
  const answer = (r: ReturnType<typeof call>) => r.result?.recovered === true ? "recovered" : `${r.error?.code}: ${r.error?.message}`;
  for (const row of rows) {
    empty();
    row.make();
    const entries = readdirSync(home).sort();
    const dry = call("install", "--dry-run"), real = call("install");
    console.log(`  ROW ${row.name} | dry run: ${answer(dry)} | real install: ${answer(real)} | receipt: ${existsSync(receipt) ? "written" : "absent"}`);
    if (row.recovers) {
      assert.equal(dry.result?.recovered, true, `${row.name}, dry run: ${JSON.stringify(dry)}`);
      assert.equal(real.result?.recovered, true, `${row.name}, real install: ${JSON.stringify(real)}`);
      assert.ok(existsSync(receipt), `${row.name}: the receipt is written`);
      row.after?.();
    } else {
      assert.equal(dry.error?.code, "CONFLICT", `${row.name}, dry run: ${JSON.stringify(dry)}`);
      assert.equal(dry.error?.message, conflict, `${row.name}, dry run`);
      assert.equal(real.error?.code, row.lockRefusal ? "OPERATION_UNKNOWN" : "CONFLICT", `${row.name}, real install: ${JSON.stringify(real)}`);
      assert.equal(real.error?.message, row.lockRefusal ?? conflict, `${row.name}, real install`);
      assert.equal(existsSync(receipt), false, `${row.name}: the receipt stays absent`);
      assert.deepEqual(readdirSync(home).sort(), entries, `${row.name}: the home's entries are unchanged`);
      row.after?.();
    }
  }
  // The row outside the table, a live holder: the dry run alone, since the real install would wait out acquireLock's 300 s default.
  {
    empty();
    const holder = await holdLock();
    try {
      const entries = readdirSync(home).sort();
      const dry = call("install", "--dry-run");
      console.log(`  ROW a live holder | dry run: ${answer(dry)} | real install: not run | receipt: ${existsSync(receipt) ? "written" : "absent"}`);
      assert.equal(dry.error?.code, "CONFLICT", `a live holder, dry run: ${JSON.stringify(dry)}`);
      assert.equal(dry.error?.message, conflict, "a live holder, dry run");
      assert.equal(existsSync(receipt), false, "a live holder: the receipt stays absent");
      assert.deepEqual(readdirSync(home).sort(), entries, "a live holder: the home's entries are unchanged");
    } finally { await holder.release(); }
  }
  assert.equal(rows.length + 1, 9, "nine lock-entry rows");
  empty();
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));

  // Startup recovery cannot take the repair lock while another process holds it: it throws the lock's own refusal, a child that
  // counts its own renames shows the receipt was never parked, and the receipt is left as it was. Its control, with no holder,
  // parks and restores it once each way.
  {
    const before = readFileSync(receipt);
    const parked = join(home, "service-startup-recovery.json");
    const reconcileUrl = JSON.stringify(new URL("../dist/daemon/startup-recovery.js", import.meta.url).href);
    const script = [
      'import { createRequire, syncBuiltinESMExports } from "node:module";',
      'const fs = createRequire(process.cwd() + "/reconcile.cjs")("node:fs");',
      "const real = fs.renameSync; let to = 0, back = 0;",
      'const parkedName = "/service-startup-recovery.json";',
      "fs.renameSync = (from, dest) => { if (String(dest).endsWith(parkedName)) to++; if (String(from).endsWith(parkedName)) back++; return real(from, dest); };",
      "syncBuiltinESMExports();",
      `const { withNativeStartupRecoveryReconcile } = await import(${reconcileUrl});`,
      'let message = "ran";',
      'try { await withNativeStartupRecoveryReconcile(async () => "ran", { stateDir: process.argv[1], env: { COTAL_DAEMON_NATIVE_SERVICE: "1" } }); }',
      "catch (error) { message = error instanceof Error ? error.message : String(error); }",
      "process.stdout.write(JSON.stringify({ message, to, back }));",
    ].join("\n");
    const reconcile = async () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, home], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout!.on("data", (chunk: Buffer) => { out += chunk; });
      await once(child, "exit");
      return JSON.parse(out) as { message: string; to: number; back: number };
    };
    const holder = await holdLock();
    let held: { message: string; to: number; back: number };
    try { held = await reconcile(); } finally { await holder.release(); }
    const parkedAfter = existsSync(parked) ? 1 : 0, heldSame = readFileSync(receipt).equals(before) ? 1 : 0;
    const free = await reconcile();
    const freeSame = readFileSync(receipt).equals(before) ? 1 : 0;
    const expected = `the daemon service lock is held by a live process (pid ${holder.pid}) and did not release within 5s`;
    const line = `STARTUP threw=${held.message.startsWith(expected) ? 1 : 0} renames_to_parked=${held.to} renames_back=${held.back} parked_after=${parkedAfter} receipt_same=${heldSame} | control, no holder: renames_to_parked=${free.to} renames_back=${free.back} receipt_same=${freeSame}`;
    console.log(`  ${line}`);
    assert.ok(held.message.startsWith(expected), `startup recovery throws the lock's own refusal: ${held.message}`);
    assert.equal(line, "STARTUP threw=1 renames_to_parked=0 renames_back=0 parked_after=0 receipt_same=1 | control, no holder: renames_to_parked=1 renames_back=1 receipt_same=1");
  }

  const restored = call("status");
  assert.equal(restored.result?.pid, daemon.pid, `restored service status: ${JSON.stringify(restored)}`);
  assert.equal(restored.result?.startedAt, incumbent.result.startedAt);
  rmSync(join(home, "daemon.lock"));
  const plan = desktop({ op: "repair-plan" });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.result?.steps?.map(({ step, outcome }) => ({ step, outcome })), [{ step: "service-owner", outcome: "fix" }]);
  const repaired = desktop({ op: "repair-apply", digest: plan.result?.digest, consent: [] });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.result?.steps?.[0]?.changed, "The running background service's record was restored.", JSON.stringify(repaired));
  assert.equal(call("status").result?.pid, daemon.pid);
  rmSync(home, { recursive: true });
  native.running(daemon.pid!, "!/unexpected-directory");
  const overridden = call("install");
  assert.equal(overridden.error?.cause?.code, "LIFETIME_RESTORE_UNAVAILABLE", JSON.stringify(overridden));
  assert.equal(existsSync(receipt), false);
  native.running(daemon.pid!, undefined, process.pid);
  const mismatchedExec = call("install");
  assert.equal(mismatchedExec.error?.cause?.code, "LIFETIME_RESTORE_UNAVAILABLE", JSON.stringify(mismatchedExec));
  assert.equal(existsSync(receipt), false);
  native.running(process.pid, undefined, 0);
  const refused = call("install");
  assert.equal(refused.error?.code, "TARGET_UNAVAILABLE", JSON.stringify(refused));
  assert.equal(existsSync(receipt), false);
  assert.equal(daemon.exitCode, null, "the incumbent is left running when native identity cannot be verified");
  assert.doesNotMatch(readFileSync(native.calls, "utf8").slice(before), /"operation":"(?:start|stop|restart|enable|disable|daemon-reload)"/);
  // After the check above, which covers every recovery before it: the default install this cell begins with is a fresh install,
  // which reloads, enables and starts its own unit.
  // The default daemon home, with calls that pass no --daemon-home: an emptied home at 0755 recovers in both, and the real
  // install's hardening leaves it 0700. Its control holds one unrelated file: both refuse, before any hardening.
  {
    const defaultHome = join(env.COTAL_HOME, "daemon");
    const defaultReceipt = join(defaultHome, "service-unit.json");
    const callDefault = (op: string, ...flags: string[]) => {
      const child = spawnSync(process.execPath, [cli, "daemon", op, "--json", ...flags], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.ok(child.stdout, child.stderr || child.error?.message);
      return JSON.parse(child.stdout) as ReturnType<typeof call>;
    };
    native.defaultUnit(true);
    // The calls log's length at the cell's start and after its fresh install: the install's own calls, then the recovery's.
    const startClass = /"operation":"(?:start|stop|restart|enable|disable|daemon-reload)"/;
    const atStart = readFileSync(native.calls, "utf8").length;
    try {
      const installed = callDefault("install");
      assert.equal(installed.result?.state, "installed", `the default install: ${JSON.stringify(installed)}`);
      assert.ok(existsSync(join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName)), "the default unit is written");
      assert.ok(readdirSync(join(defaultHome, "service-node")).length > 0, "the default install retains its Node");
      const afterInstall = readFileSync(native.calls, "utf8").length;
      const recordedModes = () => {
        const describe = (reply: ReturnType<typeof call>) => reply.error ? `${reply.error.code}: ${reply.error.message}`
          : `${reply.result?.state}${reply.result?.alreadyInstalled ? " (already installed)" : ""}`;
        const dry = callDefault("install", "--dry-run"), dryMode = `0${modeOf(defaultHome)}`;
        const real = callDefault("install"), realMode = `0${modeOf(defaultHome)}`;
        return `dry run ${describe(dry)}, mode ${dryMode}; real install ${describe(real)}, mode ${realMode}`;
      };
      const recorded755 = "dry run would-install (already installed), mode 0755; real install installed (already installed), mode 0700";
      const recorded700 = "dry run would-install (already installed), mode 0700; real install installed (already installed), mode 0700";
      {
        chmodSync(defaultHome, 0o755);
        const at755 = recordedModes(), at700 = recordedModes();
        const line = `ROW recorded default home | 0755: ${at755} | 0700 control: ${at700}`;
        console.log(`  ${line}`);
        assert.equal(line, `ROW recorded default home | 0755: ${recorded755} | 0700 control: ${recorded700}`);
      }
      {
        const receipt = readFileSync(defaultReceipt);
        chmodSync(defaultHome, 0o755);
        writeFileSync(defaultReceipt, "not a service record\n");
        const invalid = recordedModes();
        assert.equal(readFileSync(defaultReceipt, "utf8"), "not a service record\n");
        writeFileSync(defaultReceipt, receipt);
        const intact = recordedModes();
        const line = `ROW recorded default home at 0755 | invalid record: ${invalid} | intact control: ${intact}`;
        console.log(`  ${line}`);
        const refused = "CONFLICT: Cotal couldn't read its background service record., mode 0755";
        assert.equal(line, `ROW recorded default home at 0755 | invalid record: dry run ${refused}; real install ${refused} | intact control: ${recorded755}`);
      }
      const reset = (withState: boolean) => {
        rmSync(defaultHome, { recursive: true });
        mkdirSync(defaultHome, { mode: 0o755 });
        chmodSync(defaultHome, 0o755);
        if (withState) writeFileSync(join(defaultHome, "kept.txt"), "state\n");
      };
      reset(false);
      const dry = callDefault("install", "--dry-run");
      const afterDry = modeOf(defaultHome);
      const real = callDefault("install");
      console.log(`  ROW an empty default home at 0755 | dry run: ${said(dry)} | real install: ${said(real)} | receipt: ${existsSync(defaultReceipt) ? "written" : "absent"} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`);
      assert.equal(dry.result?.recovered, true, `an empty default home at 0755, dry run: ${JSON.stringify(dry)}`);
      assert.equal(real.result?.recovered, true, `an empty default home at 0755, real install: ${JSON.stringify(real)}`);
      assert.ok(existsSync(defaultReceipt), "an empty default home at 0755: the receipt is written");
      assert.equal(afterDry, "755", "the dry run leaves the mode");
      assert.equal(modeOf(defaultHome), "700", "the real install leaves the home 0700");
      reset(true);
      const keptDry = callDefault("install", "--dry-run");
      const keptAfterDry = modeOf(defaultHome);
      const keptReal = callDefault("install");
      console.log(`  ROW a default home at 0755 holding kept.txt | dry run: ${said(keptDry)} | real install: ${said(keptReal)} | receipt: ${existsSync(defaultReceipt) ? "written" : "absent"} | mode after the dry run: ${keptAfterDry} | mode after the real install: ${modeOf(defaultHome)}`);
      for (const [which, answer] of [["dry run", keptDry], ["real install", keptReal]] as const) {
        assert.equal(answer.error?.code, "CONFLICT", `a default home at 0755 holding kept.txt, ${which}: ${JSON.stringify(answer)}`);
        assert.equal(answer.error?.message, conflict, `a default home at 0755 holding kept.txt, ${which}`);
      }
      assert.equal(existsSync(defaultReceipt), false, "a default home at 0755 holding kept.txt: the receipt stays absent");
      assert.equal(keptAfterDry, "755", "the dry run leaves the mode");
      assert.equal(modeOf(defaultHome), "755", "the real install refuses before any hardening, and leaves the mode");
      // A home its owner cannot list as found: both paths give the same refusal, with its remedy, and leave the mode. The
      // 0755 row above and the 0500 row below are their controls.
      const atMode = (mode: number) => {
        rmSync(defaultHome, { recursive: true, force: true });
        mkdirSync(defaultHome, { mode: 0o700 });
        chmodSync(defaultHome, mode);
      };
      const unlistable = (mode: string) => `CONFLICT: ${defaultHome} has mode ${mode} and this account can't list it; nothing was changed | remedy: run \`chmod 700 ${defaultHome}\`, then rerun`;
      const refusal = (r: ReturnType<typeof call>) => r.result?.recovered === true ? "recovered"
        : `${r.error?.code}: ${r.error?.message}${r.error?.remedy === undefined ? "" : ` | remedy: ${r.error.remedy}`}`;
      const receiptNow = () => existsSync(defaultReceipt) ? "written" : "absent";
      for (const [mode, name, shown] of [[0o100, "0100", "100"], [0o300, "0300", "300"], [0o000, "000", "0"]] as const) {
        atMode(mode);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW an empty default home at ${name} | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        const four = mode.toString(8).padStart(4, "0");
        assert.equal(line, `ROW an empty default home at ${name} | dry run: ${unlistable(four)} | real install: ${unlistable(four)} | receipt: absent | mode after the dry run: ${shown} | mode after the real install: ${shown}`);
        chmodSync(defaultHome, 0o700);
      }
      // A home that is not lost and that its owner cannot list: its Node retained, its receipt removed, at 0300.
      {
        rmSync(defaultHome, { recursive: true, force: true });
        assert.equal(callDefault("install").result?.recovered, true, "the default home is recovered before the row");
        assert.ok(readdirSync(join(defaultHome, "service-node")).length > 0, "the recovered home holds its Node");
        rmSync(defaultReceipt);
        chmodSync(defaultHome, 0o300);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW a default home holding its Node at 0300 | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        chmodSync(defaultHome, 0o700);
        assert.equal(line, `ROW a default home holding its Node at 0300 | dry run: ${unlistable("0300")} | real install: ${unlistable("0300")} | receipt: absent | mode after the dry run: 300 | mode after the real install: 300`);
      }
      // The positive: an empty home at 0500, which its owner can list, is hardened through its descriptor and recovered.
      {
        atMode(0o500);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW an empty default home at 0500 | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        assert.equal(line, "ROW an empty default home at 0500 | dry run: recovered | real install: recovered | receipt: written | mode after the dry run: 500 | mode after the real install: 700");
      }
      // Observed on unchanged product code and kept: a home holding its retained Node at 0755, its receipt removed. The real
      // install hardens it and recovers; the dry run refuses it, as main's does.
      {
        rmSync(defaultHome, { recursive: true, force: true });
        assert.equal(callDefault("install").result?.recovered, true, "the default home is recovered before the row");
        rmSync(defaultReceipt);
        chmodSync(defaultHome, 0o755);
        const dry = callDefault("install", "--dry-run");
        const afterDry = modeOf(defaultHome);
        const real = callDefault("install");
        const line = `ROW a default home holding its Node at 0755 | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptNow()} | mode after the dry run: ${afterDry} | mode after the real install: ${modeOf(defaultHome)}`;
        console.log(`  ${line}`);
        assert.equal(line, `ROW a default home holding its Node at 0755 | dry run: CONFLICT: ${conflict} | real install: recovered | receipt: written | mode after the dry run: 755 | mode after the real install: 700`);
      }
      // A home owned by another account, made and removed inside one user namespace in this run's temp root, or through sudo on a
      // GitHub-hosted machine: both refuse it at the command's read. Its control is a home this account owns.
      {
        const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
        const how = hosted ? "sudo -n" : "unshare --map-root-user --map-auto", tools = hosted ? "sudo" : "unshare or newuidmap";
        const asRoot = (...argv: string[]) => hosted ? spawnSync("sudo", ["-n", ...argv], { encoding: "utf8" })
          : spawnSync("unshare", ["--map-root-user", "--map-auto", ...argv], { encoding: "utf8" });
        const tool = spawnSync("sh", ["-c", hosted ? "command -v sudo" : "command -v unshare && command -v newuidmap"], { encoding: "utf8" });
        if (tool.status !== 0) {
          console.log(`  NOT REACHED: ${tools} is not available`);
          assert.fail(`NOT REACHED: ${tools} is not available`);
        }
        rmSync(defaultHome, { recursive: true, force: true });
        mkdirSync(defaultHome, { mode: 0o755 });
        chmodSync(defaultHome, 0o755);
        const chown = asRoot("chown", "1:1", defaultHome);
        const foreign = lstatSync(defaultHome).uid, me = process.geteuid!();
        if (chown.status !== 0 || foreign === me) {
          console.log(`  NOT REACHED: a chown through ${how} is not available`);
          assert.fail(`NOT REACHED: a chown through ${how} is not available: ${chown.stderr}`);
        }
        let dry: ReturnType<typeof call>, real: ReturnType<typeof call>, afterDry: string, afterReal: string, ownerAfter: number, receiptAfter: string;
        try {
          dry = callDefault("install", "--dry-run");
          afterDry = modeOf(defaultHome);
          real = callDefault("install");
          afterReal = modeOf(defaultHome);
          ownerAfter = lstatSync(defaultHome).uid;
          receiptAfter = receiptNow();
          assert.equal(readdirSync(defaultHome).length, 0, "the foreign-owned home stays empty");
        } finally {
          const removed = asRoot("rmdir", defaultHome);
          assert.equal(removed.status, 0, `the foreign-owned home is removed through ${how}: ${removed.stderr}`);
        }
        let left = 0;
        const walk = (dir: string) => {
          for (const entry of readdirSync(dir)) {
            const path = join(dir, entry), st = lstatSync(path);
            if (st.uid !== me) left++;
            if (st.isDirectory()) walk(path);
          }
        };
        walk(root);
        mkdirSync(defaultHome, { mode: 0o755 });
        chmodSync(defaultHome, 0o755);
        const control = refusal(callDefault("install"));
        const owned = `CONFLICT: ${defaultHome} is owned by uid ${foreign}, not this account (uid ${me}); nothing was changed`;
        const line = `ROW an empty default home owned by another account | dry run: ${refusal(dry)} | real install: ${refusal(real)} | receipt: ${receiptAfter} | mode after both: ${afterDry === afterReal ? afterReal : `${afterDry}, ${afterReal}`} | owner after both: ${ownerAfter} | foreign-owned left: ${left} | control, owned by this account: ${control}`;
        console.log(`  ${line}`);
        assert.equal(line, `ROW an empty default home owned by another account | dry run: ${owned} | real install: ${owned} | receipt: absent | mode after both: 755 | owner after both: ${foreign} | foreign-owned left: 0 | control, owned by this account: recovered`);
      }
      // The remedy names the path as one shell word: run through sh, it sets that folder to 0700. Its control is a plain path.
      {
        const quoted = join(root, "a b'c", "daemon"), plain = join(root, "plain", "daemon");
        mkdirSync(quoted, { recursive: true, mode: 0o700 });
        chmodSync(quoted, 0o100);
        const remedy = unlistableHome(quoted, 0o100).remedy!;
        const command = /^run `(.*)`, then rerun$/.exec(remedy)?.[1];
        assert.ok(command, `the remedy holds one command: ${remedy}`);
        const ran = spawnSync("sh", ["-c", command!], { encoding: "utf8" });
        assert.equal(ran.status, 0, ran.stderr);
        const after = modeOf(quoted);
        rmSync(join(root, "a b'c"), { recursive: true });
        const line = `REMEDY at 0100, a path with a space and a quote | remedy: ${remedy} | run through sh: mode ${after} | control, a plain path: ${unlistableHome(plain, 0o100).remedy}`;
        console.log(`  ${line}`);
        assert.equal(line, `REMEDY at 0100, a path with a space and a quote | remedy: run \`chmod 700 '${root}/a b'\\''c/daemon'\`, then rerun | run through sh: mode 700 | control, a plain path: run \`chmod 700 ${plain}\`, then rerun`);
      }
      // One read per decision. The dry run's one listing, driven directly through this process's wrap of readdirSync.
      {
        const unitPath = join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName);
        const unit = { rendered: "the unit" };
        const direct = (remove: boolean) => {
          atMode(0o700);
          listed.home = defaultHome; listed.count = 0;
          if (remove) listed.after = { at: 1, act: () => rmSync(defaultHome, { recursive: true }) };
          try { return renderRecoveredLinuxUnit(defaultHome, unitPath, () => unit, { dryRun: true }) === unit ? "returns the unit" : "returns something else"; }
          catch (error) { const e = error as NodeJS.ErrnoException; return `throws ${e.code}${e.syscall ? ` from ${e.syscall}` : ""}`; }
          finally { listed.home = ""; listed.after = undefined; }
        };
        const raced = direct(true), racedCount = listed.count;
        const plain = direct(false), plainCount = listed.count;
        const line = `ONE-READ removed after the snapshot's one listing | dry run: ${raced} | listings: ${racedCount} | control, no removal: ${plain} | listings: ${plainCount}`;
        console.log(`  ${line}`);
        assert.equal(line, "ONE-READ removed after the snapshot's one listing | dry run: returns the unit | listings: 1 | control, no removal: returns the unit | listings: 1");
      }
      // The command's hooked runs: a module the child loads through NODE_OPTIONS wraps one fs function and acts once.
      {
        const hookModule = fileURLToPath(new URL("./fixtures/daemon-home-fs-hook.mjs", import.meta.url));
        const unitPath = join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName);
        const fired = join(root, "hook-fired");
        const aside = join(root, "home-aside");
        const hooked = (plan: Record<string, unknown>, ...flags: string[]) => {
          rmSync(fired, { force: true });
          const child = spawnSync(process.execPath, [cli, "daemon", "install", "--json", ...flags], {
            env: { ...env, NODE_OPTIONS: `--import=${hookModule}`, LOST_HOME_FS_HOOK: JSON.stringify({ cli, home: defaultHome, aside, unit: unitPath, fired, ...plan }) },
            cwd: root, encoding: "utf8", timeout: 20_000,
          });
          assert.ok(child.stdout, child.stderr || child.error?.message);
          assert.ok(existsSync(fired), `the hook acted: ${JSON.stringify(plan)}`);
          return JSON.parse(child.stdout) as ReturnType<typeof call>;
        };
        const freshRecovery = () => { rmSync(aside, { recursive: true, force: true }); atMode(0o755); };
        const modeOrAbsent = (path: string) => existsSync(path) ? modeOf(path) : "absent";
        // The real install's decision read: the home removed just after the decision's listing, the second, after the command's.
        {
          freshRecovery();
          const real = hooked({ fn: "readdirSync", nth: 2, when: "after", act: "remove" });
          const line = `ONE-READ real install, the home removed after the decision's listing | ${refusal(real)} | home: ${modeOrAbsent(defaultHome)}`;
          console.log(`  ${line}`);
          assert.equal(line, `ONE-READ real install, the home removed after the decision's listing | CONFLICT: ${defaultHome} changed after it was read; nothing was changed | home: absent`);
        }
        // The decision read against the command's, the swap placed just before the resume's first fs call.
        {
          const resumed = `CONFLICT: ${defaultHome} changed after it was read; resuming an unfinished service change may have written there, and its mode was left as it is`;
          const openEdit = { fn: "openSync", target: join(defaultHome, "service-source-edit.json"), nth: 1, when: "before" };
          freshRecovery();
          const replaced = refusal(hooked({ ...openEdit, act: "swap" }));
          const replacedMode = modeOrAbsent(defaultHome);
          rmSync(aside, { recursive: true, force: true });
          rmSync(defaultHome, { recursive: true, force: true });
          const created = refusal(hooked({ ...openEdit, act: "create" }));
          const createdMode = modeOrAbsent(defaultHome);
          freshRecovery();
          const removed = refusal(hooked({ ...openEdit, act: "remove" }));
          const removedMode = modeOrAbsent(defaultHome);
          freshRecovery();
          const control = refusal(callDefault("install"));
          const line = `ONE-READ swapped during the resume | a directory replaced: ${replaced} | absent, then a directory: ${created} | a directory, then absent: ${removed} | modes left: ${replacedMode}, ${createdMode}, ${removedMode} | control, no swap: ${control}`;
          console.log(`  ${line}`);
          assert.equal(line, `ONE-READ swapped during the resume | a directory replaced: ${resumed} | absent, then a directory: ${resumed} | a directory, then absent: ${resumed} | modes left: 755, 700, absent | control, no swap: recovered`);
        }
        // 4c and 4d: the home swapped just before and just after the fchmod of its descriptor.
        for (const [name, when] of [["4c swapped just before the fchmod", "before"], ["4d swapped just after the fchmod", "after"]] as const) {
          freshRecovery();
          const real = hooked({ fn: "fchmodSync", nth: 1, when, act: "swap" });
          const lockIn = [aside, defaultHome].filter(dir => existsSync(join(dir, "service-repair.lock")));
          const line = `ONE-READ ${name} | real install: ${refusal(real)} | opened folder: ${modeOrAbsent(aside)} | swapped-in folder: ${modeOrAbsent(defaultHome)} | lock file: ${lockIn.length ? lockIn.join(", ") : "none in either"}`;
          console.log(`  ${line}`);
          assert.equal(line, `ONE-READ ${name} | real install: CONFLICT: ${defaultHome} changed after it was read: the folder read there was moved or replaced after its mode was set to 0700 | opened folder: 700 | swapped-in folder: 755 | lock file: none in either`);
        }
        rmSync(aside, { recursive: true, force: true });
        // A refusal after hardening that is not a swap: the surviving unit changed just after the fchmod.
        {
          freshRecovery();
          const source = readFileSync(unitPath);
          let real: ReturnType<typeof call>, modeAfter: string, receiptAfter: string;
          try {
            real = hooked({ fn: "fchmodSync", nth: 1, when: "after", act: "append" });
            modeAfter = modeOrAbsent(defaultHome);
            receiptAfter = receiptNow();
          } finally { writeFileSync(unitPath, source); }
          freshRecovery();
          const control = refusal(callDefault("install"));
          const line = `ONE-READ refused after hardening, the unit changed just after the fchmod | real install: ${refusal(real)} | mode after: ${modeAfter} | receipt: ${receiptAfter} | control, the unit unchanged: ${control}`;
          console.log(`  ${line}`);
          assert.equal(line, `ONE-READ refused after hardening, the unit changed just after the fchmod | real install: CONFLICT: ${defaultHome} was read at mode 0755 and its mode was set to 0700; the surviving daemon source does not match this installation's protected unit | mode after: 700 | receipt: absent | control, the unit unchanged: recovered`);
        }
      }
      // The dry run's catch consults the home's one read and acts on it: the exported renderRecoveredLinuxUnit on the empty
      // default home, its Node gone, at 0100 and at its control 0755; only the mode differs.
      {
        const unitPath = join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName);
        const unit = { rendered: "the unit" };
        const direct = (mode: number) => {
          atMode(mode);
          try {
            const answer = renderRecoveredLinuxUnit(defaultHome, unitPath, () => unit, { dryRun: true });
            return answer === unit ? "returns the unit" : "returns something else";
          } catch (error) { return `throws ${String((error as NodeJS.ErrnoException).code)}`; }
          finally { chmodSync(defaultHome, 0o700); }
        };
        const unlistable = direct(0o100), listable = direct(0o755);
        console.log(`  DIRECT dry run at 0100 ${unlistable} | at 0755 ${listable}`);
        assert.equal(unlistable, "throws DIR_WRONG_MODE", "at 0100 the read finds the home not listable, and the catch rethrows the mode refusal");
        assert.equal(listable, "returns the unit", "at 0755 the read finds the home listable and empty, and only that lets the catch return");
      }
      // The read on its five kinds of path.
      {
        const probe = join(root, "classify");
        rmSync(probe, { recursive: true, force: true });
        const at = (mode: number) => { mkdirSync(probe, { recursive: true }); chmodSync(probe, mode); return probe; };
        const kind = (snapshot: HomeSnapshot) => snapshot.kind;
        const listable = kind(snapshotHome(at(0o755)));
        chmodSync(probe, 0o700);
        const unlistable = kind(snapshotHome(at(0o100)));
        chmodSync(probe, 0o700);
        rmSync(probe, { recursive: true });
        const missing = kind(snapshotHome(probe));
        writeFileSync(probe, "a file\n");
        const file = kind(snapshotHome(probe));
        rmSync(probe);
        symlinkSync(join(root, "nowhere"), probe);
        const dangling = kind(snapshotHome(probe));
        rmSync(probe);
        const line = `CLASSIFY 0755: ${listable} | 0100: ${unlistable} | missing: ${missing} | file: ${file} | dangling link: ${dangling}`;
        console.log(`  ${line}`);
        assert.equal(line, "CLASSIFY 0755: dir | 0100: not-listable | missing: absent | file: not-directory | dangling link: symlink");
      }
      // The real install's read and hardening, driven directly: a swap between the read and the hardening is refused with the
      // swapped-in folder unchanged, and the controls are hardened, refused at the read, or created.
      {
        const probe = join(root, "harden"), aside = join(root, "harden-aside"), target = join(root, "harden-target");
        const at = (mode: number) => { rmSync(probe, { recursive: true, force: true }); mkdirSync(probe); chmodSync(probe, mode); };
        const outcome = (run: () => unknown) => {
          try { run(); return "returned"; }
          catch (error) { return (error as { code?: string }).code === "CONFLICT" ? "refused" : `throws ${(error as { code?: string }).code}`; }
        };
        const harden = (path: string) => {
          const hardened = hardenHome(path, refuseHome(path, snapshotHome(path)));
          assert.ok(hardened, `${path} is hardened`);
          closeSync(hardened.fd);
          return hardened;
        };
        at(0o755);
        const readDir = refuseHome(probe, snapshotHome(probe));
        renameSync(probe, aside);
        mkdirSync(probe);
        chmodSync(probe, 0o755);
        const swappedDir = outcome(() => hardenHome(probe, readDir));
        console.log(`  HARDEN swapped directory: ${swappedDir} | its mode: ${modeOf(probe)}`);
        assert.equal(`${swappedDir} | ${modeOf(probe)}`, "refused | 755", "a directory swapped in after the read is refused, and its mode is unchanged");
        rmSync(aside, { recursive: true });
        at(0o755);
        const readLink = refuseHome(probe, snapshotHome(probe));
        rmSync(probe, { recursive: true });
        mkdirSync(target);
        chmodSync(target, 0o755);
        symlinkSync(target, probe);
        const swappedLink = outcome(() => hardenHome(probe, readLink));
        console.log(`  HARDEN swapped symlink: ${swappedLink} | its target's mode: ${modeOf(target)}`);
        assert.equal(`${swappedLink} | ${modeOf(target)}`, "refused | 755", "a symlink swapped in after the read is refused, and its target's mode is unchanged");
        rmSync(probe);
        rmSync(target, { recursive: true });
        at(0o755);
        harden(probe);
        const open755 = modeOf(probe);
        at(0o500);
        const before500 = lstatSync(probe, { bigint: true });
        harden(probe);
        const after500 = lstatSync(probe, { bigint: true });
        const same500 = after500.dev === before500.dev && after500.ino === before500.ino ? "same folder" : "another folder";
        const open500 = modeOf(probe);
        at(0o100);
        const refused100 = outcome(() => refuseHome(probe, snapshotHome(probe)));
        const mode100 = modeOf(probe);
        chmodSync(probe, 0o700);
        rmSync(probe, { recursive: true });
        harden(probe);
        const created = modeOf(probe);
        rmSync(probe, { recursive: true });
        const controls = `HARDEN 0755: hardened to ${open755} | 0500: hardened to ${open500}, ${same500} | 0100: ${refused100}, mode ${mode100} | missing: created at ${created}`;
        console.log(`  ${controls}`);
        assert.equal(controls, "HARDEN 0755: hardened to 700 | 0500: hardened to 700, same folder | 0100: refused, mode 100 | missing: created at 700");
        const previous = process.umask(0o277);
        let underUmask = "unset";
        try { harden(probe); underUmask = modeOf(probe); }
        finally { process.umask(previous); }
        rmSync(probe, { recursive: true });
        console.log(`  HARDEN missing under umask 0277: created at ${underUmask}`);
        assert.equal(underUmask, "700", "a home created under a 0277 umask still ends at 0700");
      }
      // The decision compares the identity again: a held read naming another folder is not lost; naming this one, it is.
      // The held read carries the one listing under the lock, here the held lock alone, as the real install's would.
      {
        const unitPath = join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName);
        const unit = { rendered: "the unit" };
        atMode(0o700);
        const held = acquireLock(join(defaultHome, "service-repair.lock"));
        try {
          const identity = (path: string) => { const st = lstatSync(path, { bigint: true }); return { dev: st.dev, ino: st.ino }; };
          const direct = (path: string) => {
            try { return renderRecoveredLinuxUnit(defaultHome, unitPath, () => unit, { held, identity: identity(path), entries: ["service-repair.lock"] }) === unit ? "returns the unit" : "returns something else"; }
            catch (error) { return `throws ${String((error as NodeJS.ErrnoException).code)}`; }
          };
          const other = direct(root), own = direct(defaultHome);
          console.log(`  HELD read naming another folder ${other} | naming this folder ${own}`);
          assert.equal(other, "throws ENOENT", "a held read naming another folder is not lost, and the missing Node is rethrown");
          assert.equal(own, "returns the unit", "a held read naming this folder, its single entry the held lock, is lost");
        } finally { held.release(); }
      }
      // The exported planInstall plans as the dry run does, whatever else it is passed: a fake held read naming a live
      // holder's nonce is refused, and the same folder with a stale lock recovers.
      {
        atMode(0o700);
        const defaultLock = join(defaultHome, "service-repair.lock");
        // A script file, not -e, with argv[1] pointed at the CLI entry, since the plan renders the unit from both.
        const planScript = join(fileURLToPath(new URL("..", import.meta.url)), `.lost-home-plan-${process.pid}.mjs`);
        writeFileSync(planScript, `import { lstatSync } from "node:fs";
import { inspectLock } from "@cotal-ai/core";
import { planInstall } from ${JSON.stringify(new URL("../dist/daemon/install.js", import.meta.url).href)};
import { daemonPaths } from ${JSON.stringify(new URL("../dist/daemon/endpoint.js", import.meta.url).href)};
const lockPath = process.argv[2];
process.argv[1] = process.argv[3];
const paths = daemonPaths();
const lock = inspectLock(lockPath);
const st = lstatSync(paths.state, { bigint: true });
const fake = { held: { nonce: lock.state === "active" ? lock.owner.nonce : "none", release() {} }, listable: true, identity: { dev: st.dev, ino: st.ino } };
try { const p = planInstall(paths, undefined, fake); process.stdout.write(JSON.stringify({ recovered: p.recovered === true })); }
catch (error) { process.stdout.write(JSON.stringify({ code: error.code, message: error.message })); }
`);
        const plan = () => {
          const child = spawnSync(process.execPath, [planScript, defaultLock, cli],
            { env, cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 20_000 });
          assert.ok(child.stdout, child.stderr);
          const answer = JSON.parse(child.stdout) as { recovered?: boolean; code?: string; message?: string };
          return answer.recovered ? "recovered" : `${answer.code}: ${answer.message}`;
        };
        const holder = await holdLock(defaultLock);
        let live = "unset", stale = "unset";
        try {
          try { live = plan(); } finally { await holder.kill(); }
          assert.deepEqual(readdirSync(defaultHome), ["service-repair.lock"], "the killed holder leaves its lock behind");
          assert.equal(inspectLock(defaultLock).state, "stale", "the lock is stale once its holder is gone");
          stale = plan();
        } finally { rmSync(planScript, { force: true }); }
        console.log(`  PLAN with a fake held read on a live lock: ${live} | on a stale lock: ${stale}`);
        assert.equal(live, `CONFLICT: ${conflict}`, "a fake held read naming the live holder is ignored, and the plan refuses as the dry run does");
        assert.equal(stale, "recovered", "the same folder with a stale lock is recovered");
      }
      // An unfinished service change in a home its owner cannot list is refused before it resumes, with nothing changed;
      // after chmod 700 a rerun resumes and completes it.
      {
        rmSync(defaultHome, { recursive: true, force: true });
        assert.equal(callDefault("install").result?.recovered, true, "the default home is recovered before the row");
        const recorded = JSON.parse(readFileSync(defaultReceipt, "utf8")) as { unitPath: string };
        const previousSource = readFileSync(recorded.unitPath, "utf8");
        const nextSource = refreshedDaemonPath("systemd-user", previousSource, "/opt/cotal-lost-home/bin:/usr/bin:/bin")!;
        assert.notEqual(nextSource, previousSource, "the change edits the unit's PATH");
        const editFile = sourceEditFile(defaultHome);
        writeFileSync(editFile, JSON.stringify({ v: 1, receipt: recorded, previousSource, nextSource }), { mode: 0o600 });
        writeFileSync(recorded.unitPath, nextSource);
        const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
        const files = () => [editFile, defaultReceipt, recorded.unitPath].map(file => digest(readFileSync(file))).join(" ");
        const before = files();
        chmodSync(defaultHome, 0o100);
        const real = callDefault("install");
        const modeAfter = modeOf(defaultHome);
        chmodSync(defaultHome, 0o700);
        const unchanged = files() === before ? "unchanged" : "changed";
        const rerun = callDefault("install");
        const finished = JSON.parse(readFileSync(defaultReceipt, "utf8")) as { unitSha256: string };
        const carried = finished.unitSha256 === digest(nextSource) && readFileSync(recorded.unitPath, "utf8") === nextSource ? "the change's new source" : "another source";
        const line = `ROW a default home at 0100 with an unfinished service change | real install: ${refusal(real)} | change record, receipt and unit: ${unchanged} | mode after: ${modeAfter} | after chmod 700, the real install: ${rerun.result?.state ?? refusal(rerun)} | change record: ${existsSync(editFile) ? "present" : "gone"} | receipt and unit: ${carried}`;
        console.log(`  ${line}`);
        assert.equal(line, `ROW a default home at 0100 with an unfinished service change | real install: ${unlistable("0100")} | change record, receipt and unit: unchanged | mode after: 100 | after chmod 700, the real install: installed | change record: gone | receipt and unit: the change's new source`);
      }
      const log = readFileSync(native.calls, "utf8");
      const installCalls = log.slice(atStart, afterInstall), recoveryCalls = log.slice(afterInstall);
      console.log(`  CALLS default install: ${startClass.test(installCalls) ? "start-class present" : "none"} | default recovery: ${startClass.test(recoveryCalls) ? "start-class present" : "none"}`);
      assert.match(installCalls, startClass, "the fresh default install's own calls include a start-class operation");
      assert.doesNotMatch(recoveryCalls, startClass, "the default-home recovery makes no start-class native call");
    } finally {
      native.defaultUnit(false);
      rmSync(defaultHome, { recursive: true, force: true });
      rmSync(join(env.XDG_CONFIG_HOME, "systemd", "user", native.defaultUnitName), { force: true });
    }
  }

  console.log("lost-home recovery: stock client verifies the same daemon and refuses an unverified native owner");
} finally {
  if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) await killAndAwaitExit(daemon, "SIGTERM");
  rmSync(root, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}
