---
"cotal-ai": patch
---

On a Mac, the Cotal app no longer registers its background service while it runs from a disk image or an App Translocation folder (a copy that will be gone later). The window says so and shows one Move to Applications button, which copies Cotal to Applications and reopens it there. On a new computer this happens when you sign in, before any space is chosen, so the copy in Applications opens at sign-in and you sign in again there. When it happens as you connect a space, the copy in Applications carries on connecting that space by itself. Only that move carries setup on: the app's own move offer, or `--relocated` passed by hand, reopens Cotal waiting for you. An existing copy in Applications is never replaced. If one is already there, the window offers to open it. An update found from such a copy uses the same sentence and the same button. Repair from such a copy stops nothing and never takes the background service over. It fixes any other step that needs it, then offers Move to Applications.

Only a new registration from the app is refused. A terminal install is never refused for where it is, and `cotal update --self`, `cotal daemon status` and repairs of a service that is already registered complete as before wherever Cotal is.

Repair, the app's move offer, Open at login and the updater now use one definition of a temporary copy: under App Translocation, or on a volume mounted read-only. Repair moves a service whatever its version only when the recorded copy is gone or is in one of those places. A copy in Downloads or on a writable external disk is an ordinary copy again: it sets up, updates in place, and Repair keeps the version check, so it never replaces a newer copy there.
