---
"@cotal-ai/cli": patch
---

On Linux and macOS, a `cotal update` that runs its reconcile pass repairs a folder an earlier release
left with a gone stack delivery member and a live plain delivery daemon. In that state bare `cotal
status` read the responder as gone while `cotal status --components` read it serving, and both
`cotal up` and `cotal down` refused. The update stops the plain daemon and starts the stack's own
delivery member again through the service controller.

The step prints `✓ repaired the delivery record of <space> (pid <pid>)` when the repair succeeds,
with the PID omitted when the start recorded none. A failed attempt prints ``! the delivery record
of <space> was not repaired: <reason>. <delivery-state> To repair it yourself, stop the delivery
daemon and run `cotal up`.`` The delivery state is `A delivery daemon runs.` or `No delivery daemon
runs.`, and it does not say whether the running daemon is the plain one or the stack's member. If
another whole-stack operation holds the root's lock, it prints ``! the delivery record of <space>
was not repaired: <reason>. No delivery daemon was stopped. To repair it yourself, stop the delivery
daemon and run `cotal up`.``

Any other state is left as it was and this step says nothing about it. `cotal up` or `cotal down` in
that folder reports what is wrong there. The repair never changes the update's outcome or exit code.

Two paths return before that pass and therefore run no repair. Windows returns before it, and the
cut that made this state has always sat below that return, so no version ran the cut on Windows and
no folder there holds the state. A `cotal update --self` that finds no newer version and has
nothing to reconcile returns before it as well, and a run that says `No connector reconciliation
was run.` ran no repair either. An update that reaches the pass and brings its extensions current
runs the repair. That includes a `cotal update --self` with something to reconcile and the
background auto-update, which can therefore stop a plain delivery daemon and start the stack's
delivery member in a split folder.

The repair holds the root's whole-stack lock while it stops the daemon and starts the member, so it
never interleaves with `cotal up`, `cotal down` or a restore on the same folder. It repairs a folder
only where this machine's registration for it is the one the stack made and names the broker the
folder's stack journal saved, so a hand-registered or discovered registration never authorizes a
stop, and a broker address it cannot take apart matches nothing. The member must resolve to a
process that is gone, and the plain record's creation pin must match its live process. A mismatched,
torn or unreadable pin is left alone. Both records and the registration are read again under the
lock, and only a second split and authorized reading is acted on. A registration withdrawn while
the update waited leaves the folder alone. It also repairs a folder whose Manager is no longer
running. A `cotal update` given `--creds`
repairs no registered local folder, and `--on` takes a manager's name or host the way the continuity
read takes it.
