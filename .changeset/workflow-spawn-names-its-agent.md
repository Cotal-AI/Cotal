---
"@cotal-ai/lang": minor
"@cotal-ai/runtime": minor
---

A workflow's `spawn` takes `agent`, the agent program of that one seat: `spawn("reviewer", { agent: "opencode" })`. It works with a saved persona and with an inline one, and it comes before the program a saved persona names. The manager checks the start as it checks one without `agent`, and a program it does not know refuses the spawn and starts nothing. A recorded run that never named `agent` resumes as before; changing `agent` on a resumed run is refused with L5001. A dry run shows the program a spawn names.
