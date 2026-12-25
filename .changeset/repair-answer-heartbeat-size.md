---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

A computer that hosts about a hundred spaces for one account keeps following that account after a Repair request. Before, a long Repair answer could make the computer's report to the account too large to send, and the computer then stopped reading the account's spaces, also after a restart. Now it leaves the answer out and says so in its log.
