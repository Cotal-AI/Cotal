---
"cotal-ai": patch
---

The Linux desktop app checks whether a default terminal is available once per app session, rather than starting a terminal availability check on every status read. Opening an agent terminal checks again.
