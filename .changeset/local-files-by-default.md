---
"@cotal-ai/workspace": minor
"@cotal-ai/cli": minor
---

`cotal up` serves files in every authenticated space that it starts, without `--serve artifacts`. `cotal up --serve none` starts a space without them, and later starts keep that choice, also after `cotal down`. A space that already runs does not change until `cotal down` and `cotal up`. A repeated `cotal up` no longer ends an upload or a download while the running daemon serves files and answers: it leaves the file service as it is, and renews its credential once that is past half its life. No agent gets a new permission from this. When a space cannot serve files, because its nats-server is older than 2.12.6 or its folder holds no system signing seed, it starts as before and `cotal up` says why files are off.
