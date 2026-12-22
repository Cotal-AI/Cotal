---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

Say why a restore is refused over plugin channels. This covers a backup carrying plugin history, a preserved store with plugin channels switched on, and a restored store whose two switch records do not both read as off. All answer `UNSUPPORTED`. `@cotal-ai/core` now exports `readPluginChannelRouteProjection`.
