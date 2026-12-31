# Linux RPM updater support predictions

The app's existing prerequisite checks run first. The worker's direct `supported` mode answers the DNF question only. It never starts an update, and the CLI still uses the normal updater unit.

| Setup input | Setup view | Worker asked |
| --- | --- | --- |
| RPM, exit 69 | unsupported / no-dnf | once |
| RPM, exit 0 | supported | once |
| RPM, exit 1, exit 2, exit 124, or no exit status | supported as before, one case per answer | once each |
| Debian, a probe would return 69 | supported | never |
| Image-based RPM, a probe would return 69 | unsupported / image-based | never |

Eight Rust decision cases, six worker calls. If the state folder is missing, the usual setup-incomplete view still applies unless support is explicitly denied. A clear answer is reused across snapshots and requests in the same process, including concurrent callers. An unknown answer allows another attempt.

In disposable containers the new mode, run without privileges, exits 69 on AlmaLinux 9 (DNF 4.14) and 0 on Fedora 44 (DNF5) and AlmaLinux 10 (DNF 4.20). With the old worker it exits 2 and the app keeps its existing behavior. The setup reader sees those three answers as unsupported, supported, and supported as before. Root and systemd invocations exit 2 without making a scratch directory. The state directory, system logs, user home and temporary directory have no files added or changed by the probe on either clear exit or when it receives TERM during the DNF report. A privileged check records failed/unsupported whether the shared DNF check gives 69 or a command failure. The direct-mode controls do not need polkit or a live update repository.
