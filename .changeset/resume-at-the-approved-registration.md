---
"@cotal-ai/cli": patch
---

A conversation keeps resuming at the address its approval was made at, even after this computer's registration for that space changes address. One rule now picks where a saved approval resumes: the current registration while its trust fingerprint matches, and otherwise the registration the approval recorded, taken only when those pins hash to the saved trust. A record saved without those pins rebuilds them from the discovery document at its own exchange address, over a pinned fetch, and accepts only the credential path they name. The approved address carries a resume and nothing else: a changed name or selection, and an approval made without a resume proof, are refused there as before, before anything is requested, written or replaced. The resume and the live check that describes a saved approval share the rule, so a restarted conversation and its connection status never disagree. An unconfirmable registration still refuses and keeps the saved identity.
