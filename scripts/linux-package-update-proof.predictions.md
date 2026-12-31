# Linux package update proof: what each leg is expected to print

Written before the first dispatch that builds an `.rpm` with the updater. Each leg prints its receipt in
`package-update-evidence/receipt.md`. The lines below are the ones expected there. A line that differs on a run is a
finding: quote it, then read the leg's artifact before changing anything.

## Every leg

- `route <timer|cli|app>`
- `format <deb|rpm>`
- `package before: N`
- `updater files: present`
- `hook file: real=root:root 644 parents=root-only symlink=refused copy=root:root 644 writable_parent=refused control_removed=1`
  (both packages ship the install hook; only the deb install runs it)
- `package after: N+1`
- `run record: outcome installed, before N, after N+1, last installed this-run`
- `receipt: phase installed, reason none, from N, to N+1`
- `applied record: equal to the receipt`
- `(b) service and Manager on N+1 at every sampled read from first reached (<s> s) to final (300 s): PASS`
- `connector: NOT CLAIMED (the seat is a stand-in the live mover does not move)`
- `branch 2 (activation blocked): not observable from the log`

## rpm legs only

- `dnf: dnf5 <x.y.z.w>` on Fedora and `dnf: dnf-3 4.<20 or more>.<z>` on Enterprise Linux 10, printed before N is installed.

## timer

- `app: closed`
- `timer fired: yes; scheduled unit result: success`
- `(a) unattended first hop: PASS (system-timer)`
- The `(c)` line reads the same on rpm as on deb at the same head: nothing in it depends on the package format.

## cli and app

- `no polkit agent: administrator install refused, package N; switch off refused, setting unchanged`
- `(a2) administrator install with no polkit agent: refused, installs 0: PASS`
- `(a3) turning automatic updates off with no polkit agent: refused, setting unchanged: PASS`
- `user call: refused`
- `polkit rule: not exercised (no local active session on a hosted runner)`
- `(a) unattended first hop: NOT CLAIMED (root-stand-in-for-button)`
- `(c) continuity: NOT GRADED (no seat on this route)`

## Where an rpm leg stops when one of the two named risks holds

1. **No usable systemd or user manager in the container.** The prepare step exits non-zero before the proof runs,
   so the leg has no receipt. The step's own last line names the wait that failed: `the container's systemd did not
   start`, or `the user manager did not start`.
2. **DNF refuses the signed loopback repository.** The worker ends its run failed: `fail` (package-update :166-173) writes
   the receipt, then `runs/<id>.json` as failed. The proof does not read that run file. Its run-record line reads only the run
   that `last-installed.json` names (linux-package-update-proof.mjs :537-540), and only a verified install writes that
   pointer (package-update :479). So with no install succeeded, the line reads, word for word:
   `run record: outcome unread, before unread, after unread, last installed absent`.
   The receipt line is `receipt: phase <p>, reason <r>, from <f>, to <t>` (proof :560), with these values:
   - phase:
     - `failed`, from `fail` (:168);
     - `installing` when the run ended after `receipt installing` (:473) without reaching `fail`: killed, or refused as held at
       the second policy read (:405);
     - `unread` when no receipt was written, as for a refusal as held at the first policy read (:451).
   - reason:
     - `signature` when the failing command's output names NO_PUBKEY, BADSIG, signature, GPG or not signed (:204), and from
       :394, :395 and :417;
     - `locked` when it names a lock (:205);
     - otherwise the stage's own word: `network` for the repoquery (:279, :282) and the download (:474, :387); `metadata` at
       :285, :287, :390, :391, :398-399, :406 and :452, and before the install at :197;
     - `unsupported` at :270-271 and :420;
     - `install` at :411-413;
     - `none` when the phase is `installing` or `unread` (linux-package-update-grade.mjs receiptReasonWord, :14-18).
   - from:
     - `unread` when the run failed before :272 set it (at :417, :420 or :270-271);
     - `N` after :272.
   - to:
     - `unread` when the run failed before :286 set it, which includes a refusal of the repository's metadata at the
       repoquery (:282-285);
     - `N+1` after :286;
     - `other` when :286 set a candidate that is neither N nor N+1, which :287 then fails as metadata unless it is newer.

   The receipt then also reads `package after: N`, unless the run reached `rpm -F` (:412) and failed after it, when it
   reads what rpm left. The (b) line reads `(b) service and Manager on N+1 at every sampled read from first reached (never)
   to final (300 s): FAIL (package after: N)` while the service stays on N (linux-package-update-grade.mjs :627, :645-648).
   That is a product finding to report with the receipt, not to fix in the proof.

A host with another `dnf` stops before N is installed, with `dnf: not supported`, `stopped at: check dnf`.
