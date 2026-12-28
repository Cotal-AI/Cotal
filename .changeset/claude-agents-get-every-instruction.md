---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
"cotal-ai": patch
---

Claude Code agents with a terminal now get all of Cotal's instructions. Claude Code keeps only about 4,100 characters of what a tool server says, so the rules of an agent's Operating Model, its owner's limits and how to answer other agents were cut off. The tool server's text now fits and says how to answer first. For an agent that Cotal starts, the rest and its Operating Model's rules stand in the file that already carries its own instructions.
