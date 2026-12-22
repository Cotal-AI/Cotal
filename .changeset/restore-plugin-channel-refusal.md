---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

Say why a restore is refused over plugin channels. This covers a backup carrying plugin history, on a space with authentication a preserved store with plugin channels switched on, and a restored store whose server record is on or whose client record is not absent or off. All answer `UNSUPPORTED`. This includes a full restore that was accepted before: one whose restored server record is not on while its client record is on, malformed or deleted is now refused, with reason `plugin-channels-restore-artifact`. `@cotal-ai/core` now exports `readPluginChannelRouteProjection`.
