---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal update --self` and `cotal update --check` on the Linux app package also work over SSH if you're an administrator of the computer. If your system still wants an administrator's password, the command asks for it in the terminal instead of stopping. Without a terminal, it gives the exact command to run.
