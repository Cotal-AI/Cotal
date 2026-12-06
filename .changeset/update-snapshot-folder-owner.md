---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

An update on Windows now makes its recovery snapshot folder owned by the account that runs it.

When the update is started from an elevated terminal, the folder it creates is owned by Administrators, and the next release then refuses it as a folder of another account. The update now gives the folder it has just created to its own account and stops if it cannot. It does not change the access list or any folder it did not create.
