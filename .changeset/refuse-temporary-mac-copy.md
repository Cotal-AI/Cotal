---
"cotal-ai": patch
---

On a Mac, Cotal no longer registers its background service from a copy under App Translocation or on a disk image (a volume mounted read-only), because that service would stop working once the copy is gone. Setup instead shows one Move to Applications button. It copies Cotal to Applications, reopens it there, and setup carries on for the space you chose. Only that move carries setup on: the app's own move offer, or `--relocated` passed by hand, reopens Cotal waiting for you to choose Connect. An existing copy in Applications is never replaced, and each way the move can fail now says what happened and what to do. An update found from such a copy uses the same sentence and the same button.

Repair, the app's move offer, Open at login and the updater now use the same definition. Repair moves the service whatever its version only when the recorded copy is gone, under App Translocation or on a disk image. A copy in Downloads or on a writable external disk is an ordinary copy again: setup registers it, it updates in place, and Repair keeps the version check, so it never replaces a newer copy there.
