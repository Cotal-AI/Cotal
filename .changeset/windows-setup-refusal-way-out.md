---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Windows, Cotal refuses to stage or keep connector files in a folder that another account can write or replace. When the reason is a right in the folder's access list, the refusal now names the account that has it and says to take that right away. For a folder with no access list, it says to give the folder one. A link and a folder that another account owns are refused as before.
