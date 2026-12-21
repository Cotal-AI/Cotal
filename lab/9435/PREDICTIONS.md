# Predictions for the RPM reinstall lab, written before any run

Main a8b87b0d34. The lab builds a throwaway signing key and the packages cotal 1.2.2, 1.2.3 and 1.2.4. Each package is rpmsign'd and
published through createrepo_c, with the repomd.xml detached-signed, the way `desktop/scripts/build-linux-repository.sh` does it.
The source file has the product's form (`desktop/scripts/prepare-linux-repository.mjs`):
`[cotal-desktop] enabled=0 gpgcheck=1 repo_gpgcheck=1 gpgkey=file://… includepkgs=cotal skip_if_unavailable=0`, with a file://
baseurl.

The key is imported into the system RPM database, so every `rpm` call below verifies signatures. The M rows use no `--nosignature`.
The rows that run the worker's own code (W rows) run it as shipped, so its install line keeps the `--nosignature` it has.

Every dnf call uses the worker's own options (`rpm_candidate`): reposdir, cachedir, system_cachedir and logdir in a scratch folder,
`plugins=0`, `--repo=cotal-desktop`. Every call runs under `env -u LANGUAGE -u LANG LC_ALL=C`. cotal 1.2.3 is installed before
each row. Unless a row says otherwise, the repository carries 1.2.3.

## Which DNF the worker picks

| Image | `readlink -f $(command -v dnf)` | `rpm_dnf` (cut from package-update) |
|---|---|---|
| fedora:44 | `/usr/bin/dnf5` | passes; `dnf5 version 5.x.y.z` |
| CentOS Stream 10 | `/usr/bin/dnf-3` | returns 1, so the worker ends `failed unsupported` before any lookup (W51's rule) |

So on CentOS Stream 10 the reinstall path is never reached. Its M rows are measured only for the record, with dnf-3, and no design
rests on them. This contradicts the brief's "the worker supports both": the code supports DNF5 only.

## The M rows (fedora:44, under signature)

| Row | State | Command | Predicted |
|---|---|---|---|
| M1 | none | `dnf --assumeno upgrade cotal-1.2.3` | `Nothing to do.`, exit 0 |
| M2 | none | `dnf --assumeno reinstall cotal-1.2.3` | a `Reinstalling:` transaction listing cotal 1.2.3, `Operation aborted by the user.`, exit 1 |
| M3 | versionlock on 1.2.3 | the M2 command | the same as M2 |
| M4 | versionlock on 1.2.2 | the M2 command | `Packages for argument 'cotal-1.2.3' installed, but not available.`, exit 1 |
| M5 | `excludepkgs=cotal` in /etc/dnf/dnf.conf | the M2 command | names cotal-1.2.3 as matching only excluded packages, exit 1 |
| M6 | none | `rpm -F cotal-1.2.3.rpm` | exit 0; INSTALLTIME unchanged (a no-op) |
| M7a | none | `rpm -F --replacepkgs cotal-1.2.3.rpm` | exit 0; INSTALLTIME unchanged (a no-op) |
| M7b | none | `rpm -U --replacepkgs cotal-1.2.3.rpm` | exit 0; INSTALLTIME changes (a reinstall) |

M5 is also run as `upgrade`, and M3, M4 and M8 as `upgrade` and as `reinstall`, so each row's wording is recorded for both.

## Discriminators

| Row | State | Predicted |
|---|---|---|
| M8 | no lock; the repository carries 1.2.4 only, not the installed 1.2.3 | `reinstall cotal-1.2.3` prints M4's wording, `installed, but not available`, exit 1. So that wording alone cannot be read as a hold. |
| M8-tell | M4's and M8's states | `repoquery --available --setopt=disable_excludes='*' cotal-1.2.3` lists 1.2.3 in M4 (the repository carries it; a lock keeps it out) and nothing in M8. In the worker's reinstall path, target == installed comes from that same query, so the repository carries the target and the M8 state cannot arise there. The wording then means a lock or an exclude, unless the metadata changed between the two calls. |
| M9 | after M7b | INSTALLTIME changes, INSTALLTID changes, and the package file's inode (`/usr/share/cotal-repo-test/version`) changes |
| M9-noop | after M6 and after M7a | none of INSTALLTIME, INSTALLTID or the inode changes |

## The worker's own code (W rows), cut from package-update by name

`rpm_decision` is run with the worker's variables (`dnf`, `dnf_base`, `arch`, `work`, and `target` = 1.2.3 = installed) in each
state. The install line (`rpm --nosignature -F` and its `--test` line) is run on the 1.2.3 file, as shipped.

| Row | State | Predicted word or result |
|---|---|---|
| W1 | M1 (none) | `unknown` (exit 0 and no transaction row) |
| W2 | M3 (lock on 1.2.3) | `unknown` |
| W3 | M4 (lock on 1.2.2) | `unknown` (exit 1, no transaction row, and the held grep does not match `installed, but not available`) |
| W4 | M5 (excludepkgs) | `held`, if `upgrade` prints M5's `only excluded packages`; otherwise `unknown` |
| W5 | M8 (repository lacks 1.2.3) | `unknown` |
| W6 | install `--test` line | exit 0 |
| W7 | install line | exit 0, INSTALLTIME unchanged: a silent no-op, after which `installed_version == target` holds, so the worker would record `installed` with nothing reinstalled |

W7 is why the design needs a proof that a same-version no-op cannot pass.
