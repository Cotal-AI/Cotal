---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

A full backup of an authenticated space now restores after later revocations of the same account, such as a Manager restart or `cotal auth revoke-credential`. Each revocation that re-signs the space's account records, on the root, the trust state it replaced and the one it wrote. A full restore whose fingerprint no longer matches accepts the backup when the backup's trust state leads through those records to the current one, and says how many revocations it skipped. A rotation of the system account or the account's signing key, a change of the user-auth provider's trust, another space or another account still refuses as before. So does a backup taken before a revocation made by an earlier release, which recorded nothing. The backup fingerprint itself is unchanged.
