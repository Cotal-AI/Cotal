---
"@cotal-ai/auth": minor
---

Connections are refused if a plugin channel setting changes during admission. Retry with a fresh connection name after a switch that remains in effect. A connector seat refused on its first connect currently retries the same name until it is restarted; the release that enables switching fixes that loop. Web and Linear serving connections remain refused until their services restart.
