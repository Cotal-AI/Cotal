---
"cotal-ai": minor
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
"@cotal-ai/acp": minor
"@cotal-ai/linear": minor
"@cotal-ai/web": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-hermes": minor
"@cotal-ai/connector-jcode": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/pi": minor
"@cotal-ai/cmux": minor
"@cotal-ai/herdr": minor
"@cotal-ai/orca": minor
"@cotal-ai/tmux": minor
---

Cotal installs plugins with a `cotal` declaration without linking them to the CLI's copy of core.

Existing third-party plugins without a declaration keep their shared-peer links and self-registration.
First-party connector and runtime packages still register providers when another application imports them.
To opt into the factory contract, export a default registration factory and generate the declaration
with `cotal ext manifest`. ACP, Linear and the web dashboard ship with the CLI.
