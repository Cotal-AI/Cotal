---
"@cotal-ai/connector-codex": minor
---

A running managed Codex agent's current conversation can now be forked into a new agent from the launch picker, on Linux and while the source is idle. The source seat answers the Manager's fork-source exchange with its rollout and every rollout it was forked from, up to 2 MiB in total. The new seat places them in its own private home, forks there and starts on the fork. A raw `resume` id is still refused. Verified on Codex 0.172.0 and 0.173.0.
