---
"@cotal-ai/cli": minor
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
"@cotal-ai/artifact-store-s3": minor
---

`cotal artifacts store` shows and changes where a space's artifacts are stored. `bind s3` proves the
bucket with the store's own bind proof before it writes anything, takes the keys from a private
file or stdin and never prints one, and records the proof; `unbind` goes back to `jetstream`; `show`
reports the binding, each role's key, the last bind proof and the daemon's state. A space leaves a
store only once nothing there is live, and the delivery daemon refuses at start a binding that would
make live artifacts unreachable, naming the command that fixes it. Leaving an empty store removes its
index rows and keeps its bytes for the operator to remove.
