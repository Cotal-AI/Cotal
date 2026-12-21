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

- `dnf: dnf5 <x.y.z.w>`, printed before N is installed.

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

1. **No usable systemd or user manager in the Fedora container.** The prepare step exits non-zero before the proof runs,
   so the leg has no receipt. The step's own last line names the wait that failed: `the container's systemd did not
   start`, or `the user manager did not start`.
2. **DNF5 refuses the signed loopback repository.** The worker ends the run failed, and the receipt reads
   `run record: outcome failed, ...` and `receipt: phase failed, reason signature` (or `reason metadata`), with
   `package after: N` and `(b) ...: FAIL (...)`. That is a product finding to report with the receipt, not to fix in the
   proof.

A host where `dnf` is not DNF5 stops before N is installed, with `dnf: not DNF5`, `stopped at: check dnf`.
