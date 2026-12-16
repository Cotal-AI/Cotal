---
"cotal-ai": patch
---

The background service and the desktop bridge report update activation as closed state words. A frame's `generation.state` is one of preparing, switching, retry-pending, attempt-failed or worker-restarting and carries no raw diagnostic text. On Linux, the bridge reports not-confirmed when the versions differ and the host gave no state, and `serviceActivationPending` is reported separately on every platform. A failed-closed recovery stays attempt-failed until a restart, a reverted install clears the earlier failure, and a worker that only disconnected is not reported as worker-restarting.
