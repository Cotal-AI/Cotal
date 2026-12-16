---
"cotal-ai": patch
---

The machine daemon sends no workflow gate request to a hosted Manager on 0.206.0, which does not know that request, and does not mark such a Manager as stopping for it.
