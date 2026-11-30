---
"@cotal-ai/connector-opencode": minor
"@cotal-ai/connector-core": patch
---

An OpenCode 2.x agent serves `options` and `set-option`: its owner can switch it between default and plan mode from the next turn. Plan mode is a copy of the launch's `cotal` agent with a plan instruction and with edit and bash denied, so it only takes tools away. A mode picked in the attached terminal shows on the next read. `@cotal-ai/connector-core` exports `OptionLane` and `optionFlags` for connectors that test their settings against the lane.
