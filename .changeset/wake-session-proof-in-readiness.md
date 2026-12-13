---
"@cotal-ai/manager": patch
---

Waking a sleeping agent on a slow computer no longer fails when its session takes more than 15 seconds to start. The wake now gives the agent until the end of its start time, or 15 seconds after it joins if that is later, to confirm its session. An agent that joins but never confirms its session is reported when that time ends: about 30 seconds after the wake for Claude Code and Pi, 35 for Codex and 125 for OpenCode, where it was about 17.
