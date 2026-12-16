---
"@cotal-ai/pi": patch
---

Listing a pi's models with `cotal models --harness pi` leaves the default model saved in that pi's settings unchanged. The list asks pi only for its models, shows each provider and model once, reports an empty list as empty and a failed read as failed, and reads thinking levels with the function from that pi's own install. A pi older than 0.81.0 lists its models too. A pi installed by its own installer lists the thinking levels of the release its launcher selects, whether the pi on PATH is the launcher or a link to it.
