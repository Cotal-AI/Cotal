---
"@cotal-ai/cli": patch
---

The archive check at the start of `cotal update --self` now reads and downloads the release's packages with up to four npm processes at once instead of three at a time and then six at a time in turn. Where the update also checks the release it is leaving, that check starts beside the target's and shares the same limit of four, instead of running after it. npm still verifies every archive's integrity, the same packages are checked, and the same refusals are reported.
