---
"@cotal-ai/manager": patch
---

The terminal panes of the Manager's browser console connect again after `cotal up --host <address>`, also from another computer. The page always dialed `127.0.0.1`, where the broker's websocket does not listen with such a host. It now dials the host the page was opened at. The console key is still required, and without `--host` the console stays reachable only on this computer.
