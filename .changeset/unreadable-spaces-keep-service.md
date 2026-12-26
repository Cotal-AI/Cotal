---
"cotal-ai": patch
---

The background service no longer ends when the folder of registered spaces can't be read while it runs. It refuses `status` with the folder's name, as before, and goes on with the spaces already registered here once the folder is back. An answer from Cotal Cloud that can't be applied because of this is no longer shown as "Cotal Cloud refused this computer".
