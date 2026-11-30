---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
---

An agent's owner can read and change its harness's session settings with `options` and `set-option`. Settings are read fresh from the harness every time; a write the harness has not answered shows as unsettled until it does, and model switches and setting writes take turns. No connector serves them yet; presence shows `options` and `setOption` flags when one does.
