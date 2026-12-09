---
"@cotal-ai/cli": patch
---

On Linux, `cotal update` could refuse when a leftover agent host of another Cotal home was still running after its home and launch folders were deleted; it now continues once it observes that the host holds nothing the update writes, and it says why when a loader or module path stops it from telling.
