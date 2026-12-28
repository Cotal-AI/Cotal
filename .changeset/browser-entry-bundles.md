---
"@cotal-ai/core": patch
---

A page that imports `@cotal-ai/core/browser-control` bundles again with a tool that refuses Node modules, such as esbuild. Since 0.241.0 that entry also pulled in the Node transport.
