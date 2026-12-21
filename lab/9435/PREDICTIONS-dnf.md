# Predictions for the DNF rows, with the worker's own lookup first, written before the script change

The first run (fedora:44 and CentOS Stream 10, on cotal_app2's machine) held for the rpm rows: M6 and M7a change nothing, and M7b
changes INSTALLTIME, INSTALLTID and the file's inode, which settles M9. Every DNF row (M1-M5, M8, M8-tell) failed in setup with
`repomd.xml GPG signature verification error: Signing key not found`, and so did the W rows that call DNF. The cause: the rows ran
DNF without the worker's first call. That call is rpm_candidate's `-qy --refresh … repoquery`, whose `-y` imports the repository's
key into the run's scratch cache, and the worker's later calls reuse that cache.

## The change

- Each DNF row and each W row first runs the worker's own `rpm_candidate`, cut from package-update by name, with the worker's
  `run`, `version`, `installed_version` and `newer`. It runs in a fresh scratch folder of its own, as the worker's run does, and the
  row's DNF calls then use the same `dnf_base`, and so the same cache.
- The guard: the row is SETUP FAILED, and is never a measured row, unless rpm_candidate ends with `candidate` equal to the newest
  version the row published (1.2.3 for {1.2.3} and {1.2.2, 1.2.3}, and 1.2.4 for {1.2.4}).
- The W rows then set `target` back to 1.2.3, the installed version, which is the question they ask. rpm_candidate sets `target` to
  the newest published, which is 1.2.4 in W5's state.
- CentOS Stream 10: the worker refuses its DNF (`rpm_dnf` returns 1), so no DNF or W-decision row applies. Each reads
  `not-applicable`, and only the refusal is recorded. The rpm-only rows (M6, M7a, M7b, W6, W7) still run there.

## Predicted, fedora:44

| Row | Predicted |
|---|---|
| setup | every DNF row and every W row passes the guard; no SETUP FAILED |
| M1 | `upgrade cotal-1.2.3`: `Nothing to do.`, exit 0 |
| M2 | `reinstall cotal-1.2.3`: a `Reinstalling:` transaction listing cotal 1.2.3, `Operation aborted by the user.`, exit 1 |
| M3-reinstall | a lock on 1.2.3: the same as M2 |
| M3-upgrade | `Nothing to do.`, exit 0 |
| M4-reinstall | a lock on 1.2.2: `Packages for argument 'cotal-1.2.3' installed, but not available.`, exit 1 |
| M4-upgrade | not M2's transaction; exit 0 or 1, recorded as it comes |
| M5-reinstall | `excludepkgs=cotal`: names cotal-1.2.3 as matching only excluded packages, exit 1 |
| M5-upgrade | the same wording, exit 1 |
| M8-reinstall | the repository holds 1.2.4 only: M4's wording, `installed, but not available`, exit 1 |
| M8-upgrade | no transaction for 1.2.3, exit 1 |
| M8-tell-M4state | the worker's repoquery (with disable_excludes) for cotal-1.2.3 prints `1.2.3`, exit 0 |
| M8-tell-M8state | the same query prints nothing, exit 0 |
| W1 (M1's state) | rpm_decision `unknown` |
| W2 (M3's state) | `unknown` |
| W3 (M4's state) | `unknown` (the held grep does not match `installed, but not available`) |
| W4 (M5's state) | `held` (`matches only excluded packages` contains `only excluded packages`, exit 1, no transaction row) |
| W5 (M8's state) | `unknown` |

M6, M7a, M7b, W6 and W7 are as PREDICTIONS.md has them, and as the first run measured.

## Predicted, CentOS Stream 10

- `worker_picks=none (rpm_dnf returned 1)`.
- Every DNF row and W1-W5 read `not-applicable`.
- M6, M7a, M7b, W6 and W7: as on fedora:44.
