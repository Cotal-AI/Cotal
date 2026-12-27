---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

Cotal can now sign in and connect to a space on a line where connecting takes more than 250 ms and IPv6 doesn't work. Node tried each address of a host for 250 ms only, so every request ended in "fetch failed" and every connection in "could not open a websocket" within about half a second. The same happened on a fast line when the computer was too busy to answer in that time. Each address now has one second, or less where Cotal only asks whether a server answers. A limit other than 250 ms, set with `--network-family-autoselection-attempt-timeout`, takes the place of that second.
