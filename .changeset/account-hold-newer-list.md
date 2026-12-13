---
"cotal-ai": patch
---

The background service starts a space's Manager as soon as a newer list from Cotal Cloud shows the space ready, where a failed first attempt made it wait up to 30 seconds. It also tries again when the list gives the space another binding revision or registration. Signing out of one account leaves the wait for another account's space of the same name unchanged. A failed attempt to start the Manager leaves one line in the service log, and so does a start the broker refuses for the spawn scope.
