---
"@cotal-ai/manager": patch
---

A workflow run keeps its `--timeout` when its Manager restarts. Before, a checkpoint, `ask` or turn first reached after
the restart waited up to an hour, whatever the run was started with. A Manager in another project folder that takes the
run over still applies the default of 1h.

A run whose record cannot be read no longer keeps a restarting Manager from taking back its other runs. It stays parked,
and the log names it with the reason.
