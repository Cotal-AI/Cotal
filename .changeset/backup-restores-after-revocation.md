---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

A full backup of an authenticated space can now be restored after recorded revocations of the same account. The root records revocations from `cotal auth revoke-credential` and from the files service taking over a registration when a space starts. It keeps the last 64 records per space. Restore reports how many records link the backup's trust to current trust. It refuses a backup that needs an older record or has an unrecorded step in that chain. A backup taken before a revocation that an earlier release did not record still cannot be restored. System-account rotation, account signing-key rotation, changes to sign-in trust or to the services the account imports, and a different space or account still block full restore. The backup fingerprint format is unchanged.
