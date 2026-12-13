---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
---

A newer endpoint can add optional fields to a reply without breaking callers built for an earlier revision. A command may list the earlier output digests it still honors in `toleratedOutputDigests`, and a request pinned to one gets the reply with the added fields removed, checked against the schema it pinned. Core checks each listed schema against the served one when it builds a cluster document, generates browser contracts or starts serving, and accepts only optional properties added to closed objects. Request digests still have to match. A `describe` answer now names each cluster's `urn` and `revision`, and a browser host that does not hold the described cluster uses its highest earlier revision of the same URN. The Manager authority gates accept a tolerated digest, and the plugin service host refuses a command that lists one.
