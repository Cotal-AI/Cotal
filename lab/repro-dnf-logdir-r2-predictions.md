# Predictions for the second run of the item 4 repro

Written before any run, for `lab/repro-dnf-logdir.sh` at its second version on lane/linux-worker-dnf-lab, against a
read-only export of main 364538489d1bd8ceda94d2dad8ea108f65bcc215. The first version's predictions stay in
`repro-dnf-logdir-predictions.md`.

## What the first run showed

`reproduced item4=yes control C=fail`:
- W wrote /var/log/dnf5.log (29105 bytes, root).
- C wrote scratch/dnf5.log (27144 bytes), and /var/log/dnf5.log appeared too (2060 bytes, root), its mtime 30 ms after
  W's.

## What dnf5's source says

I read the dnf5 source at tag 5.4.10.0, which packages.fedoraproject.org lists for Fedora 44. The run records the exact
version in `dnf5-version.txt`.

- `dnf5/main.cpp` `main()`: the first logger is a `MemoryBufferLogger`. Its first line is
  `--- DNF5 launched with arguments: "<cmdline>" ---`.
- After `base.load_config()` and `base.setup()`, main calls `create_rotating_file_logger(base, "dnf5.log")`. That opens
  `<logdir>/dnf5.log`, creating the directory, then swaps it in and writes the buffered lines to it. The only file
  written there is `dnf5.log`; I found no other log file name in dnf5 or libdnf5. librepo's messages go through the
  same logger (`GlibLogHandler`) and are not a separate file.
- `logdir` defaults to `/var/log` for euid 0 (`libdnf5/conf/config_main.cpp`, `OptionPath logdir{geteuid() == 0 ?
  "/var/log" : ...}`), and its docs say the same (`doc/dnf5.conf.5.rst`).
- `--setopt=logdir=...` is a global option, applied as the arguments are parsed, at the command-line priority. So it is
  in place before the log file opens.
- `--config=<file>`: `Base::load_config()` reads the drop-in folder, then the named file's `[main]`. That happens
  before the log file opens, so a `logdir` set there applies too.
- `--version` sets a flag, and main returns only after the swap, just before printing the version. So
  **`dnf5 --version` writes `<logdir>/dnf5.log`**, holding at least the launched line.
- The worker's rpm_dnf runs `"$resolved" --version` with no dnf_base, so it uses the default logdir, /var/log. That is
  the most likely source of the first run's 2060 bytes in C. The source names no early logger to redirect, because the
  early logger only holds lines in memory.

## Counts

- Script exit 0, with no SETUP FAILED line.
- `dnf5-version.txt` starts with `dnf5 version 5.4.` (5.4.10.0 expected).
- `tally.txt`:
  - `ran W=yes C=yes C2=yes C3=yes`
  - `writes /var/log W=yes C=yes C2=yes C3=no`
- `cases.txt`, one line per case:

| Case | /var/log first written after | /var/log/dnf5.log launches (--version) | scratch dnf5.log launches (--version) |
| --- | --- | --- | --- |
| W | version | 4 (1) | no scratch |
| C | version | 1 (1) | 3 (0) |
| C2 | version | 1 (1) | 3 (0) |
| C3 | none | 0 (0) | 4 (1) |

Every case: exit 0, decision `positive`, and downloaded 1. The only /var/log file is dnf5.log.

So the fix the issue names, `--setopt=logdir=$work` in dnf_base, leaves the `--version` call writing /var/log. The fix
needs the same option on rpm_dnf's `--version` call. C3 is that shape. C2 shows a config file works no differently from
`--setopt` for the calls that carry it.

## What the copies hold

`<case>.var-log.dnf5.log` and `<case>.scratch.dnf5.log` are dnf5's own log: timestamped lines at DEBUG and above. Each
run starts with the launched line naming its full command line, then configuration and repository loading (with
librepo's messages for the file:// repository), the solver's result, and `DNF5 finished`. They name the lab's paths and
the cotal package, and hold no secret: the repository is file:// with a lab key.

## Risks I can name

- If a fedora:44 image with a dnf5 other than 5.4.x is pulled, the source reading may not hold. The recorded version
  shows it.
- If dnf5 writes the launched line for `--version` somewhere other than dnf5.log, C and C2 would show /var/log written
  after `version` with 0 launches counted in the copy. The copy shows what it holds.
