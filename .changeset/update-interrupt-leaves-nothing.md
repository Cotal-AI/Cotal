---
"cotal-ai": patch
"@cotal-ai/cli": patch
---
On Linux and macOS, interrupting `cotal update --self` while it checks the release archives no longer leaves an npm process and a `cotal-release-check` folder behind. Ctrl-C, a termination or a hangup during that check now stops the check's npm process groups, removes their private caches, and then ends the command as the signal would have, before any installed package is replaced.
