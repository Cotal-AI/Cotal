---
"@cotal-ai/connector-hermes": minor
---

On Linux, a managed Hermes 0.19.0 seat can be forked while it runs. The seat serves the Manager's fork-source request with an export of its operator session, at most 2 MiB, read only while no operator turn runs and refused when one started during the read. The new seat checks the export against the approved revision, folder and session, and copies it into its own profile before its first turn.
