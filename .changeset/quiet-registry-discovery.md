---
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
"@cotal-ai/registry": patch
---

Prepare registry hosts to honor a recorded discovery Stop in spaces without policy. The read side uses only receipts for the current space birth and refuses listings when the decision cannot be read. The shipped deployment does not yet read or write discovery receipts.
