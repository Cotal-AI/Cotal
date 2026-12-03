---
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

Preserved startup keeps an unverified linked agent on hold without starting it or discarding its link. The manager reads permanent agent IDs only on version 3 transfer entries. Preservation still writes unlinked inventories.
