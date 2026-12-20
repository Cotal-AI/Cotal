---
"cotal-ai": patch
---

`cotal update` run right after a package manager installed a newer Cotal now waits for the background
service to finish moving itself to that version, instead of stopping on the service's refusal. The
running service activates a newly installed version on its own, and while it switches its worker it
answers every request that would change something with `the daemon worker is changing or unavailable;
the request was not started`. One shared wait now covers every update-path request to the service: it
prints `machine daemon: waiting for the background service to finish switching versions` once, repeats
the request, which the refusal says was never started, and after 120 seconds reports that the service
is still switching, with what its status says about the pending generation and `cotal daemon status`
as the next step. The rollback fence keeps its own thirty-second deadline. Every other refusal,
including a held seat and an activation already in progress, behaves as before.
