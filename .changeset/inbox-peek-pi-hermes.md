---
"@cotal-ai/pi": patch
"@cotal-ai/connector-hermes": patch
---

`cotal_inbox` of a Pi or Hermes agent that Cotal runs now takes `peek`, as on the other connectors. A peek shows the messages that wait for automatic delivery and clears nothing. The tool's reply told the agent to peek, but these two connectors offered no such argument, so an agent could not read a waiting message during a long turn.
