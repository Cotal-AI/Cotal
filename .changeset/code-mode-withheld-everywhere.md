---
"@cotal-ai/connector-opencode": patch
---

Every `cotal_*` tool the OpenCode connector registers is withheld from Code Mode, on all three
registration paths.

OpenCode's Code Mode tool, `execute`, runs JavaScript that calls other tools, and whatever it calls
becomes part of `execute`'s own payload. The withholding that keeps Cotal tool results out of
stored payloads is keyed on the tool's name, so a Cotal tool reached through `execute` is stored
under a name the withholding does not match, and its result is kept. `options.codemode: false` is
how a tool is kept out of the catalog `execute` can reach.

The connector registers these tools in three places. Only the shared plugin set the option. The
native plugin, which is the path a managed seat launches, and the personal in-process gateway both
omitted it. All three now take one shared constant, so a fourth registration site cannot quietly
disagree with the other three.
