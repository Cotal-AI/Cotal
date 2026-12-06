---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Windows, `cotal update --self` no longer fails for good when a Cotal folder in your own profile was made from an elevated terminal.

Before, such a folder belonged to the Administrators group, the update stopped at it, rolled back, and told you to run the same command again. Now the update makes your account the owner of the folders it is about to use, when Administrators or SYSTEM own them and no other account can write to them, and prints a line for each one. It changes the owner only, never who can open the folder, and it never asks for elevation. If a folder belongs to another account, or another account can write to it, nothing is changed and the message says one of Cotal's folders belongs to another account on this computer. The folder check itself is unchanged.
