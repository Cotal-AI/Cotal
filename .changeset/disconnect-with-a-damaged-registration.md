---
"cotal-ai": patch
---

One damaged space registration no longer stops `cotal daemon service-disconnect` and Cotal Desktop from disconnecting the other spaces on a computer. This started in 0.225.0. Settings → Disconnect leaves out a space whose own registration is damaged, because Cotal can't tell which account it belongs to. Remove on Home still works for it.
