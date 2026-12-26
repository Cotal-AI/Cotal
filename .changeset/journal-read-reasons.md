---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
"cotal-ai": patch
---

A workflow run whose journal has lost a record gets that as the reason in more cases. When a journal read has waited 20 seconds without a new record, it asks the broker what it has delivered. If at least one record arrived and none is outstanding, the read ends with an error about missing records, which names the first one where it can tell, and not with a client timeout. A read that failed keeps its own reason when its consumer cannot be removed afterwards. When the journal read of a resume, the one right before its activation, does not arrive whole or in time, the attempt is reported as released and not as failed, because nothing was written and the program did not run in it. Other reads of a resume report as before.
