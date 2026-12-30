---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/tmux": patch
"@cotal-ai/herdr": patch
"@cotal-ai/orca": patch
"@cotal-ai/cmux": patch
---

A Manager that ends while it stops an agent in tmux, Herdr, Orca or cmux no longer leaves that agent's name taken for good. The next Manager sees whether the agent's program ended, ends it if the agent was stopped on purpose, and frees the name. Before, the program could go on in its terminal, and the name was free only after somebody deleted the agent's files by hand. A pane that you opened in the agent's tmux window stays open. An agent that an earlier version stopped still needs the manual steps, and so does every agent on Windows.
