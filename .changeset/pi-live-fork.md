---
"@cotal-ai/pi": minor
---

Pi live forks. On Linux, a running managed Pi agent on an installed Pi 0.84.3 or 1.7.0 package can be forked into a new agent through the Manager's live fork source. While Pi is idle, the seat gives its current session file, 2 MiB at most and only for the directory it was launched in. The new agent forks a private copy of those exact bytes with `pi --fork`. The source session is left unchanged and keeps running.
