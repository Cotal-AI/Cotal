---
"@cotal-ai/pi": minor
---

A Pi agent's owner can now read and change whether Pi asks before tool calls, as the `ask-before-tools` setting with `options` and `set-option`. The change applies to the next tool call. Turning asking on is always allowed while the agent serves its prompt desk. Turning it off is allowed only when the launch's `fixedOptions` lists `false` for `ask-before-tools`, or when the agent was launched without asking and the owner turned asking on since. Otherwise the setting is locked. A launch whose `fixedOptions` does not allow its own starting value is refused.
