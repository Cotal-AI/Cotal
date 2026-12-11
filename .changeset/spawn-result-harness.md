---
"@cotal-ai/connector-core": patch
---

The `cotal_spawn` result now names the harness the new agent runs on, such as `Started helper on #review (harness opencode, tmux)`, so the caller can confirm it got the harness it asked for, or see which one the manager chose when it asked for none. The manager already sent the harness in its spawn reply, as `agent`, and the tool dropped it. A spawn whose model pin could not be checked also names the harness, in its text and as `agent` in its structured result.
