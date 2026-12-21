---
"@cotal-ai/auth": patch
---

The auth package has pure reads that decide whether a person's membership admits a principal, whether an open policy change fences a principal's credential release, and whether a bound agent link is still pending. Each read takes values and returns an answer that names the failure a refusal prevents. The link authority exports firstIdentity so the pending-link read applies the same record test as the first-link fence. Nothing calls these reads yet, so no grant, credential or reply changes.
