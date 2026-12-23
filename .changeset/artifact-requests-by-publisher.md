---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
"cotal-ai": minor
---

The `artifacts` endpoint runs a command only for the member that published it, as the broker states it. Each space that serves files gets a second NATS account for the requests. Agents and their credentials do not change. A space that already serves files on a broker started by `cotal up` needs `cotal down`, then `cotal up --serve artifacts`, once after the update: until then files are not served, and everything else is. A standalone broker on the full account resolver takes the account while it runs. **A root that holds no system signing seed, as one created before 0.97 may, stops serving files: registering ends the credentials issued before, which it cannot do.** On a broker with one space, `cotal down`, then `cotal up --rotate-sys --serve artifacts` gives it one. Earlier full backups cannot be restored after that rotation, so take a new `cotal backup`. The broker has to be nats-server 2.12.6 or later. A host that writes the broker's configuration itself calls `requestAccountFor` and preloads the account it returns, and gives `bootstrapDaemonEndpoint` the system signing seed. An earlier release still serves the space, without this check.
