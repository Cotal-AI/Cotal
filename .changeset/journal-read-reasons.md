---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
"cotal-ai": patch
---

A workflow run whose journal has lost a record is refused for that record in more cases. When a journal read has waited 20 seconds without a new record, it asks the broker whether anything is left. If nothing is, the refusal names the missing record instead of ending as a client timeout. A read also keeps its result when the removal of its own consumer gets no answer, and a read that failed keeps its own reason. When the journal does not arrive whole or in time while a run is being resumed, the attempt is reported as released and not as failed, because the program did not run in it.
