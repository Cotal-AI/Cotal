---
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

`cotal models` no longer reports a failed read for an agent application that is not installed. An application whose program is not on the manager's PATH is listed with `supported: false` and the PATH reason in `unavailable`, adds no `MODEL_CATALOG_UNREADABLE` warning and does not make the read partial, so a computer with only some applications installed gets exit 0. When no application lists a catalog, the report ends with one sentence naming them. A logged-out or broken application, a program that moved on PATH and a PATH the manager could not read stay failed reads with exit 4, and `--harness` naming a missing application is still refused with exit 2.
