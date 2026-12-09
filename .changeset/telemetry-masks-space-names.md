---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

Usage telemetry now sends a space this computer records as `<space>`. A hosted Manager's refusal for active seats is now sent as its seat count alone. Before, `cotal update` and `cotal daemon` failures about a hosted Manager sent its space name, and up to eight seat names, in the error text. The text shown on screen is unchanged.
