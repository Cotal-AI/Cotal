---
"@cotal-ai/connector-claude-code": patch
---

A structured Claude Code seat now loads the skill stack its persona names. Before, `stacks: [coding]` gave the coding skills to an interactive seat only, and a structured seat started without them and reported nothing. Launch a structured seat again to get them.
