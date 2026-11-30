---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-codex": minor
---

A Codex agent's approvals and sandbox can now be changed with `set-option`, but only to values its launch allows. A launch names the values in `fixedOptions`. The Manager keeps the map with the launch, writes it into the seat's launch material on every start, resume and restart, and refuses it on a runtime that starts seats elsewhere, or for a setting the connector does not enforce. A setting the launch does not name stays locked, and so does every setting on a seat launched without the map. A launch whose own approval policy or sandbox lies outside its allowed values is refused. If the attached terminal or another client of Codex writes a wider value, the seat writes the allowed value back and interrupts a turn that started outside the allowed values. That happens after Codex took the value, so Codex's managed requirements remain the real boundary. No launch command names `fixedOptions` yet.
