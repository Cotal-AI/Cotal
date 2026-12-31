---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/core": patch
---

Cotal can read what a service says about itself: one optional line on its registration. The approval report shows it as a quotation, `cotal endpoint list --live` shows it with the service's name, and `cotal_endpoints` returns and searches it when the registry lists it. `cotal service-endpoint approve` decides a proposal that carries one only with the new `--description-read <code>`. Without the right code it shows the text and its code, and decides nothing. A text that breaks the rule is never shown. No service sends a description yet, and a new registration that carries one is refused. Run this release on every host of a space before the one that sends it.
