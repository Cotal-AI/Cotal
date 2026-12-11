---
"@cotal-ai/cli": patch
---

A chat or other command aimed at a local mesh no longer waits for your account's space catalog when you are signed in. When `--space`, the selected space or the current folder names a mesh registered on this computer by `cotal up` or `meshes add`, the command does not refresh catalogs or contact the sign-in service before it runs. A slow or unreachable sign-in service therefore no longer holds such commands back, and several started at once are no longer refused with "holds the space catalog sync". A space from a catalog, a name not registered yet, `--server` alone, `use`, `meshes`, `status` and `sync` still refresh first.
