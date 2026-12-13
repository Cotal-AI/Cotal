---
"@cotal-ai/manager": patch
---
A models read sent while the Manager is still starting waits for the start to finish, within the read's own deadline, and then answers with each application's models. When the start takes longer than that deadline, the read is refused with the same retry answer a spawn gets.
