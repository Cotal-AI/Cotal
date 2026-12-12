---
"cotal-ai": patch
---

The background service now activates a newer installed version when its ownership check at start was replaced by a request that arrived in the first seconds. Before, the service kept the answer of the replaced check for as long as it ran, reported "no verified native launch marker" for every newer version and stayed on the old one. The desktop app's read of its app list on load could cause this on macOS and Windows.
