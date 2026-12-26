---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"cotal-ai": patch
---

One damaged workflow journal no longer keeps a restarted manager from taking back the other runs. A run whose journal has lost a record, or holds one this version cannot read, stays parked and is named in the manager's log. Before, the manager's scan ended at that journal on every start, and none of the running workflows continued.
