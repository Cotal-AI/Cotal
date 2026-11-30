---
"@cotal-ai/connector-hermes": minor
---

A Hermes agent's owner can now switch the model and the reasoning effort it runs with `set-model`. The switch applies to the whole gateway, in every chat, from each chat's next turn. The variant is Hermes's reasoning effort, as at launch. The connector checks the effort against the efforts Hermes takes and the model against the provider's list, and refuses with nothing changed. It writes both to the managed profile, clears any `/model` or `/reasoning` a chat ran on its own, and answers with what Hermes resolves afterwards. An adopted profile is the operator's own and is not edited, so it still answers `unimplemented`.
