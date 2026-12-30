---
"@cotal-ai/core": patch
---

An agent in tmux whose program ended no longer counts as running because tmux hasn't collected that program yet. tmux 3.4, which Ubuntu 24.04 ships, sometimes leaves an ended program listed until another program of the same tmux server ends. Until now the agent's private launch files stayed on disk that long, and the next Manager kept the agent's name because it couldn't prove that the agent was gone.
