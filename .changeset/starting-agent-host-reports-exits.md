---
"cotal-ai": patch
---

The background service now tells a space whose agent host keeps exiting while it starts apart from an ordinary start, and no longer reports that space as waiting for an approval that nobody can give. It reports how many times in a row the host exited at start, and the reason only when every one of those exits had it. The agent list says a host that is still starting is not running yet, instead of "could not read". The desktop app now says a space's agent host keeps stopping while it starts once that has happened twice in a row, with no Check again, and the agent list says its agents show once the space has started.
