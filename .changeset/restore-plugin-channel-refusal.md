---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

Say why a restore is refused over plugin channels. This covers a backup carrying plugin history, on a space with authentication a preserved store with plugin channels switched on, and a restored store whose server record is on or whose client record is not absent or off. All answer `UNSUPPORTED`. `@cotal-ai/core` now exports `readPluginChannelRouteProjection`.
