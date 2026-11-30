---
"@cotal-ai/connector-core": patch
---

Settings serving is tightened to what the revision 10 contract says:
- A refused second serve no longer replaces the first serve's connector.
- A read or write still waiting when the endpoint stops, or when the connector stops serving settings, is refused and never reaches the harness.
- The presence settings counter appears and goes with the `options` flag.
- A reply's `seq` names exactly the list it carries, also across a re-serve.
- An unsettled write stays visible when its setting changes type.
- A connector read that supplies `unlisted` is refused as a contract break.
- A confirmed write whose read-back is malformed answers `executed`.
- A model switch the harness never answers holds the shared settings lane for at most 10 s.
