---
"@cotal-ai/manager": patch
---

After a restart of the broker, a Manager that holds the space's credentials creates the presence and membership stores again. Before, `cotal who` and `cotal send` failed and the state of every agent stayed unknown until somebody ran `cotal up`.
