---
"@cotal-ai/auth": patch
---

Every root credential mint or reuse in a user-auth space now makes one extra read of the space's authority store, and agent links stay off. A lifecycle whose agent-link binding key holds a deletion marker, or whose authority store cannot be read, is refused before anything is issued.
