---
"cotal-ai": patch
---

The background service now tells a machine status service that is registering apart from one that waits for the space owner. The account row's `machineService` and `cotal daemon service-status` reported `approval-pending` for both, so a computer the owner had already approved was described as still waiting for approval. The approved case now reads `registering`, and `approval-pending` keeps its owner-decision meaning. Nothing that is registered, approved or granted changes. A reader that does not know `registering` ignores it or treats it as a passing state, and `service-status` reports it as `LIFECYCLE_BLOCKED` with the native code `REGISTERING`.
