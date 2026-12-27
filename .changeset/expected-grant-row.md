---
"@cotal-ai/auth": patch
---

`grantManagedActor` and `grantActor` take the grant that the caller read earlier as an optional last argument, or `null` when it read none. The write then goes through only over exactly that state and otherwise throws `StoredGrantChanged`. Without the argument nothing changes.
