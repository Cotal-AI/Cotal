---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal watch --json` ends as soon as it has printed why it could not connect. It used to stay open when a websocket server accepted the connection and then sent nothing.
