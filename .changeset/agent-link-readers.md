---
"@cotal-ai/auth": minor
---

ledgerAuthorizeConnect and ledgerAclResolver in @cotal-ai/auth take a link reader as a required second argument and return promises, so callers await them, and the auth callout accepts an optional link reader that admits a linked agent's bearer only while its link holds.

The reader reads the link from the space's authority store on every check, at the connect and again at the mint. A callout with no reader refuses every bearer that carries a permanent agent ID, as before. A link that cannot be read is refused, and the callout's reply to the broker then says only "agent link could not be read". `NO_AGENT_LINKS` is a reader for a composition with no permanent agent links.
