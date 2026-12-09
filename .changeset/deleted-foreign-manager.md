---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Linux, `cotal update` could refuse when an agent host from another Cotal home was still running after its launch folder was deleted; it now continues once it verifies the host uses separate state.
