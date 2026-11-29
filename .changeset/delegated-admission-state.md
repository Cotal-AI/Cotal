---
"@cotal-ai/auth": patch
---

Version 0.185.1 made `resolvePluginChannelState` required for `authorizeDelegatedUserIntentAdmission` and on `AuthServiceHandle`, so pass the method from the owning auth service when calling admission directly.
