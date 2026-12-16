---
"@cotal-ai/connector-jcode": patch
---

Refuse Jcode launches with a clear Node.js version error before spawning the seat host when the runtime does not satisfy the connector's `>=22.13.0 <23 || >=23.4.0` requirement. `jcodeConnector.buildLaunch` now checks `process.versions.node` against the range declared in `package.json` up front instead of letting the spawned `dist/host.js` process fail at module link on `node:sqlite`.
