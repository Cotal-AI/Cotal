---
"@cotal-ai/cli": patch
---

Updating the built-in connectors now verifies them side by side, which took about 8 seconds off a seven-connector update on a Linux test machine. Each verifier still imports its own package in its own process; the parent now checks every returned entry against the package it staged, runs the name and alias collision checks over the whole set in request order, and writes the extensions manifest once.
