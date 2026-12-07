---
"@cotal-ai/cli": minor
---

`cotal artifacts store` shows where a space's artifacts are stored: the binding, a direct store's
settings when it is installed, its last bind proof, material kept from an earlier binding, and what
the delivery daemon reports. `cotal artifacts store unbind` moves the space back to the default store,
and refuses while the store being left holds live artifacts or while nothing can say what it holds.
