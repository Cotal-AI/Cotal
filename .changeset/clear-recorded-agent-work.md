---
"@cotal-ai/manager": patch
"@cotal-ai/seat": patch
"@cotal-ai/workspace": patch
---

A stopped agent can be started again in the same conversation without restarting the computer. Each run of an agent gets a systemd scope on Linux, a launchd job on macOS or a job object on Windows of its own. Before the agent starts again, the Manager ends what earlier runs left there and checks that nothing is left. If it cannot check, the agent stays stopped and the refusal says what is missing. Work handed to another service on the computer may still be running.
