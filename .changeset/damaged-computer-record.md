---
"cotal-ai": patch
"@cotal-ai/workspace": patch
"@cotal-ai/auth": patch
---

When this computer's record for an account is damaged, `cotal daemon status` and the desktop app now say that signing out and in again solves it. A finished sign-out moves the record aside, and the next sign-in lists the computer as a new one with no space turned on. Signing out on this computer only leaves the record. Before, the account stayed unusable on this computer until somebody deleted the file by hand.
