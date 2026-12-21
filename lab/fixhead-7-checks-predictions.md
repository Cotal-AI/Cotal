# Predictions for the item 7 repository checks run

Written before any run, for `lab/fixhead-7-checks.sh` against a read-only export of lane/linux-refresh-rpm-digest at
e9a09b894bf0bdb72c178d3ab88a36ad3206f588. The script pins build, check, refresh and rpm-digests.sh at that head and refuses
any other tree before starting a container.

The apt and rpm runs are fixhead-r2.sh's, which copy desktop.yml's step: the same commands, packages and read-only mount
of desktop/scripts at /scripts. desktop.yml names `debian:12`, a moving tag; the lab pins `debian:bookworm-20251229`, as
fixhead-r2 did. `fedora:44` is the same tag as desktop.yml's. The ubuntu cells are fixhead-r2's, unchanged.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `tally.txt`:
  - `check apt: exit=0 PASS lines=5`
  - `check rpm: exit=0 PASS lines=10 shared_rpm_digests=1`
  - `kept cells ubuntu: exit=0 PASS lines=7 RPM version 4.18.<n>`
- `rpm-pass-lines.txt`: 10 PASS lines and no FAIL line, in this order:
  1. an unsigned RPM is refused, and every signature check asks for the signature level;
  2. DNF refuses a repomd.xml beside the previous signature, and reads it once its own signature lands;
  3. a rebuild keeps the published package signed by the pinned key, and DNF installs it from the new metadata;
  4. a rebuild refuses a published package with other contents or another signer, and builds nothing;
  5. a pinned key file with a second key is refused before any package, which that key would otherwise let in;
  6. a published path that is missing or a file is refused, and an empty directory builds;
  7. new: build and refresh tell packages apart with one rpm_digests, which reads a real pair on this rpm;
  8. the subkey check refuses a two-key pinned file and a second secret primary;
  9. the package key is exactly one public key holding the signing subkey;
  10. the final line, rpm upgraded the fixture through its pinned repository and refused a separately signed repository.

Lines 3 and 4 and the ubuntu keep cells now reach the digests through rpm_digests, sourced from rpm-digests.sh. Before the
fix they used the build's own digests_of, which had the same body.

## What the new cell shows on fedora:44 (RPM 6)

- `check-rpm.log` holds the line `Cannot read the digests of not-a-package.rpm. Nothing was checked.`: grep -Fx prints
  it once.
- No `FAIL:` line.

## Risks I can name

- The new cell builds a second rpm with `rpmbuild`, as rpm_check does, into its own topdir. Fedora 44's rpmbuild also
  builds the debuginfo package for the existing fixture, and that has run green in CI, so I expect it to pass here too.
- If `rpm -qp` printed a parse error for the non-package file on stderr, the cell still passes: it checks only the exit
  and the refusal line, which the subshell writes after rpm's output.
