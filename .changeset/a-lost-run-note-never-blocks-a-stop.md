---
"@cotal-ai/seat": patch
---

A Manager that restarts keeps control of a running agent when the file that notes how the agent's run ended is missing or damaged. In 0.254.0 and 0.255.0 such an agent was still listed, but its terminal did not open, a stop that keeps the conversation could not end it, and it ended by itself ten minutes later. A readable note that asks for a stop still ends the agent.
