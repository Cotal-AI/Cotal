# RPM worker regression cells

Run the cells in a fresh Debian 12 container. Mount this test directory's parent at `/updater` and run `bash /updater/test/rpm-worker.sh`. The worker runs with stand-ins for its package tools and does not touch the container's package database. `measure-rpm.sh` separately measures the real tools in a fresh Fedora 44 container.

| Cell | Unchanged base | Expected change |
| --- | --- | --- |
| `busy` | `1/failed/install/maybe/b/a/` | `1/failed/busy/no/a/a/`. Both pointers stay on the earlier install. |
| `drift` | `1/failed/install/maybe/b/a/` | Same. A different installed package is not evidence that nothing changed. |
| `no-op` | `0/refused/unresolved/no/c/a/` | `1/failed/install/no/b/a/`. The same database instance does not commit an install. |
| `held` | `0/refused/unresolved/no/c/a/` | `0/refused/held/no/c/a/`. DNF refuses the reinstall before download. |
| `reinstall` | `0/refused/unresolved/no/c/a/` | `0/installed/null/yes/b/b/install,pointer,ended`. Both pointers and the ended record confirm the reinstall. |
| `ordered` | `0/installed/null/yes/b/b/install,ended,pointer` | The events end in `install,pointer,ended`. |
| `killed-before-end` | `137/installed/null/yes/b/b/install,ended,pointer`; `after crash: clear` | `137//null/maybe/b/b/install,pointer`; `after crash: paused`. |

The Rust cell `matching_pointers_wait_for_the_ended_install_record` fails on the unchanged reader at its first assertion: `failed` with no pause flag, where it expects `installing` with no pause flag. Its stopped and committed controls distinguish a pause from a completed install.

After the `reinstall` cell the pause query prints `clear`; on the unchanged base it prints `paused`. The `compatibility` control runs each worker mounted in `/historical-workers` to produce its own ordinary successful install and then queries the pause with the current worker. Both the base and current worker must print `clear` for each historical record. To cover the run record writer at introduction and at the base, export `desktop/src-tauri/installers/linux-update/package-update` from `615c787e0df` and the base into that mount. Add any distinct released worker the same way.

A pause query as `nobody` with matching pointers but a root-only run record must print `unreadable install record: exit=1 output=`. The pointer-only base query treats matching pointers as `clear`; the first worker with commit-record checking but without the read-error distinction reports `paused`.
