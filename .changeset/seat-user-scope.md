---
"@cotal-ai/seat": minor
---

A seat launched from inside a systemd user service now runs in a scope of its own, so stopping that service, such as a hosted Manager's unit, no longer ends the agent. The launcher starts the custodian through `systemd-run --user --scope` as `cotal-seat-<seat id>.scope` and writes the scope name to the seat record. The launch is refused before any process starts when the user manager does not answer, and a scope that cannot be created fails the launch; there is no fallback to an unscoped custodian. A launch from anywhere else, such as a terminal or a system service, is unchanged. A reap that proves the seat's processes gone but still finds its scope loaded stops the scope and keeps the record.
