---
"cotal-ai": patch
---

A Manager restart no longer fails for good once its credential family is large. Every registration and gate repair saved every superseded holder, and every holder it had verified, in one repair cursor. With about 8,000 distinct holders on a broker with the default 1 MiB payload limit, a save no longer fit. The start then failed with "writing the repair cursor … is ambiguous", the gate stayed frozen, and every later start failed the same way, so the space had no Manager.

Every attempt now walks the whole family, revokes its active rows, runs the broker revocation step where it is composed, and verifies every holder before it reopens. The repair record keeps only the operation binding, the holder and key inventories as counts and digests, and whether the operation requires the broker revocation step, so its size does not depend on the family. A retried repair repeats the eviction sweeps of the attempt before it instead of skipping the holders that attempt verified, and `manager reconcile` reports `Already verified` as 0. A stored cursor from an earlier release is read for its operation and its broker-revocation requirement only; a record of an unknown version leaves the gate frozen.

A static Manager now prints its revocation and verified-eviction counts while it walks the family, as a remote Manager already did, so the background service no longer stops a long walk as a start without progress.
