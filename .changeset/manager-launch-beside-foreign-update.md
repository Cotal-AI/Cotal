---
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

A Manager no longer refuses a local launch because another Cotal installation's update was interrupted. When two installations share a Cotal home and the interrupted update record and snapshot prove the other installation owns it, the Manager now loads the connector and runtime of a local launch as it already reserved the seat. Any other connector load, an update of the Manager's own installation, a live updater, and a record whose journal or snapshot is missing or disagrees still refuse with "an interrupted update needs restoration".
