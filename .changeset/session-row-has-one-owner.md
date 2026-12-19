---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/manager": minor
---

One owner for the session row, and an entry point for the authenticated close.

The serving manager writes a session row and three readers each derived their own credential ids
from its fields. Only one of them matched what the manager wrote, and that one owns close, revoke
and the expiry sweep, so the sweep collected no production session row at all: an expired session
kept its serving credential until that credential's own expiry.

Core now owns the row. It parses it under a closed schema, refuses one that names a credential id
the convention does not allow, and computes both credential keys itself, so a reader cannot
disagree with the writer about where a row's credentials live. All four readers take the parser.

The expiry sweep collects the serving half only, decides by reading the credential key rather than
by the id's spelling, and reports a row it cannot parse instead of acting on its fields. Its
serving-half revoke moves to the connection that already holds that key family; it adds no grant.

The SPEC 13.6 close gets the route it never had: one path on each face, the public face serving the
session holder against the bearer they already hold and the loopback face serving the operator
behind the capability it already requires. The holder's identity comes from the verified bearer,
never from the request body. There is no serving closer: the bearer it rested on does not prove the
serving instance, and the serving manager already closes its own rows. Every unsuccessful close
answers one refusal, so the route cannot be walked to learn which sessions exist or who holds them.
