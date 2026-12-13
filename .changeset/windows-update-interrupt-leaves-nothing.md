---
"cotal-ai": patch
"@cotal-ai/cli": patch
---
On Windows, interrupting `cotal update --self` while it checks the release archives no longer leaves npm processes and a `cotal-release-check` folder behind. Ctrl-C or closing the console during that check now ends the npm processes it finds under cmd.exe and removes the check's private cache before the command ends, with exit status 1, before any installed package is replaced. Windows never sends a termination signal, and after a console close it gives the command only a few seconds, so the cleanup may not finish in that case.
