# The rpm half: design note

This note is read only and changes no product code. Base: main b9eeaafbe34f36ca86e5a9e3f402c31e577d5c61. rpm was split out of
AGTEC-9388 into its own issue. This note is for that issue, and it reuses the deb slice plan
(lab/9388/SLICE-PLAN.md) wherever it can. Sources are quoted from rpm's git (lib/rpmlock.cc, lib/rpmts.cc,
lib/transaction.cc), the rpm-scriptlets(7) manual, and dnf5's issue tracker. A claim not read from a source is marked
[inferred], and the lab rows at the end measure it.

## 1. What the worker does today, and why a held lock pauses

install_rpm (package-update :317-346) does these steps in order:

1. download (:319);
2. check the file's name, version and arch (:322-323);
3. verify the signature against a private keyring (:325-327);
4. `rpm --nosignature -F --test` (:331);
5. read the policy again with rpm_decision (:335-339);
6. before_install (:340);
7. `pointer last-install.json` (:341);
8. `at_stage install maybe` (:342), with `failure=install` (:343);
9. `run timeout -k 30 600 rpm --nosignature -F "./${files[0]}"` (:344);
10. the version check (:345).

When another process holds rpm's transaction lock, `rpm -F` fails at once. run() :173-179 then turns that into `fail
locked` or `fail install`, and fail() :138-145 records it at stage install with changed maybe. last-install already names
the run, so the run is unresolved and the next install pauses. This is the same shape as the deb case.

## 2. What rpm and dnf5 do with a held lock (quoted)

rpm takes its transaction lock first, before it changes anything. From lib/transaction.cc, rpmtsRun:

```
    /* If we are in test mode, then there's no need for locks. */
    if (!(rpmtsFlags(ts) & RPMTRANS_FLAG_TEST)) {
	if (!(txn = rpmtxnBegin(ts, RPMTXN_WRITE))) {
	    goto exit;
	}
```

That comes before `rpmtsSetup`, before the tsm_pre plugin hook (`TsmPreDone = 1` is set after it), and before
`runTransScripts(ts, PKG_PRETRANS)`. On the `goto exit` path, `TsmPreDone` is still 0 and `nfailed` is still -1, so no
plugin post hook and no sync runs. So a run that fails here has changed nothing.

The lock is a POSIX record lock. From lib/rpmts.cc, the path is `"%{?_rpmlock_path}"`, falling back to
`LOCALSTATEDIR "/rpm/.rpm.lock"`. From lib/rpmlock.cc, rpmlock_acquire takes it with `fcntl(lock->fd, cmd, &info)`, where
`cmd` is `F_SETLKW` only with `RPMLOCK_WAIT` and is otherwise `F_SETLK`.

rpm waits only when it has a terminal. From lib/rpmlock.cc, rpmlockAcquire:

```
    int maywait = isatty(STDIN_FILENO); /* dont wait within scriptlets */
    ...
	if (!locked && (lock->openmode & lockmode) && maywait) {
	    rpmlog(RPMLOG_WARNING, _("waiting for %s lock on %s\n"),
	    ...
	    rpmlog(RPMLOG_ERR, _("can't create %s lock on %s (%s)\n"),
```

There is no option to change this. Under the unit, stdin is not a terminal, so `rpm -F` fails at once with `can't create
transaction lock on <path> (Resource temporarily unavailable)`. The deb note quoted dnf5 #2998, which shows rpmkeys printing
that exact line.

dnf5 does not wait either. From dnf5 #2998: "dnf5 does not wait for it, unlike dnf4". #2186, "Add --wait option to wait for
acquiring a transaction lock instead of failing immediately", is open and labelled RFE. The maintainer's reply there:
"I think that DNF5 should not wait on a concurrent transactions by default. But there could be a command-line opton…". The
worker installs with rpm, so dnf5 matters here only as the process that holds the lock.

## 3. Design

### 3a. Waiting: the worker retries, because rpm won't wait without a terminal

One way to make rpm wait would be to give it a terminal, for example `script -qc 'rpm -F …' /dev/null`, so `isatty` is true.
That is not proposed. rpm would then wait with `F_SETLKW` and no bound of its own, so the only bound is `timeout` around the
whole command. A lock taken in the last seconds would leave the install itself to be killed mid-way, which is worse than
today.

Instead, the worker makes bounded attempts. Each attempt either takes the lock or ends having changed nothing (3b proves
which):

```
  attempts=0
  until rpm_attempt; do                # rpm_attempt: one rpm -F under timeout -k 30 600, with the proof of 3b
    (( ++attempts < 30 )) || break     # 30 attempts, 10 s apart: about 300 s, the same wait as deb
    sleep 10
  done
```

- A failure the proof does not show as "nothing changed" leaves the loop at once, into today's fail install with changed
  maybe.
- The last refusal at the lock ends as the deb slice's busy run: failed, code busy, stage install, changed no, and the
  pointer unchanged.

### 3b. The proof: rpm's %pre publishes the pointer, as apt's Pre-Invoke does on deb

The deb slice made the published pointer the only proof, written by a hook that runs only once the package manager holds
its lock. rpm's matching slot is %pre of the package being installed. From rpm-scriptlets(7), the order for one upgrade is:

```
1. %pretrans of new … 7. %pre of new  8. (unpack new files)
```

The manual says of %pre: "Executed just before unpacking the contents of the package. Non-zero exit prevents the
installation of the containing package." From transaction.cc above, every slot runs after `rpmtxnBegin`. So %pre runs only
with the lock held, and before any file of cotal changes.

- Tauri's rpm bundle supports it.
  - The bundler that builds the packages is the one inside the locked tauri CLI. desktop/package.json pins
    `"@tauri-apps/cli": "2.12.4"` (:30). Its tag tauri-cli-v2.12.4 (commit 993038c491) locks tauri-utils 2.10.2,
    tauri-bundler 2.10.4, rpm 0.30.2 and tar 0.4.46 in its Cargo.lock, and desktop/src-tauri/Cargo.lock also locks
    tauri-utils 2.10.2. Every crate line below is at those versions.
  - tauri-utils 2.10.2, crates/tauri-utils/src/config.rs: :440 `pub struct RpmConfig`, and :467-470 inside it, documented
    "Path to script that will be executed before the package is unpacked", then `#[serde(alias = "pre-install-script")]
    pub pre_install_script: Option<PathBuf>`.
  - tauri-bundler 2.10.4, crates/tauri-bundler/src/bundle/linux/rpm.rs :161-163: `if let Some(script_path) =
    &settings.rpm().pre_install_script {` … `builder.pre_install_script(script);`.
  - There is no pretrans field, and %pre is the right slot anyway: %pretrans is "a very special and a dangerous slot, and is
    best avoided", in the manual's own words.
- The worker passes its run id to the scriptlet in the environment, as `COTAL_PACKAGE_UPDATE_RUN=<run id>` on the `rpm -F`
  command line.
- %pre, which is new (installers/command-line/linux-preinst), has three cases:
  - The variable is unset. That is every install the worker does not run, such as an administrator's own `dnf upgrade` or
    `rpm -U`. It exits 0 and changes nothing.
  - The variable is set. It runs `/bin/sh /usr/lib/Cotal/package-update-pre-invoke "$COTAL_PACKAGE_UPDATE_RUN"`, the deb
    hook as it is. The hook moves last-install.new into place and refuses unless last-install names this run.
  - That hook fails. %pre exits non-zero, and rpm installs nothing of cotal.
- The hook file is the one the deb slice already ships in both packages. One file and one rule now cover both packages,
  which is the reason you gave for shipping it in the rpm.
- after_apt's table then applies unchanged, with `rpm -F` in place of apt-get. The only differences are the lock line to
  match, `can't create transaction lock on … (Resource temporarily unavailable)`, and rpm's exit codes, which the lab
  measures.

Open facts, all of them measured by the lab below. None is assumed:

- (F1) Does rpm pass the caller's environment to %pre? The manual's ENVIRONMENT section lists only `RPM_INSTALL_PREFIX*`
  as set by rpm. Whether the rest is inherited or cleared is not stated. [inferred: inherited; row R3]
- (F2) Which package's %pre runs? The %pre of the new package runs. It is the N+1 file, so the first worker that sets the
  variable installs a package that already has the %pre. A worker that does not set it (an older N) gets a no-op %pre and
  today's order. [inferred from the manual's "of new"; row R5]
- (F3) Does a %pre exit of 1 leave cotal's files and rpmdb entry as they were? The manual says it "prevents the
  install/update of that package". [row R5]
- (F4) rpm's exit code for a refusal at the lock, and for a %pre refusal. [rows R0 and R5]

### 3c. Ordering and the readers

- busy and the row-3 rule (failed install at install with changed no) come from the deb slice 1. The rpm half needs no new
  word and no reader change.
- The worker's retry loop and %pre change only package-update and the packaging, so the rpm half is one slice after the deb
  slice 2.
- Its changeset needs no new user sentence. Slice 2's changeset already says "On Linux, an update now waits up to five
  minutes…", and that becomes true for rpm here.

## 4. Lab plan (Docker, network none, fedora pinned by tag; predictions are committed before the script)

Each row builds cotal N and N+1 rpms in the container with rpmbuild or the same tauri-free spec. The holder is a perl or
python3 process holding `fcntl(F_SETLK)` on the path `rpm -E '%{_rpmlock_path}'` prints (the same holder as the deb lab).
Every row runs with stdin from /dev/null and no terminal.

| Row | What | Predicted |
| --- | --- | --- |
| R0 | holder held, `rpm --nosignature -F N+1` | fails at once, exit code recorded as measured (not predicted), `can't create transaction lock on <path> (Resource temporarily unavailable)`, `rpm -q cotal` N, file list unchanged |
| R1 | the same under `script -qc` (a terminal) | `waiting for transaction lock on <path>`, then installs once the holder exits |
| R2 | `dnf5 -y install ./N+1` with the holder | fails at once, as #2998 says, with no wait |
| R3 | no holder; N+1's %pre writes `env` to a file, and rpm runs with `COTAL_PACKAGE_UPDATE_RUN=<id>` set | the variable is in the file (F1) |
| R4 | holder held; N+1's %pre touches a marker | the marker is absent: %pre never ran without the lock |
| R5 | no holder; N+1's %pre exits 1 | exit code recorded as measured (not predicted), and not 0; `rpm -q cotal` N, file list and rpmdb header unchanged (F3, F4) |
| R6 | the publishing %pre (the deb hook through linux-preinst) with no holder | last-install moves P to R, and cotal is N+1 |
| R7 | the publishing %pre with the holder held | last-install stays P, `.new` is present, and cotal is N |
| R8 | the retry loop, with the holder released at 25 s | installs on the fourth attempt (attempts at about 0, 10, 20 and 30 s), after about 30 s |
| R9 | a control with no holder and no variable (an administrator's own install) | %pre is a no-op, it installs, and last-install is untouched |

R3 and R5 decide 3b. If R3 shows that rpm clears the environment, this design changes to a run-file route: a file the
worker writes under its lock, holding the run id, which %pre reads in place of the variable. That route gets its own note,
with the root-ownership argument, before any code is written. The worker never carries both routes.

## 5. Open for you

- (a) The retry loop (my pick) or a terminal through `script` with one long bound. The loop keeps the install's own bound
  as it is.
- (b) The proof by %pre publishing the pointer (my pick, one rule with deb), or rpm's own `-vv` trace showing nothing
  after the lock line. The trace is rpm's code order, but it is still a parse of text.
- (c) Whether linux-preinst also goes into the deb. It is not needed there, because apt's Pre-Invoke already publishes, and
  a no-op preinst only adds surface. My pick: rpm only, with the hook file shared.
