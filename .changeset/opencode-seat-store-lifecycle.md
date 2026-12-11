---
"@cotal-ai/core": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

An OpenCode agent's session database is now removed when the agent is stopped or retired, and a new agent with the same name no longer opens an earlier agent's database. Each agent keeps its database under `<workspace>/.cotal/seat-stores/<lifecycle>/`, which a restart, a wake or a resume of that agent reopens. The Manager removes the folder when it retires the agent, including a run-once helper that finished, a shutdown and a sleeping agent that is retired, and `cotal spawn` removes it when its foreground agent exits. Startup logs move to `<workspace>/.cotal/opencode-boot/<name>.<token>.log` and stay after the database is removed. Folders left under `.cotal/opencode/<name>/` by earlier versions are not removed. A launch with no lifecycle, such as an example that runs the launcher by hand, still keeps one database per name there.
