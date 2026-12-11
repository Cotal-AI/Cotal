---
"@cotal-ai/connector-core": patch
---

A running agent now reports the version of the connector it runs. `cotal_connection_status` returns it as `connectorVersion`, and the authenticated control socket answers a new `version` op. Both read the release stamped into the build through one function, `connectorVersion()`, so a controller can read which release a running agent loaded. The presence card does not carry the version.
