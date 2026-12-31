---
"@cotal-ai/seat": patch
---

A custodian that stopped a seat retries the stop record at exit if the record was locked before the signal. It no longer classifies that stop as an unexpected exit.
