---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-hermes": minor
"@cotal-ai/connector-jcode": minor
"@cotal-ai/pi": minor
---

A persona can ask its harness to load a bundled stack of agent skills for its own launch.

An agent file takes a new `stacks:` list, and the one stack shipped today is `coding`: 17 skills for
tracing, designing, building, fixing, reviewing, migrating, releasing and handing over a change. The
launcher carries the list from the persona to the connector, and every relaunch path resolves it
again, so a seat keeps its stacks across restart, resume, wake and upgrade. An agent whose persona
names no stack gets none, whichever harness it runs on.

Each harness loads the stack through its own on-demand skill loading, which lists a skill's name and
description and reads its body only when the agent uses it: Claude Code takes a second plugin
directory, pi a skill directory, OpenCode the inline configuration's skill folders in the shape its
resolved line reads, Hermes the managed profile's external skill directories, and Jcode and Codex
links in the private home Cotal owns for the seat. Nothing is copied into a person's own skill
folders, no configuration of theirs is edited, nothing is installed machine-wide, no skill text
enters a prompt, a relaunch leaves no duplicate, and live sessions are not restarted. A harness that
cannot load the stack for a launch refuses the launch and names the harness and the stack, as Hermes
does for a launch pointed at a person's own profile. A Jcode or Codex seat's private home outlives
one launch, so a launch of that seat whose persona has dropped the stack removes the links the
earlier launch made.

The published binary ships the stack once through its workspace package. The Manager and direct CLI
launch resolve each name to that bundle before calling a connector, so built-in and later-installed
connectors receive the same absolute bundle root without looking for data beside their own bundle.

A manifest launch and an inline persona record carry no stacks: both are closed records with no
field for them. A `stacks` list in the prompt frontmatter of a new `cotal_persona` definition is saved
to the catalog and reaches a later spawn of that persona by name. A redefinition keeps the stored
list whatever its prompt says, as it keeps the stored grants, so a saved persona's stacks change
only in its file on the Manager's host.
