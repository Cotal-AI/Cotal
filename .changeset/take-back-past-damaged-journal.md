---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"cotal-ai": patch
---

One damaged workflow journal no longer keeps a restarted manager from taking back the other runs. The manager reads each run's journal before it takes any run back. A run with a record missing before the last one, or with a record that is not a journal record in a format the manager knows, now stays parked and is named in the manager's log. Before, the first such journal ended the whole scan on every start, and none of the running workflows continued.
