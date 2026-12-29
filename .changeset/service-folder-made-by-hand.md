---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Linux, Cotal can now be set up also when somebody made `~/.config/systemd/user` by hand on a system such as Ubuntu, where a new folder can be written by the account's own private group. The set-up refused such a folder and named no way out. A folder that a shared group or everybody can write is refused as before.
