---
"@cotal-ai/workspace": minor
"@cotal-ai/delivery": minor
---

`cotal deliver --spaces` serves endpoints per space. The space manifest may now be version 2, one object
per space, `{"space": "<s>", "serve": ["artifacts"]}`, where `serve` is that lane's `--serve`. A version 1
manifest (a list of space names) still serves no endpoint, and the host reads both through one parser,
so a writer can move a running host from one to the other. A changed `serve` reopens that space's lane
alone, and an unknown endpoint name or an artifact store that refuses refuses that lane alone.
`SpaceSettings.version1` gives a settings host the settings every space gets from a version 1 manifest;
a host without it stays version 2 only, as the auth service host does.
