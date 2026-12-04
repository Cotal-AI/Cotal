---
"cotal-ai": patch
---

On Windows, `npm install -g cotal-ai` and `cotal update --self` no longer fail with "Cotal could not check for the installed Cotal app." on a busy computer. Before npm writes the `cotal` command, the package asks Windows PowerShell whether the Cotal app already provides it, and it gave PowerShell 5 seconds. On a computer that was busy, PowerShell took longer to start, the install failed, and an update put the previous release back. The limit is now 60 seconds.
