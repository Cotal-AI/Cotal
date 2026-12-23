---
"cotal-ai": patch
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-core": patch
---

`cotal stop`, `cotal input` and `cotal attach` answer correctly in three cases they got wrong. When the manager's answer to the name lookup is lost, the command now says the request was not sent and exits 2; `stop` and `input` exited 3, as if something might have happened. An agent that was renamed is found by the name the roster shows. With `--on <instance>`, the command takes the agent that manager runs, even when an agent elsewhere shows the same name.
