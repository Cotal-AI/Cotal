SLICE PLAN AGTEC-9388, deb half. Approved with decisions (i)-(iii) and corrections 1-5 below; those are applied in place.
Base: main a6d443f27dc8a2768dea562481af0ca3f1f849a1. Open PRs read at their heads:
#13412 b7051ee133, #13413 cdda2adb88, #13415 699923f8ae, #13416 86d09179a4. Lab: lane/linux-lock-wait-lab run 2 at 250afce2e2,
19 of 19 as predicted (tally sha256 3b2d25e9…). "Lab Xn" below means that row on debian and on ubuntu unless it says one.

(1) THE WORKER'S DEB INSTALL (package-update)

Today, install_deb :291-315: the simulate line at :305-307; then deb_still_allowed :308, before_install :309,
`pointer last-install.json` :310, `at_stage install maybe` :311, `failure=install` :312,
`run timeout -k 30 600 dpkg --refuse-downgrade --install "./${files[0]}"` :313, and the version check :314.

New, from :309 on (download, verify and simulate stay as they are):

  before_install
  pending_pointer
  at_stage install maybe
  failure=install
  local status=0
  timeout -k 30 900 apt-get "${apt_opts[@]}" -y -o DPkg::Lock::Timeout=300 -o "DPkg::Pre-Invoke::=/bin/sh $app/package-update-pre-invoke $run_id" \
    --only-upgrade --no-remove --no-install-recommends "${reinstall[@]}" install "./${files[0]}" > "$work/output" 2> "$work/error" || status=$?
  (( status == 0 )) && [[ $(pointed_run last-install.json) == "$run_id" ]] || after_apt "$status"
  [[ $(installed_version) == "$target" ]] || fail install

- This is the simulate line :305-307, without --simulate, plus -y, DPkg::Lock::Timeout=300 and DPkg::Pre-Invoke. It runs
  under `timeout -k 30 900`, in place of today's `-k 30 600` for dpkg alone: 300 s of lock wait plus today's 600 s for the
  install itself.
- It is NOT wrapped in run(). run() :173-179 turns any non-zero exit into a failure word before the pointer could be read;
  after_apt below reads the pointer first.
- apt_opts (:196-197) and APT_CONFIG=$work/apt.conf (:199) are already set by apt_candidate, so the install has the same
  isolation as the simulate: no system hook, no other source.
- No DPkg::ConfigurePending option. Lab run 1, with ConfigurePending=false, left cotal at iU on debian A0, A1, A4 and A5a
  (facts sha256 decd16e7…). Run 2, without it, ended ii on every install row.
- Lab A0 measured that apt touches no package other than cotal (others=0 in dpkg.log).
- --refuse-downgrade has no apt equivalent and is not needed: the target is checked newer than or equal to from at
  :353-354 and :262, and apt-get refuses a downgrade without --allow-downgrades.
  [inferred: apt's default; the simulate line already runs without --allow-downgrades and passes today]

Where the install pointer is written:
- pending_pointer() writes $state/last-install.new with the same content pointer() :35-40 writes. It writes it under the
  lock, at the place :310 writes last-install.json today, with can_run checked first as pointer() does.
- The hook moves it into place. Nothing else does.
- If the hook never published (last-install.json does not name this run), after_apt removes last-install.new, so the next
  run starts clean, and last-install.json is what it was before.
- prune_runs, unresolved() and the readers never read last-install.new.
  - The CLI's pointers() reads only the two .json names (update-linux-package.ts :138-144 at #13412).
  - Rust's has_record :67-75 checks only the two .json names.

The hook, and why there is no separate marker:
- The lab used a marker file to show whether dpkg could have run. The plan drops it and lets the published pointer be the
  proof, so that "last-install names this run" and "dpkg may have run" are one event, as you asked.
- With a marker touched first and the pointer moved second, a failed mv leaves the marker present and the pointer on P: a
  pause the system doesn't need. With the pointer moved first and a marker touched second, a failed touch leaves the
  pointer on R with no marker: the run would be recorded "changed no" while unresolved() pauses on R. Either order has a
  state where the two disagree. One fact has no such state.
- File: /usr/lib/Cotal/package-update-pre-invoke, shipped beside package-update. Text:

  #!/bin/sh
  # Run by apt as DPkg::Pre-Invoke just before it starts dpkg, as root, with the run's id as $1. dpkg runs only after
  # last-install.json names this run; a hook that cannot make it so exits non-zero, and apt then starts no dpkg.
  set -e
  state=/var/lib/cotal-package-update
  case $1 in *[!0-9a-f]* | "") exit 1 ;; esac
  [ ${#1} -eq 32 ]
  if [ -e "$state/last-install.new" ]; then mv -fT -- "$state/last-install.new" "$state/last-install.json"; fi
  [ "$(cat -- "$state/last-install.json")" = "{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"$1\"}" ]

- How the steps behave:
  - The mv publishes the pointer.
  - The last line refuses unless last-install now names this run. It also covers the case where .new was missing, so dpkg
    never runs with the pointer on P.
  - A second Pre-Invoke run finds no .new and the pointer already on R, so it passes: idempotent.
  - $(cat) strips the trailing newline pointer() writes, so the comparison is against the exact text pointer() :37 prints.
- A failing hook: apt stops before dpkg with "E: Problem executing scripts DPkg::Pre-Invoke '<value>'" and "E: Sub-process
  returned an error code", exit 100, and cotal unchanged (lab A5c: hooks 0, pointer P).
- apt runs Pre-Invoke once per package-manager run, before its dpkg loop (dpkgpm.cc pkgDPkgPM::Go), and lab run 2 measured
  hooks=1 on every install row.
- How it is shipped: the same way package-update is shipped, in the deb and the rpm both, so one rule covers both packages.
  - The bundle config that installs package-update is generated by desktop/scripts/prepare-linux-repository.mjs at
    b9eeaafbe3 (:27-38). Its `common` map (:28-34) names `'/usr/lib/Cotal/package-update': \`${source}/package-update\``
    (:30) beside the units, the timer and the polkit rule, and it writes that map into both
    `bundle.linux.deb.files` and `bundle.linux.rpm.files` (:35-38). The release build passes that file to
    `tauri build --bundles deb,rpm --config` (.github/workflows/desktop.yml :817, :829), and the proof build does the same for
    deb (:1471, :1481). desktop/src-tauri/tauri.linux.conf.json itself lists only /usr/lib/Cotal/package-format (:13, :19).
  - Slice 2 adds `'/usr/lib/Cotal/package-update-pre-invoke': \`${source}/package-update-pre-invoke\`` to `common`, so
    the hook ships in both packages. In the rpm it is harmless: install_rpm never runs apt-get, so nothing invokes it.
  - Owner and mode, from the bundler's own code. The bundler that builds the packages is the one inside the locked tauri CLI: desktop/package.json pins
  `"@tauri-apps/cli": "2.12.4"` (:30), whose tag tauri-cli-v2.12.4 (commit 993038c491) locks tauri-utils 2.10.2,
  tauri-bundler 2.10.4, rpm 0.30.2 and tar 0.4.46 in its Cargo.lock. desktop/src-tauri/Cargo.lock also locks
  tauri-utils 2.10.2. Every crate line below is at those versions.
    - deb: tauri-bundler 2.10.4, crates/tauri-bundler/src/bundle/linux/debian.rs :82 `fs_utils::copy_custom_files(&settings
      .deb().files, &data_dir)`, then :366 `header.set_metadata_in_mode(&stat, HeaderMode::Deterministic);`. tar 0.4.46,
      src/header.rs fill_platform_from :797-811: `HeaderMode::Deterministic => {` … `self.set_uid(0);` `self.set_gid(0);` and
      `0o644` for a file without the user execute bit. So the file is root:root 644 once installed.
    - rpm: tauri-bundler 2.10.4, rpm.rs :209 `builder.with_file(src_path, FileOptions::new(rpm_path.to_string_lossy()))?;`.
      rpm 0.30.2, src/rpm/headers/types.rs :237 "By default, files will be owned by the \"root\" user and group, and inherit
      their permissions", :249 `mode: FileMode::regular(0o644),`. The source file is committed without the exec bit, as
      package-update is.
  - The test root used by desktop/scripts/check-linux-package-lifecycle.sh (:36) installs with `install -m 644` to match.
    That is a test root, not the shipped package.
  - The unit runs package-update through /bin/bash (cotal-package-update@.service :12), not by its exec bit.
  - The hook is passed with its interpreter too, as in the command above: `DPkg::Pre-Invoke::=/bin/sh <file> <run id>`. apt
    runs each value as a shell command, so a mode-644 file is fine. Quoted from apt-pkg/deb/dpkgpm.cc, RunScripts:
    `Args[0] = "/bin/sh"; Args[1] = "-c"; Args[2] = Opts->Value.c_str();` … `execv(Args[0],(char **)Args);`.
  - The run id is the worker's checked INVOCATION_ID (:12, 32 lowercase hex), so the value has no space or shell
    metacharacter, and the hook checks it again.
  - apt runs the hook only once it holds the dpkg locks. Lab A2, A3 and A5b measured hooks=0 when the lock was never
    taken, and dpkgpm.cc's dpkg child sets `DPKG_FRONTEND_LOCKED` from `_system->IsLocked()`.
- Why it is root-owned and unwritable by the app user:
  - /usr/lib/Cotal is the package's own tree, written only by dpkg or rpm as root, and the bundler writes every file there
    as root:root 644 (above).
  - The worker already trusts /usr/lib/Cotal/package-update and /usr/lib/Cotal/cotal.sources on the same basis.
  - can_run :14 requires $app/package-update, so the hook adds no new trust root.
  - Slice 2 adds the assert `stat -c '%U:%G %a'` = `root:root 644` for both files after install: to the lifecycle check, and
    to the package-update proof (scripts/linux-package-update-proof.mjs), which installs the real built deb. Neither checks
    owner or mode today.
- The marker's path, which you asked for: there is none.
  - The proof is $state/last-install.json, which the worker's own lock and root ownership already protect: the folder is
    created by postinst `install -d -m 755 "$state"` (linux-postinst :48), so it is root-owned and not writable by the app
    user.
  - The lab's $work/dpkg-started showed the same event the pointer shows now: A5a had the pointer on R and hooks 1, and A5b
    and A5c had the pointer on P and hooks 0.

(2) THE RULE AFTER APT EXITS (after_apt, deb only)

after_apt reads, in this order:
- M: last-install.json names this run, read with pointed_run :43-51, which is today's own exact-pointer read. A read that
  fails counts as "names this run", so it fails closed;
- V: installed_version, read again with the status (dpkg-query `${db:Status-Status}` = installed, as :148-151);
- E: the last line of "$work/error" that begins "E: ".

| apt exit | M (pointer on this run) | V | E | Run ends | Pointer | Pause | Lab rows |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | yes | target | - | today's path: version check :314, then :408-411 (installed, last-installed) | R, published by the hook | none | A0, A1, A4, A5a: exit 0, ii 1.0.1, hooks 1, pointer R |
| non-zero | no | installed, == from | "E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?" or "E: Unable to lock the administration directory (/var/lib/dpkg/), is another process using it?" | failed, code busy, stage install, changed no | unchanged (P, or absent); .new removed | as before this run | A2 and A5b (frontend, 20 s, hooks 0, pointer P), A3 ubuntu (inner) |
| non-zero | no | installed, == from | any other, or none | failed, code install, stage install, changed no | unchanged; .new removed | as before this run | A5c (a failing hook: "E: Problem executing scripts DPkg::Pre-Invoke …", hooks 0, pointer P, cotal unchanged) |
| non-zero, or 0 | no | not installed, or != from, or unreadable (or exit 0) | any | today's failure: fail install, changed maybe | unchanged (P); .new removed | today's: unresolved() reads last-install = P, so it pauses only if P was already unproven | none measured; it fails closed |
| non-zero, or 0 with V != target | yes | any | any | today's: fail install (receipt reason from run()'s word), changed maybe | R, published by the hook | today's: last-install R, last-installed P, so paused | D1 (preinst exit 1: exit 100, marker present, hooks 1, ii 1.0.0 after rollback) |

Notes on the table:
- apt exit 0 with M "no" should not happen, because the hook's last line refuses before dpkg unless the pointer names this
  run. If it does happen, the code block above sends it to after_apt, which records a failed install, changed maybe. The
  pointer is then not on this run, so nothing pauses on it. That is the one cell where a changed system could read unpaused, so slice 2 adds it as a row (B9) to show
  it cannot be reached through the stand-in.
- Row 3 ("absent, unchanged, other error") uses the existing code `install` with changed no. The record's rules allow
  failed + install + stage install only with changed maybe (record.rs :85-86, `changed == (if stage == "install" { "maybe" }
  else { "no" })`; update-linux-runs.ts :77 `maybeAtInstall`). So row 3 needs the same rule change as busy.
  - Alternative with no rule change: row 3 records at stage verify with code metadata, which is allowed at verify with
    changed no (record.rs :77). The run never reached dpkg, so "verify" is true of where it stopped, but "metadata" isn't
    the cause.
  - Decided (i): the rule change. In slice 1, failed at stage install may be changed no only with code busy or install. It's
    one rule, in both readers and in result-cases.json, and it says what happened.
- Rows 2 and 3 compare the E: line to the two measured strings exactly (lab run 2's outputs). A grep for "lock" is not
  used. M and V are the proof; E only picks the word.
- Rows 2 and 3 never touch last-install.json, so the pause is exactly what it was before the run.
  - Today a lock refusal makes last-install R with R failed changed maybe, which is unproven, so it pauses. After this
    change last-install stays P. If P is proven (last-installed = P), unresolved() :79-85 is false and nothing pauses.
  - The window's record_view_with sees last-install == last-installed, so pending is None (:126), and latest_view reads R:
    failed busy.
  - The CLI's pausedBy (update-linux-reading.ts :193-199 at #13412) sees last-install naming P, ended installed and
    proven, so not paused.
- The receipt (legacy receipt.json) for rows 2 and 3: `receipt failed busy` and `receipt failed install`.
  - The legacy reader keeps the receipt's word verbatim after #13413 (decide.rs :60 `receipt.reason.clone()`), and the
    window has `busy` in its set after slice 1, so a legacy reader of busy says the busy sentence.
  - fail() :138-145 maps locked to install for the record only. busy needs no mapping.
- after_apt writes its record with record(), not fail(), because fail() sets changed=maybe at stage install (:143). It is
  a small function beside fail(): receipt failed "$code"; record ended failed "$code" no; rm -f .new; exit 1.

(3) busy THROUGH EVERY READER (file:line at a6d443f27d)

- Record rules, Rust, desktop/src-tauri/src/linux_update_record.rs:
  - CODES :44 gains "busy";
  - at_stage :74-80: "busy" only at install, so `"busy" => stage == "install"` before the `_` arm;
  - by_outcome failed :86-87 becomes: code not refusal-only, and changed is maybe at install, except that busy and install
    at install may be "no". busy is "no" only: `Some("busy") => changed == "no"`.
- Record rules, CLI, implementations/cli/src/commands/update-linux-runs.ts:
  - CODES :32 gains "busy";
  - atStage :68-73 the same;
  - byOutcome failed :77 the same.
  - #13412 does not touch this file, so there is no conflict.
- The window, desktop/src/app-update.ts:
  - LINUX_FAILURE_REASONS :77-86 gains "busy";
  - LINUX_FAILURE_SENTENCES :95-106 gains `busy: "Another software update was running, so Cotal didn’t update."`;
  - linuxPhaseSummary :436 renders it with no other change;
  - linuxResolveAction :196-198 is unchanged, so busy offers no administrator install.
- Rust's view of a busy run: latest_view :169-177 sends the code verbatim after #13413 (`(_, code) => Receipt { reason:
  code }` and decide's `receipt.reason.clone()`), so reason "busy". It needs no Rust change beyond the rules.
  - Before #13413 merges, decide() maps any unknown reason to "Cotal couldn't install the automatic update." (main's
    decide.rs :67), which the window rejects as it does every sentence today.
  - So slice 1's window change shows busy only once #13413 has merged. Slice 1 must land after #13413.
- result-cases.json, desktop/src-tauri/installers/linux-update/test/result-cases.json:
  - failureReasons :26-35 gains "busy";
  - failureSentences :49-58 gains `"busy": "Another software update was running, so Cotal didn’t update."`;
  - parse cases (68 at base):
    - "rule busy-at-install-changed-no: valid";
    - "rule busy-changed-maybe: breach";
    - "rule busy-at-verify: breach";
    - "rule busy-refused: breach";
    - if you take the row-3 rule change, "rule install-at-install-changed-no: valid".
  - Rust's the_shared_result_cases_are_well_formed (decide.rs :314-324) then requires the busy failureSentences entry, and
    the TS cell at app-update.test.ts :484-487 parses {failed, busy}.
- The legacy receipt reader, desktop/src-tauri/src/linux_update_decide.rs, after #13413 fold f3: decide() copies a legacy
  reason only when it is in LEGACY_FAILURE_REASONS, the words the worker writes into a receipt. Slice 2's worker writes
  `receipt failed busy`, so slice 1 adds "busy" to that list. Without it a legacy reader would send no reason for a busy
  receipt, and the window would refuse it.
- The CLI's words, implementations/cli/src/commands/update-linux-reading.ts:
  - LINUX_UPDATE_FAILURE_SENTENCES :43-49 gains busy with the same sentence;
  - resultOfFile's failed arm (:208-211) then returns {outcome: "failed", code: "OPERATION_FAILED", message} for busy;
  - bin/smoke/update-linux-package-result.smoke.ts sentencePairs :163 lists the failure words it compares, and gains "busy".
  - #13412 edits update-linux-reading.ts, so this collides (see 4).
- Whether busy leaves the pause as it was: yes.
  - The pointer stays where it was (rows 2 and 3).
  - unresolved() reads only the two pointers and the named runs (:79-85).
  - record_view_with's pending comes from the pointers (:124-129).
  - pausedBy reads the pointers and last-install's run (reading.ts :193-199).
  - None of them reads a busy run as a pause. If the machine was already paused (last-install = U, unproven), it stays
    paused, and the window reads the pause first (:132-140 at #13415).

(4) SLICE ORDER (every merged state coherent: readers accept busy before the worker writes it)

- Slice 1 starts only once #13412 and #13413 have merged, cut from the main that has both, because it edits files of both
  and nothing is forced.
- Slice 1, readers and contract only:
  - Rust record rules (record.rs), CLI record rules (update-linux-runs.ts), result-cases.json (words, sentence, parse
    cases), the window's set and sentence (app-update.ts), and the CLI's sentence (update-linux-reading.ts).
  - No worker change, so no run can be busy yet; the readers just accept it.
  - Collides with:
    - #13413 (app-update.ts is not in #13413, but the window only shows busy once #13413 sends codes verbatim, and
      result-cases.json's failureReasons is read by #13413's crossing cell, which asserts every failureReasons word has a
      case, decide.rs at #13413 :views_for_the_window). So slice 1 lands after #13413 and adds a busy case to that cell.
    - #13412 (update-linux-reading.ts: #13412 adds pausedBy and edits the failure table's neighbours). Slice 1 lands after
      #13412, or rebases on it.
    - #13415 (record.rs: #13415 changes only doc comments at :116-118 and :135; slice 1 edits :44 and :74-87). That's a
      text-adjacent but separate hunk, so either order works.
  - Changeset: @cotal-ai/desktop and cotal-ai patch. It says the window and `cotal update` can show "Another software
    update was running, so Cotal didn’t update.". Even with no producer yet, the change ships the reading.
- Slice 2, worker plus hook:
  - package-update install_deb, pending_pointer and after_apt, plus the new package-update-pre-invoke file and its
    shipping, the lifecycle check's ownership assert, and the worker suite cells (5).
  - It lands after slice 1 is merged.
  - Collides with #13416 (bin/smoke/linux-package-worker.smoke.ts, an mv-wrapper cell). Same file, different cells, but
    the stand-in apt-get block changes here, so slice 2 rebases on #13416 if #13416 lands first.
    - #13416's mv wrapper wraps /usr/bin/mv. The hook's mv would also go through it, which the wrapper's match (runs/<run>.json
      with ended installed) ignores. [inferred from #13416's description; check its match when rebasing]
  - Changeset: @cotal-ai/desktop patch, exactly: "On Linux, an update now waits up to five minutes when another software
    update is running. If that update is still running, Cotal leaves the installed version as it was, says so, and doesn't
    pause later updates."
- rpm is out, as you ruled.

(5) CELLS PER SLICE

Slice 1:
- Rust (record.rs tests, which already grade every parse case of result-cases.json through read_run, :244-…):
  - the new parse cases come in through the fixture;
  - one Rust unit row: a busy run file under latest_view gives phase failed, reason busy;
  - resolve_starts gives false.
- CLI: bin/smoke/update-linux-package-result.smoke.ts grades the same parse cases through parseRunFile (:184) and compares
  sentences (:163, adding busy).
- Window: app-update.test.ts :484 parses every failureReasons word; one new render row asserts the busy sentence and no
  resolve action.
- Crossing cell (#13413's linux-update-views.cell.ts): one new case, "failed run, code busy", via
  read(&[ended("failed", Some("busy"), "install", None)]) with changed no.
  - Its ended() helper derives changed=maybe at install, so the case needs run()'s explicit changed, which needs one
    small helper change in view_cases.rs.
  - Expect accepted(failed, busy), action false, and the sentence from failureSentences.busy.

Slice 2, worker suite (bin/smoke/linux-package-worker.smoke.ts):
- The stand-in apt-get gains an install arm, matched by `*" install ./"*` and not --simulate; the simulate arm stays
  first. It models the lab's measured behaviour:
  - STANDIN_LOCK=frontend|inner|<unset>, and STANDIN_LOCK_FOR=<seconds the holder keeps it>.
  - If STANDIN_LOCK is set, it reads the DPkg::Lock::Timeout value from its arguments (300 from the worker). If
    STANDIN_LOCK_FOR is at most that value, the lock is released in time and it goes on. Otherwise it prints the measured
    line on stderr and exits 100:
    - frontend: `E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?`
    - inner: `E: Unable to lock the administration directory (/var/lib/dpkg/), is another process using it?`
  - Otherwise it runs the Pre-Invoke value from its arguments exactly as apt does (sh -c), so the real hook file runs. If
    that exits non-zero, it prints `E: Problem executing scripts DPkg::Pre-Invoke '<value>'` and `E: Sub-process returned
    an error code`, and exits 100.
  - Then it does what today's --install arm does: the events line, STANDIN_INSTALL_EXIT, STANDIN_KILL_WORKER, and writing
    /run/standin-installed.
- The suite needs the hook at /usr/lib/Cotal/package-update-pre-invoke in each box, copied from the tree like the worker.
- The wait itself is not slept out. The stand-in sleeps 1 s in either case, so a cell takes seconds, not 300. The lab
  measured the real wait (A1 and A4 waited about 10 s, A2 and A3 gave up at the 20 s timeout). The suite checks only the
  worker's reading of each outcome.
- Rows (each with today's control where one exists):
  - B1 control: no lock. Installs, ended installed, both pointers R, last-install.new absent.
  - B2: frontend lock past the timeout, last-installed = last-install = P (proven) before. Ends failed busy at install,
    changed no. last-install stays P, .new is absent, there is no install event, and the next plain install installs (not
    refused unresolved).
  - B3: inner lock past the timeout. The same as B2.
  - B4: lock released within the timeout. Installs, as B1.
  - B5: the hook fails. last-install.new is made a directory before the run, so the hook's mv fails; the stand-in prints
    the two measured hook lines and exits 100. Ends failed install at install, changed no, and last-install stays P.
  - B5b: a missing .new (the cell removes it from inside the stand-in before it runs the hook). The hook's last line
    refuses, because the pointer isn't on this run. The same result as B5: dpkg never starts with the pointer on P.
  - B6: the hook publishes and the install fails (STANDIN_INSTALL_EXIT=1 after the hook). This is today's failed install,
    changed maybe, with last-install R and paused. It's the existing W-cells' shape, which now runs through the hook.
  - B7: the pointer not on this run, a lock line, but V != from (the stand-in's dpkg-query reports drift through
    STANDIN_LATE=drift on its second read). Something other than this run changed cotal: this run never reached dpkg. Ends
    today's fail install, changed maybe, so nothing claims the system is unchanged. last-install stays P, so it does not
    pause: the pause follows last-install, and this run never published it.
  - B8: already paused (last-install U unproven), then a busy run. It is still paused, and last-install is still U.
  - B9: the stand-in is told (STANDIN_SKIP_HOOK=1) to exit 0 without running the hook. The worker must not record installed.
    Expect failed install, changed maybe. This guards the "exit 0, pointer not on this run" row.
  - The existing W cells that install (W7, W9, W36, W37, W80-W84) keep passing, because the install arm writes the same
    events. W9's STANDIN_KILL_WORKER now fires after the hook, so last-install is R as today.
- Lifecycle check (check-linux-package-lifecycle.sh): after install, `stat -c '%U:%G %a'` is `root:root 644` for
  /usr/lib/Cotal/package-update and /usr/lib/Cotal/package-update-pre-invoke.

DECISIONS (the lead's, on review):
(i) Row 3: the rule change. failed, code install, stage install, changed no is allowed, as is busy at install with changed
    no. "metadata at verify" would name a cause that didn't happen.
(ii) The hook is invoked as `/bin/sh <file> <run id>` with mode 644, like package-update.
(iii) The published pointer is the only proof, with no marker.

CORRECTIONS APPLIED (the lead's, on review):
1. The busy sentence is "Another software update was running, so Cotal didn’t update." in the window, the CLI and
   result-cases.json. It is true in every mode, because nothing retries an administrator install.
2. Slice 2's changeset text is the lead's, in (4).
3. Slice 1 adds busy to the legacy receipt list, in (3).
4. Shipping cites the bundle config prepare-linux-repository.mjs writes, and the hook ships in the deb and the rpm, in (1).
5. B7 says why it does not pause, in (5).
