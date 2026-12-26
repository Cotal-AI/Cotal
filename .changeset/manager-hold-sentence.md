---
"@cotal-ai/manager": patch
---

When an update or a move of Cotal stopped partway, the message for a refused new agent says what to do for each: after an update, run the Cotal installer again. After a move, run `cotal daemon repair` and apply the plan it shows. That plan finishes the move or puts the previous background service back.
