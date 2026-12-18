---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code conversation that joined with `cotal_connect` now serves the model switch, the model choices and the native controls that a conversation the Manager launched serves. Both build their command set in one place, so the two cannot drift apart again. Before this, a linked conversation took turns and interrupts but refused `set-model` as unimplemented and showed no native controls. Image turns on a linked conversation are still refused; that is a separate change.
