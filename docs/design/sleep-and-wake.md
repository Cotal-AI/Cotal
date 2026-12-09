# Sleep and wake, step one: the two commands, the `asleep` status and Pi

Status: design, no code. Refs #10952 (step one of #10943).

Every claim about what exists today names a file and line on `main` at `a8578e4d31`. What is
proposed is written as "will" or as a MUST in SPEC text.

## 0. New public surface, in one list

Everything below is new. Nothing that runs today changes its arguments, output, exit status or
wire shape, with one exception that the SPEC change allows: a presence reader that meets
`asleep` (section 3).

### Commands and flags

- `cotal sleep <name> [--on <instance>] [--json|--plain]`, with the same target flags as
  `cotal stop` (`implementations/cli/src/commands/agents.ts:90`).
- `cotal wake <name> [--on <instance>] [--json|--plain]`, with the same flags.
- No new flags on any existing command. `cotal stop` accepts a sleeping agent and answers as it
  does for a live one: `{ name, stopped: true, graceful }`, exit 0 (section 1).

### JSON

- `cotal sleep --json`: `result: { name, lifecycleUid, sessionId, asleepAt, wakeBy?, keptUntil? }`.
- `cotal wake --json`: `result: { name, lifecycleUid, sessionId, asleepForMs, conversation,
  interrupted?, storedCopiesFull?: { limit } }`. `conversation` is `"same" | "fresh" | "copy"`.
  This one shape is used in sections 1, 4 and 6.
- `ps` row: `status` already takes any string (`packages/core/src/manager-contract.ts:29`). A
  sleeping row reads `status: "asleep"`, `mesh: "asleep"`. No new row field.
- `cotal_dm` and `cotal send`: when the recipient's presence is `asleep`, the existing
  `recipientStatusAtSend` reads `asleep`
  (`extensions/connector-core/src/agent-messaging.ts:392-415`), and the reply adds the sentence
  listed below. No new field.
- The update report gains the heading "Asleep, kept" (section 5).

### Wire and stored shapes

- `PresenceStatus` gains `asleep` (`packages/core/src/types.ts:59`, SPEC §6).
- Presence gains the optional `asleepSince` and `wakeBy` (epoch ms). Both appear only on an
  `asleep` record.
- Two Manager cluster commands, `sleep` and `wake`, in the next free revision of the command
  document (section 4).
- One new credential profile, `presence-keeper`. Apart from `$JS.API` reads, its only publish row
  is one sleeping agent's presence key. From step 6 it also holds one
  `$JS.API.CONSUMER.INFO.DLV_<space>.dlv_<owner>-<actor>-<uid>` read. No row is added to any
  existing profile (section 2).
- One new `manager-service-authority` operation, `keepPresence`, for a remote or pooled Manager.
  Its input is `{ registrationProof, serveEpoch, keeper: { id, target } }`, and its output is
  `{ credentials: { presenceKeeper } }` (section 2).
- The optional `rootExpiresAt` (epoch ms) on `RetainedAgentAuthority` and on
  `RemoteManagedAgentEnrollmentResult.material` (section 6).
- The seat record `cotal-seat-record/v2`, in the shape #10893 carries, which section 5 quotes word
  for word. This design adds no field to it. The sleep-time copy for `wake.conversationMoved: copy`
  sits at a derived path beside the record and is not a field.
- One new connector control op pair. `quiesce` answers `{ ok: true, sessionId, sessionFile? }` or
  `{ ok: false, reason }`. `unquiesce` answers `{ ok: true }` or `{ ok: false, reason }`. They are
  sent only to a connector that declares `supportsSleep` (section 1). While the gate `quiesce`
  sets is up, a connector that reconnects writes no presence and surfaces no message until
  `unquiesce` (section 1, step 3).
- A new optional `wake` object in the Cotal config file, with one key, `conversationMoved`
  (`refuse` | `copy`). Its values are open for the project owner (section 1). A conversation that
  is gone has no setting: wake starts a fresh conversation and says so (section 1).
- SPEC text beyond §6:
  - §13.9: the revision prose gains the two commands. It still reads "revision is 57" at
    `SPEC.md:1168`, which this step corrects.
  - §13.21: the person's owner-mode seat commands become `despawn`, `attach`, `input`,
    `interrupt`, `sleep` and `wake` (`SPEC.md:6708`, from `PERSON_SEAT_COMMANDS`,
    `packages/core/src/endpoint-grants.ts:228`).
  - Appendix B: the same list in the person-seat row (`SPEC.md:5261`), and a new `presence-keeper`
    row.

### Exported names

- `Connector.supportsSleep?: boolean` (`packages/core/src/connector.ts`, beside
  `supportsSessionContinuation` at `:461`).
- `Runtime.sleepPolicy?: "stop" | "pause"`, `Runtime.pause?`, `Runtime.resume?`,
  `Runtime.watchSleep?` and the type `RuntimeSleepEvent` (`packages/core/src/runtime.ts`, section 7).
  `pause` answers `{ keptUntil?, renewMarginMs? }`.
- `presenceAsleepKeySubject(space, owner, actor)` (section 2).
- `SleepRecord`, the `sleep` object of the v2 seat record.

### Every refusal, its sentence and exit status

The exit statuses come from the existing table (`docs/cli-usage.mdx:474-482`). Every exit 2 row
happens before any effect. The two rows with exit 4 and 5 happen after a step that is then
rolled back or stopped, which the table's `partial` and `failed` describe.

| Refusal | Sentence | Exit, code |
|---|---|---|
| not live | "`<name>` is not running, so there is nothing to put to sleep" | 2 `LIFECYCLE_BLOCKED` |
| connector cannot continue | "`<connector>` cannot continue the same conversation after a restart, so `<name>` cannot sleep; stop it instead if it should end" | 2 `UNSUPPORTED` |
| runtime has no `sleepPolicy` | "runtime `<kind>` does not support sleep in this release, so `<name>` cannot sleep; stop it instead if it should end" | 2 `UNSUPPORTED` |
| open mesh | "`<name>` cannot sleep on an open mesh: its direct messages would be lost after ten minutes asleep; stop it instead, or run the mesh with authentication" | 2 `UNSUPPORTED` |
| live children | "`<name>` has running agents it started (`<child names>`); put them to sleep or stop them first" | 2 `LIFECYCLE_BLOCKED` |
| holds a workflow turn | "`<name>` holds workflow turn `<goalId>`; it can sleep after it yields the turn" | 2 `LIFECYCLE_BLOCKED` |
| still starting | "`<name>` is still starting; it can sleep once it is ready" | 2 `LIFECYCLE_BLOCKED` |
| one-task seat | "`<name>` runs one task and ends, so it cannot sleep" | 2 `UNSUPPORTED` |
| handed off, no `pause` runtime | "`<name>` runs outside this Manager, so this Manager cannot put it to sleep" | 2 `UNSUPPORTED` |
| root has 24 h or less | "`<name>` cannot sleep: its credential expires at `<UTC>`, and nothing renews it while it sleeps; stop it and start a new agent instead" | 2 `LIFECYCLE_BLOCKED` |
| root expiry unknown | "this Manager cannot tell when `<name>`'s credential expires, so it cannot sleep it safely; update the auth service" | 2 `DEPENDENCY_UNAVAILABLE` |
| in a turn | "`<name>` is in a turn (`<reason>`); it can sleep when the turn ends" | 2 `LIFECYCLE_BLOCKED` |
| no keeper credential | "`<name>` cannot sleep: this Manager could not get the right to keep its `asleep` record (`<error>`); it is still running" | 2 `DEPENDENCY_UNAVAILABLE` |
| exit not proved | "`<name>` did not stop within `<ms>`; it is still running and is not asleep" | 4 `OPERATION_PARTIAL` (the record was written and rolled back) |
| `pause` rejected | "`<name>` could not be paused (`<error>`); it is still running" | 2 `DEPENDENCY_UNAVAILABLE` |
| no such sleeping agent | "no sleeping agent `<name>` on this Manager" | 2 `TARGET_NOT_FOUND` |
| past the credential bound | "`<name>` slept past its credential's expiry at `<UTC>`, so it cannot wake without a new grant; stop it and start a new agent. Its waiting messages stay with the old agent and are not carried over" | 2 `LIFECYCLE_BLOCKED` |
| grant changed while asleep | "`<name>`'s grant changed while it slept (`<detail>`), so it did not wake; stop it and start a new agent" | 2 `PERMISSION_DENIED` |
| at the seat cap or ceiling | the existing capacity sentence, then "`<name>` stays asleep and its messages stay kept" | 2 `CONFLICT` |
| conversation moved, `refuse` | "the conversation `<sessionId>` that `<name>` slept in changed while it slept, so it did not wake; stop it and start a new agent" | 2 `LIFECYCLE_BLOCKED` |
| woke into another conversation | "`<name>` woke into conversation `<got>`, not `<want>`; it was stopped and stays asleep" | 5 `OPERATION_FAILED` |
| `resume` rejected | "`<name>` could not be resumed (`<error>`); it stays asleep" | 2 `DEPENDENCY_UNAVAILABLE` (also past `sleep.keptUntil`, when the runtime no longer holds the seat) |
| ended while asleep | "`<name>` ended while asleep at `<UTC>` (`<reason>`)" | 2 `TARGET_NOT_FOUND` |
| older Manager | "the Manager `<instance>` runs a release without `sleep`; nothing was sent. Update that Manager to put agents to sleep" | 2 `TARGET_UNAVAILABLE` |
| spawn under an asleep name | "`<name>` is asleep on this Manager; wake it or stop it first" | 2 `CONFLICT` |
| older Manager, v2 record (updater preflight) | "This Manager cannot resume this seat record. Upgrade the Manager. The record was kept." | 2 `UNSUPPORTED` |

A completed sleep or wake exits 0, as does a `no-op` (already asleep, or already awake under the
same lifecycle). A wake whose conversation was gone is a completed wake in a fresh conversation,
not a refusal, so it also exits 0. An unconfirmed outcome exits 3 `OPERATION_UNKNOWN`, as for `stop` today.

### Other sentences

- "`<name>` can stay asleep until `<UTC>`" (a successful `sleep`).
- "`<name>` woke in a new conversation `<newSessionId>`, because the conversation `<sessionId>` it
  slept in was gone" (a `wake` whose conversation was gone, with `conversation: "fresh"` in the
  JSON result).
- "`<name>` is asleep; the message is stored and waits until it is woken" (`cotal_dm`, `cotal send`).
- "`<name>` was paused by its runtime (`<reason>`); it is asleep" (Manager log).
- "`<name>` ended while asleep (`<reason>`); its runtime no longer holds it" (Manager log).
- "`<name>` resumed but did not reopen for turns (`<error>`)" (Manager log).
- "`<name>`'s sleep was renewed until `<UTC>`" (Manager log, a renewal of a pause, section 7).
- "`<name>` could not be paused again while its sleep was renewed (`<error>`); it is awake"
  (Manager log, a failed renewal, section 7).
- "While this Manager restarts, its sleeping agents read `offline` to others; they read `asleep`
  again once it is back." (update report).
- First-turn notices to the agent:
  - "You were asleep from `<UTC>` to `<UTC>`."
  - "While you were asleep, your stored copies reached their limit of `<limit>`, so older channel
    posts may have been dropped. Channel history may still hold them: `cotal history <channel>`
    reads it."
  - "Your earlier conversation `<sessionId>` was gone when you woke, so this is a new one."
    (a conversation that was gone)
  - "Your conversation was changed while you slept, so you continue in a copy of it as it was when
    you fell asleep." (`wake.conversationMoved: copy`)
  - "Your runtime paused you during a turn at `<UTC>`; that turn did not finish."

## 1. The state machine

A managed seat is in one of four Manager states. `starting`, `live` and `ending` exist today as
the seat's handle status plus its `terminalizing` latch (`implementations/manager/src/seat-types.ts:251-255`).
`asleep` is new.

```mermaid
stateDiagram-v2
  [*] --> starting: spawn
  starting --> live: readiness
  live --> asleep: sleep
  asleep --> starting: wake
  live --> ending: stop / exit / crash budget spent
  asleep --> ending: stop
  ending --> [*]
```

Only a `live` seat may sleep. An `asleep` seat holds no process, no handle, no control endpoint and
no slot in `agents`. It keeps its lifecycle UID, its credentials on disk, its durable consumers and
its alias.

### `sleep`, in order

1. **Authorize.** Use the same check `despawn` uses: `authorizeNamed` with the any-mode admin flag
   (`implementations/manager/src/command-dispatch.ts:429-434`, policy at
   `implementations/manager/src/authorize.ts:32-61`). Whoever may despawn an agent may sleep it.
2. **Refuse when the seat cannot sleep**, before any effect, in this order:
   - Not live. The handle is not `running`, or the seat is `terminalizing` or `recovering`:
     "`<name>` is not running, so there is nothing to put to sleep".
   - The connector does not declare `supportsSleep`: "`<connector>` cannot continue the same
     conversation after a restart, so `<name>` cannot sleep; stop it instead if it should end".
     This is the by-name refusal. No fork and no fresh start.
   - The runtime declares no `sleepPolicy`: "runtime `<kind>` does not support sleep in this
     release, so `<name>` cannot sleep; stop it instead if it should end". This sentence is true
     of every runtime that lacks the declaration. It does not claim the runtime cannot stop and
     relaunch: tmux, cmux and herdr can (section 7, "Runtimes in this step and the next").
   - The mesh is open (no auth). An open mesh keeps a seat's direct messages in a consumer the
     seat creates itself, with a 600 s inactive threshold
     (`packages/core/src/endpoint-options.ts:43`, `:367`, `packages/core/src/endpoint-consumers.ts:82-89`).
     After 600 s with no process bound, the broker deletes the consumer, and the next start
     creates a new one at the stream's current sequence
     (`packages/core/src/endpoint-provisioning.ts:75-93`). So every direct message sent during a
     longer sleep would be lost without notice. Open-mesh channel posts are live-only already
     (`packages/core/src/endpoint-consumers.ts:106-119`). Sleep refuses with: "`<name>` cannot
     sleep on an open mesh: its direct messages would be lost after ten minutes asleep; stop it
     instead, or run the mesh with authentication". Section 2, "Messages to a sleeping agent",
     gives the reasoning.
   - The seat has live children, meaning managed agents whose `spawner` is this seat's principal
     (`implementations/manager/src/seat-stop.ts:421-428`): "`<name>` has running agents it started
     (`<child names>`); put them to sleep or stop them first". On main the exit watcher reaps
     every child of an exiting seat (`implementations/manager/src/seat-stop.ts:460-461`), so a
     sleep that let the process exit would end its children's lifecycles. Refusing keeps sleep
     from ending anything. The children can be put to sleep one by one first, and then the parent
     can sleep. Step 6 changes the code so that a sleeping seat's exit never reaps.
   - The seat holds a workflow turn. `pendingForSeat` returns one
     (`implementations/manager/src/turn-relay.ts:267-269`): "`<name>` holds workflow turn
     `<goalId>`; it can sleep after it yields the turn".
   - The seat has a spawn goal still open (`agentGoals`, `implementations/manager/src/seat-stop.ts:574-578`):
     "`<name>` is still starting; it can sleep once it is ready".
   - A `once` seat (`implementations/manager/src/seat-types.ts:246`): "`<name>` runs one task and
     ends, so it cannot sleep".
   - The seat is a handed-off seat that this Manager does not run through a runtime it holds
     (`handedOff`, `implementations/manager/src/seat-stop.ts:190`), unless that runtime declares
     `pause` (section 7): "`<name>` runs outside this Manager, so this Manager cannot put it to
     sleep". A delegated seat (SPEC 13.16) started through `spawnDelegated` on a `pause` runtime
     may sleep. That is the hosted path.
   - On a user-auth mesh, including a delegated seat, the seat's incarnation root has 24 hours or
     less left. This is the root its actor-token exchange stamps on every bearer: not the owner's
     grant, and not the Manager's standing credentials (section 6):
     "`<name>` cannot sleep: its credential expires at `<UTC>`, and nothing renews it while it
     sleeps; stop it and start a new agent instead".
3. **Quiesce, then refuse mid-turn.** The Manager sends `quiesce` on the seat's authenticated
   control endpoint (`extensions/connector-core/src/control.ts:251-268`, next to `shutdown` and
   `session`). The connector answers `{ ok: true, sessionId }` only when its driver is idle and
   holds nothing. For Pi that means the driver is `idle` with no batch, command or take in flight
   (`extensions/pi/src/driver.ts:97-104`). From then on the connector takes no new turn until
   the process exits. If the driver is busy, the answer is `{ ok: false, reason }` and the
   refusal is "`<name>` is in a turn (`<reason>`); it can sleep when the turn ends". Checking
   status `working` from presence is not enough, because a batch can be dispatched between the
   read and the stop. The connector holds the gate itself. While the gate is up, the connector
   also writes no presence record and surfaces no message, including after a reconnect. A frozen
   process that is thawed for a renewal (section 7) therefore stays invisible to peers, and a
   copy it receives but does not surface is redelivered after its 60 s `ack_wait`
   (`packages/core/src/streams.ts:416`).
4. **Record the sleep.** Write the v2 seat record with `state: "asleep"` and
   `sleep: { at, sessionId, reopen, sessionDigest?, wakeBy?, keptUntil?, reason? }` before the
   process is touched. The shape is the one shared with #10893 (section 5). For `pause`,
   `keptUntil` is not known yet. The record is rewritten with it once `pause` resolves (step 6).
   A `pause` sleep records `reopen: false` and no `sessionDigest`, because its wake unpauses the
   same process.
   If the Manager crashes in between, the next start finds an `asleep` record with no
   `keptUntil` and a seat the runtime holds paused. It asks the runtime by `watchSleep` and keeps
   the seat asleep. It never wakes the seat by itself. It only renews the pause, as section 7,
   "Renewing a pause", says. `sessionId` is the
   one `quiesce` returned, and it must equal `readManagedSession`
   (`implementations/manager/src/session-recovery.ts:187-192`). `reopen` is true for this `stop`
   sleep, because the wake reopens a saved conversation rather than unpausing a process.
   `sessionDigest` is set when the session file already exists (Pi wrote a turn). That is the
   distinction the code draws between `reopenSession` and `continueSession`
   (`packages/core/src/connector.ts:134-145`). The write is
   atomic (`implementations/manager/src/resume.ts:233-238`). If the write fails, the sleep stops
   here and the seat stays live. When `wake.conversationMoved` is `copy` and `sessionDigest` is
   set, the Manager first copies the session file named by `quiesce` (`sessionFile`) to the
   derived path `.cotal/seat-records/<space>/<name>.<lifecycleUid>.session`, mode 0600. The
   record names no path, so the shared shape gains no field (section 5). Pi's `--fork` takes a file
   path (Pi CLI, `--fork <path|id>`), so a wake can fork that copy and not the changed original.
   Under `refuse` no copy is taken. The copy sits beside the seat record, as the record's own file
   and not a third store. It is removed at wake, at stop, and when the record is removed.
5. **Open the keeper.** The Manager obtains the keeper credential for the seat (section 2), but
   does not write with it yet. If it cannot obtain one, the sleep stops here, the seat record
   goes back to `live`, and the error reads "`<name>` cannot sleep: this Manager could not get the
   right to keep its `asleep` record (`<error>`); it is still running".
6. **Put the process to sleep, keep the lifecycle.** This step depends on the runtime's
   `sleepPolicy` (section 7). For `stop`, the steps below apply. For `pause`, the runtime's `pause`
   freezes the same process, and none of the stop steps run. The sleep path does not call
   `freeSlot`. Each step
   of `freeSlot` would end something the sleep keeps. It removes the session-state file
   (`implementations/manager/src/names-capacity.ts:200`) and drops the seat record (`:204`). It
   fails the seat's turns (`:219`) and takes the retirement hold (`:234-243`). It also starts the
   deprovision unless `suppressCleanup` is set (`:248-254`). Sleep sets `suppressCleanup` and the
   `terminalizing` latch (`implementations/manager/src/seat-types.ts:250-255`), so the exit watcher
   does not restart the seat (`implementations/manager/src/seat-stop.ts:446`). Sleep also moves the
   seat from `agents` to the `asleep` table before the stop, so the watcher's `freeSlot` call
   (`implementations/manager/src/seat-stop.ts:460`) returns at its guard
   (`implementations/manager/src/names-capacity.ts:194`). The watcher's next line still reaps the
   seat's children (`implementations/manager/src/seat-stop.ts:461`), outside `freeSlot`. Step 2
   refuses a seat with live children, but a child spawned between that check and the exit would
   still be reaped. So the change moves `reapChildrenOf` behind the same guard: `onAgentExit`
   returns before the reap when the seat is in the `asleep` table. Sleep then stops the handle
   gracefully.
   The connector's graceful stop publishes a final `offline` record
   (`packages/core/src/endpoint-connection.ts:927-929`). The runtime's `waitForExit` must prove the
   exit (`packages/core/src/runtime.ts:61`), as the preservation stop does today
   (`implementations/manager/src/preservation.ts:474-484`). An exit the runtime cannot prove
   leaves the seat `live`, with the error "`<name>` did not stop within `<ms>`; it is still
   running and is not asleep". The `pty` runtime cannot prove that detached tools ended: no
   runtime implements `waitForWorkExit`, which an automatic restart now requires
   (`implementations/manager/src/session-recovery.ts:309-314`). A requested sleep is treated like
   `cotal down --preserve-state`, which stops the seat process and proves only its exit. A tool
   process the agent detached may outlive the sleep, as it outlives a preserving stop today. The
   design says so. It does not claim closure.
7. **Presence.** Only after the exit is proved (for `stop`) or `pause` resolves (for `pause`) does
   the keeper write `asleep` and start its heartbeat. Before that point the agent's own process may
   still write, so writing earlier could let a late heartbeat of the agent land after `asleep`.
   What a peer sees in that gap is in section 2, "Before the record is written".
8. **Hold the name.** The `asleep` table holds the alias against a spawn under the same name. It
   is its own table and not a `NamesCapacity` reservation, because reservations count in
   `occupancy().used` (`implementations/manager/src/names-capacity.ts:273-291`), and an asleep
   seat does not count against the ceiling. `nameInUse` and `nameError` consult the asleep table
   beside reservations, so a spawn under that name is refused with "`<name>` is asleep on this
   Manager; wake it or stop it first". If the exit could not be proved, the seat goes back into
   `agents` as live, with both flags cleared, and the keeper is closed without writing.

The `sleep` reply is `{ name, lifecycleUid, sessionId, asleepAt, wakeBy?, keptUntil? }`, the
shape sections 0 and 4 use.

### `wake`, in order

1. **Authorize** with the same check as `sleep`.
2. **Refuse when the seat cannot wake:**
   - Not asleep. If it is live under the same lifecycle, the answer is `no-op`. If the name is
     unknown: "no sleeping agent `<name>` on this Manager".
   - Past `sleep.wakeBy`, the credential bound: "`<name>` slept past its credential's expiry at
     `<UTC>`, so it cannot wake without a new grant; stop it and start a new agent. Its waiting
     messages stay with the old agent and are not carried over". Nothing is started. The record
     stays until `stop`.
   - Past `sleep.keptUntil` with no `ended` report, wake still calls `resume`. A runtime that no
     longer holds the seat rejects with no side effect, and the seat stays asleep with "`<name>`
     could not be resumed (`<error>`); it stays asleep". This is safe, because `resume` never
     starts the seat anywhere else (section 7). `keptUntil` is not a refusal deadline. It is when
     the Manager renews the pause (section 7, "Renewing a pause").
   - The owner's grant was revoked, or re-granted at another lifecycle, while the seat slept. The
     wake's authority check refuses it before anything starts, as a resume does today
     (`implementations/manager/src/preserved-resume.ts:667`): "`<name>`'s grant changed while it
     slept (`<detail>`), so it did not wake; stop it and start a new agent". A wake does not need
     the owner's sign-in. The check reads the ledger, not the IdP
     (`implementations/auth/src/continuity.ts:137-167`), and the remote check runs on the
     Manager's standing credentials (`implementations/manager/src/preserved-resume.ts:779-786`).
   - At the seat cap (`implementations/manager/src/names-capacity.ts:350`) or the Manager ceiling
     (`MAX_AGENTS`, `implementations/manager/src/resume.ts:13`): the existing capacity sentence
     (`implementations/manager/src/names-capacity.ts:300-307`), followed by "`<name>` stays asleep
     and its messages stay kept". The CLI maps this to `CONFLICT`, as it does for spawn
     (`implementations/cli/src/commands/spawn-managed-launch.ts:322-327`). The asleep seat itself
     does not count, because its hold is not a reservation (sleep step 8).
   - The conversation moved (Pi: `sessionDigest` is set and the session file exists but no longer
     has that digest). The `wake.conversationMoved` policy below decides it, and nothing else in
     this design depends on which value is set.

   A conversation that is gone (Pi: `sessionDigest` is set and the session file is missing) is not
   a refusal. If the saved conversation is gone, wake starts a fresh conversation under the same
   lifecycle and tells both the caller and the agent. The two cases stay apart because a moved
   conversation still has bytes to continue, and the open policy decides which, while a gone one
   has none. A gone conversation takes the fresh path even when a sleep-time copy exists, because
   that copy is only taken under the moved policy.
3. **Relaunch through the existing resume launch.** That launch is `resumePreservedAgent`
   (`implementations/manager/src/preserved-resume.ts:892-1054`), and it already does every check a
   wake needs. It validates retained authority (`:667`), resolves the connector and refuses one
   that cannot continue (`:959-960`), and launches with `continueSession` or `reopenSession`
   (`:1030-1031`). The supervised restart already enters it the same way
   (`implementations/manager/src/seat-custody.ts:62`, `:324`). Two changes make it fit a wake:
   - It refuses a name that is managed or reserved unless `batchReserved` is passed, and
     `batchReserved` also skips the capacity check
     (`implementations/manager/src/preserved-resume.ts:914-918`). The asleep hold is neither in
     `agents` nor a reservation (sleep step 8), so it does not trip that refusal. Wake passes
     `batchReserved` false, so the capacity check runs. Wake removes the name from the asleep
     table only once the relaunch is ready (step 5). On a failure the hold stays and the seat
     stays asleep.
   - A static seat's credential lasts 24 h (`packages/core/src/provision-jwt.ts:74`, used as
     `MANAGED_STATIC_TTL_SEC` at `implementations/manager/src/seat-start.ts:4`), and the
     authority check probes it against the broker, refusing one the broker does not accept
     (`implementations/manager/src/preserved-resume.ts:744-746`). The renewal loop includes asleep
     seats (section 6), but a Manager that was down for more than a day leaves an expired
     credential. Wake therefore renews it before the probe, as adoption does
     (`implementations/manager/src/seat-custody.ts:288-292`, through
     `implementations/manager/src/managed-static-lifecycle.ts:487`).

   Wake passes the entry from the seat record and sets `reopenSession` when `sleep.sessionDigest`
   is set, and `continueSession` otherwise. Under `wake.conversationMoved: copy` with a changed
   conversation, it sets `resume` to the sleep-time copy at its derived path instead, once that
   copy's sha256 matches `sessionDigest`. That makes a Pi fork of the copy taken at sleep
   (`extensions/pi/src/connector.ts:194`). The record's `sessionId` then becomes the fork's new
   id, which the next sleep records.

   For a conversation that is gone, wake sets none of `reopenSession`, `continueSession` and
   `resume`. Pi then starts under a new session id it mints at launch
   (`extensions/pi/src/connector.ts:192-198`), the same path as a fresh managed seat. It never
   passes the old id to `continueSession`, which would recreate the deleted conversation empty
   under that id (`--session-id`, `extensions/pi/src/connector.ts:196`; the contract at
   `packages/core/src/connector.ts:134-145`). The wake result carries `conversation: "fresh"` and
   the new id as `sessionId`. The CLI prints "`<name>` woke in a new conversation
   `<newSessionId>`, because the conversation `<sessionId>` it slept in was gone". The first turn
   carries "Your earlier conversation `<sessionId>` was gone when you woke, so this is a new one."
   The record's `sessionId` becomes the new id, which the next sleep records.
4. **Prove the session.** The relaunched process must report the recorded session id on its
   control endpoint (`implementations/manager/src/session-recovery.ts:244-266`). For a fresh
   conversation the expected id is the one the new process writes to its session state file,
   read with the existing readiness wait (`implementations/manager/src/session-recovery.ts:211-232`). Pi itself refuses
   a different one at start (`extensions/pi/src/extension.ts:233`, `:255`). A mismatch
   stops the new process and leaves the seat asleep: "`<name>` woke into conversation `<got>`, not
   `<want>`; it was stopped and stays asleep".
5. **Record the seat as live.** Rewrite the seat record with `state: "live"` and no `sleep`
   object, remove the sleep-time copy if any, and drop the name from the asleep table. The agent's own
   connection then takes over its presence key, and the Manager stops writing it.

For a `pause` runtime, steps 3 and 4 are the runtime's `resume`, which thaws the same process,
with no relaunch and no session proof. A wake from a freeze runs in this order:

1. The keeper is closed and its credential revoked, and its last `asleep` record stays on the key.
   Closing it first means the thawed agent is the only writer from the moment it runs.
2. `resume` thaws the process. Its broker connections were closed at the pause, so peers keep
   reading `asleep` from the keeper's last record until its 6 s window passes
   (`packages/core/src/endpoint-presence.ts:891`). If the thaw takes longer, peers read `offline`
   until the agent writes again.
3. The Manager sends `unquiesce` on the control endpoint, which lifts the gate `quiesce` set at
   sleep (section 1, step 3). The control endpoint is a local socket and needs no broker. While
   the gate is up, the thawed connector writes no presence and surfaces no message, so it takes no
   turn. If `unquiesce` gets no answer within the readiness window, the seat is still recorded as
   live, the gate stays set, and the Manager logs "`<name>` resumed but did not reopen for turns
   (`<error>`)". A `stop` wake needs no `unquiesce`, because the relaunched process starts without
   the gate. A connector that does not serve `quiesce` was never gated, so nothing is sent to it.
4. The agent rebuilds its connection under the same lifecycle
   (`packages/core/src/endpoint-connection.ts:492-543`), and each reconnect re-reads its bearer
   (`:156-159`). It then writes its own presence again. The freeze measured from the hosted side
   shows this path. After a 540 s freeze, the agent was idle on the roster again 2.5 s after it
   continued, with the same process and the same lifecycle UID, after one new bearer exchange and
   no person. A 20 s freeze came back in 0.5 s with no exchange.
5. The seat record is rewritten as `live`, as in step 5 above.

How the agent learns that it slept: its own connection dropped and came back, but that also
happens on any network blip, so it is not enough. The Manager therefore says so in the first turn
after wake: "You were asleep from `<UTC>` to `<UTC>`." The same sentence goes to a seat that `stop`
put to sleep.

Measured from the hosted side on the published 0.183.1 with SIGSTOP and SIGCONT, a real TLS
broker and real auth and delivery services. Not measured: a provider pause (it closes every
connection at once rather than freezing them), a harness with a conversation, and delivery of a
message sent while frozen. Cell 15 covers the last two with the test `pause` runtime.

### A conversation that is gone, and the moved-conversation policy

If the saved conversation is gone, wake starts a fresh conversation under the same lifecycle and
tells both the caller and the agent. That case has no setting and no refusal. The caller reads
`conversation: "fresh"` and the new `sessionId` in the result, and the CLI prints "`<name>` woke in
a new conversation `<newSessionId>`, because the conversation `<sessionId>` it slept in was gone".
The agent reads "Your earlier conversation `<sessionId>` was gone when you woke, so this is a new
one." in its first turn. Its lifecycle UID, credentials, durable consumers and waiting messages are
the same as before the sleep. Only the conversation is new.

A conversation that changed while the agent slept is still open for the project owner. It is one
value in the Manager's config, and the `wake` result reports which value applied.

| Policy | Values | Default built on |
|---|---|---|
| `wake.conversationMoved` | `refuse`: "the conversation `<sessionId>` that `<name>` slept in changed while it slept, so it did not wake; stop it and start a new agent". `copy`: wake in a copy of the conversation as it ended at sleep, with `conversation: "copy"` in the result and "Your conversation was changed while you slept, so you continue in a copy of it as it was when you fell asleep." in the first turn | `copy` |

The `wake` result gains `conversation: "same" | "fresh" | "copy"`. `reopen` and `sessionDigest`
stay what they are, recorded facts about the sleep. Neither is a policy.

"Moved" can happen in Pi. By default Pi keeps its sessions in the person's own Pi store (#10943),
so a person can open the session by hand while the seat sleeps. To detect that, `quiesce` also
answers the session file's path, from Pi's `getSessionFile()`
(`extensions/pi/src/extension.ts:258`). Sleep records `sessionDigest`, the sha256 of that file,
the same digest the fork record already uses (`implementations/manager/src/session-recovery.ts:148`).
Wake compares the file with that digest before it relaunches. A missing file is the gone case
above. Detection of a changed file runs under both values.
The `copy` value also needs the bytes as they were at sleep, and a digest alone cannot restore
them, because Pi's fork by id would fork the changed file. So under `copy`, sleep takes a private
copy of the session file at a derived path (sleep step 4), and wake forks that copy by path. Pi
`--fork` takes a path or an id. Under `refuse` no copy is taken, so the owner's answer stays one
setting. A `pause` runtime keeps the same process, so neither case applies to it.

Where the value lives: a new optional `wake` object in the Cotal config file that the Manager
already reads, `{ "wake": { "conversationMoved": "refuse" | "copy" } }`.
That file is `<root>/.cotal/config.json` for the project, over the operator file
`<XDG_CONFIG_HOME>/cotal/config.json` (`packages/core/src/connector-config.ts:87-94`). It is read by
`loadCotalConfig` (`packages/core/src/connector-config.ts:252`), the loader the Manager uses for the
model policy. `CotalConfig` gains `wake?` beside `connectors`, `spawn` and `modelPolicy` (`:69-73`).
The value applies per Manager, to every seat it holds. When the key is absent, the default above
applies. A person edits the file. `cotal config set` writes the separate preferences file, not
this one, so it does not set this value. A change applies at the next `wake`.

The `wake` reply is
`{ name, lifecycleUid, sessionId, asleepForMs, conversation, interrupted?, storedCopiesFull?: { limit } }`.
This one shape is used in sections 0, 4 and 6.

### `stop` of a sleeping agent

`despawn` will accept a sleeping target. It runs the ordinary terminal (`freeSlot` with
`suppressCleanup` false), with no process to stop. It deletes the `asleep` presence record,
removes the sleep-time copy, and drops the name from the asleep table once the retirement frees the
alias. Its reply is the existing stop reply, `{ name, stopped: true, graceful }`
(`implementations/manager/src/seat-stop.ts:501`). `cotal stop` exits 0, as for a live seat. An
explicit stop still ends the lifecycle for good.

## 2. Who writes `asleep`, and the grant

Today only the seat's own credential may write its presence key
(`packages/core/src/provision-permissions.ts:589`), and the supervisor may write only its own key
(`packages/core/src/provision-permission-builders.ts:159`). The
presence bucket has a 6 s TTL (`packages/core/src/streams.ts:79`, `:626`). A peer ages a record
out after 6 s (`packages/core/src/endpoint-presence.ts:891`).

Two options:

| | Manager writes it | The record outlives the process |
|---|---|---|
| Liveness | Heartbeat every 2 s like any record | Needs a per-key TTL longer than the bucket's, or no TTL on that key |
| Broker change | One grant row | A per-message TTL on a bucket created without `allow_msg_ttl`, which every existing space would have to recreate (`packages/core/src/streams.ts:610-635` drives creation from one list) |
| Manager down | Record ages out to `offline`, and peers see the truth: nobody can wake it | Record says `asleep` while nobody can wake it |
| Stop or crash | Manager stops writing, the key ages out | A stale `asleep` lingers until the TTL |

**The Manager writes it.** The record then stays honest when the Manager is off, and the broker
does not have to change.

### The grant row

The supervisor's credential (`packages/core/src/provision-permission-builders.ts:136-208`) is not
widened. Each sleeping seat gets its own short-lived keeper credential, held by the Manager. Apart
from `$JS.API` reads, its only publish row covers only that seat's presence key, only while the
seat sleeps:

```
$KV.cotal_presence_<space>.<owner>.<actor>
```

That one subject cannot reach any other key. A KV put is a publish to the key's own subject, so a
grant on that subject is an exact-key grant, the same shape as the seat's own row
(`packages/core/src/subjects.ts:551-553`). The keeper's other publish rows are `$JS.API.INFO`
and, from step 6, one `$JS.API.CONSUMER.INFO.DLV_<space>.dlv_<owner>-<actor>-<uid>` read (section
6). Both are JetStream API reads, and neither writes.

A standing wildcard such as `$KV.cotal_presence_<space>.>` on the supervisor would let the Manager
forge every agent's presence, so the row is never standing and never on the supervisor.

### The keeper mint, per mesh

The keeper is a one-shot profile, `presence-keeper`, built like `retirement-requester`. That
profile is one per-operation credential with request rows only and a five-minute default
(`packages/core/src/provision-jwt.ts:96`, `packages/core/src/provision-permissions.ts:239`). The
keeper's default lifetime is one hour. The Manager mints a new one before each expires, for as long
as the seat sleeps. The Manager already mints the retirement requester in two ways
(`implementations/manager/src/retirement.ts:409-413`), and the keeper follows the same two:

- **Static auth, and a user-auth Manager that holds the space's issuer locally.** The Manager calls
  `mintCreds(this.auth, keeperIdentity, "presence-keeper", { presenceKeeper: { owner, actor,
  lifecycleUid } })`. That is the same call shape as the retirement requester
  (`implementations/manager/src/retirement.ts:411-413`). No auth service is involved. The profile
  builder refuses a target whose lifecycle is not one this Manager holds, so it reads the asleep
  table, as the retirement path reads `agents`.
- **A remote or pooled Manager (the hosted side).** The Manager holds no signing key, so it asks
  the host. `manager-service-authority` gains one operation, `keepPresence`, beside `retire` in
  `REMOTE_MANAGER_AUTHORITY_OPERATIONS` (`packages/core/src/remote-manager-authority.ts:9`):
  - **Input:** the same envelope as `retire`, `{ registrationProof, serveEpoch, keeper: { id,
    target: { owner, actor, lifecycleUid } } }`, where `id` is the keeper's fresh public key.
  - **Host checks**, as for `retire` (`implementations/auth/src/service-manager-issuance.ts:211-235`):
    the registration proof, the serve gate at that epoch, and the target owner against the
    Manager's owner, with one addition: the target lifecycle is the current head for that
    actor. The host does not read the Manager's asleep table. It trusts the serve gate, as
    `retire` does.
  - **Output:** `{ credentials: { presenceKeeper: <jwt> } }`, signed for `id` with the
    `presence-keeper` profile.
  - **Older host:** an older hosted side does not know the operation and refuses it as an
    unknown operation. The sleep then stops at step 5 with "`<name>` cannot sleep: this Manager
    could not get the right to keep its `asleep` record (`<error>`); it is still running". Nothing
    else changes.
- **The platform control door** (`implementations/auth/src/platform-control.ts:40-49`) admits
  `manager-service-authority`, so a pooled Manager reaches `keepPresence` through it with no new
  inner kind.

The keeper credential is not bound to the agent's lifecycle and cannot consume, reply or read a
DM. It is not an agent credential, and no second party holds the seat's own credential.

The keeper is a separate connection with `registerPresence: false`, `consume: false` and
`watchPresence: false` (options at `packages/core/src/endpoint-options.ts:341-344`), so it cannot
read, consume or reply as the agent. It writes one record every 2 s: the seat's card from the
seat record, `status: "asleep"`, `asleepSince`, `wakeBy`, the seat's `lifecycleUid`, and no
`runtime` (no process holds the connection; `runtime` is optional, SPEC §6 line 455).

What stops the keeper writing another agent's record: the broker. Apart from `$JS.API` reads, its
credential carries one publish row, and SPEC §6 ("An instance MUST write only its own presence
key") is held by the grant rather than by the writer's good behavior. A record it wrote for the
wrong key would also be dropped by every reader, because `card.id` must equal the key
(`packages/core/src/subjects.ts:586`).

On wake, the keeper is closed and its credential revoked before the agent's process runs again.
For `stop`, that is before the relaunch. For `pause`, it is before `resume` (section 1, "A wake
from a freeze"). That way two writers never share the key. The keeper's last `asleep` record stays
until the agent overwrites it or it ages out.

### Before the record is written

The keeper writes only once the agent's own process can no longer write (section 1, step 7). In
each case, a peer sees the following:

| Case | Who writes `asleep` | What a peer sees before it |
|---|---|---|
| Stopped seat (`stop`) | the keeper, after the exit is proved | the agent's last live record, then its graceful `offline` (`packages/core/src/endpoint-connection.ts:927-929`), for under one heartbeat (2 s) |
| Frozen seat the Manager paused (`pause`) | the keeper, once `pause` resolves | the agent's last live record, still inside the 6 s window, so no `offline` |
| Frozen seat the runtime paused by itself | the keeper, once the runtime reports it (section 7). The report may come from the runtime's own polling, so its timing is not bounded by this design | `offline` from 6 s after the last heartbeat (`packages/core/src/endpoint-presence.ts:891`) until the report arrives. The hosted freeze measured `offline` 8 s after the freeze |
| Frozen seat, at wake | the thawed agent itself, once it reconnects | the keeper's last `asleep` for up to 6 s, then `offline` if the reconnect takes longer. The hosted freeze measured idle again 2.5 s after the thaw |
| Frozen seat, during a renewal of its pause (section 7) | the keeper, without a break. The thawed process stays behind the `quiesce` gate and writes nothing | `asleep` throughout, with the same `asleepSince` |
| Any sleeping seat while its Manager is down or being updated | nobody | `offline` from 6 s after the keeper's last write until the new Manager starts the keeper again (section 5). An ordinary `cotal update` of the Manager therefore shows every sleeping agent as `offline` for the length of the restart. The update report says so (section 5) |

A frozen process cannot write its own record, the same as a stopped one. While the seat sleeps,
the keeper is the only writer in every case, and after wake the agent is.

### Messages to a sleeping agent

Nothing about how messages are kept changes in this step. Each kind of message waits where it
waits today for an offline lifecycle:

| | Where it waits | For how long | Guarantee |
|---|---|---|---|
| DM, authenticated mesh | the lifecycle's `dm_<o>-<a>-<uid>` consumer, created by the provisioner with no `inactive_threshold` (`packages/core/src/streams.ts:388-394`, `packages/core/src/provision-resources.ts:99`). The DM stream keeps everything by default (`packages/core/src/backup-config.ts:240`) | until the lifecycle ends | at-least-once, acked when the agent surfaces it (`extensions/connector-core/src/agent.ts:742-756`) |
| Durable-channel post or mention, authenticated mesh | the lifecycle's DLV subject (`packages/core/src/streams.ts:478-486`). Fan-out reads the members registry, not presence (`packages/core/src/endpoint-delivery-plane.ts:869-885`) | the newest 1,000 copies (`packages/core/src/backup-config.ts:208`, `:238`) | the same, with the stored-copies notice on wake (section 6) |
| DM, open mesh | a consumer the seat creates itself, with a 600 s inactive threshold (`packages/core/src/endpoint-options.ts:43`, `:367`) | 600 s with no process bound. Then the next start creates a new one at the current sequence (`packages/core/src/endpoint-provisioning.ts:75-93`) | lost after ten minutes. **Sleep refuses on an open mesh** (section 1, step 2) |
| Channel post, open mesh | nowhere: open mode is live-only (`packages/core/src/endpoint-consumers.ts:106-119`) | none | lost, as for any offline agent |

On an open mesh sleep refuses rather than lose DMs. That is the smaller change. The alternative,
a Manager-owned DM consumer with no threshold, would change open-mesh provisioning for every
seat, and the open mesh has no provisioner today. A later step can take that alternative if
open-mesh sleep is wanted.

On the pause path a copy the frozen process received but had not surfaced passes its 60 s
`ack_wait` (`packages/core/src/streams.ts:416`) and is redelivered after the thaw. The connector
drops a copy whose id it has already ingested (`extensions/connector-core/src/agent.ts:240`).
Whether that id cache covers a long freeze is checked by cell 15. A copy is never delivered to
another run, because the DM frontier is per lifecycle (`packages/core/src/streams.ts:402-419`),
DLV subjects are lifecycle-scoped (`:480-482`), and wake keeps the lifecycle UID.

A sender is told the recipient is asleep. A new reader's `dm` returns the roster status as
`recipientStatusAtSend` (`extensions/connector-core/src/agent-messaging.ts:392-415`), which then
reads `asleep`, and `cotal_dm` and `cotal send` say "`<name>` is asleep; the message is stored and
waits until it is woken". In this step nothing wakes an agent by itself. Only an explicit `wake`
does. The one exception is the renewal of a pause before `sleep.keptUntil` (section 7), and that
renewal delivers no message and runs no turn.

## 3. Older readers, and the SPEC text

### What an older side does with `asleep`

- **Older client (a reader from 0.113.0 on, where the shared row check landed in `29c67fee8e`;
  earlier readers were not checked).** `isPresenceRow` rejects an unknown status
  (`packages/core/src/subjects.ts:555`, `:589`). The watch and the on-demand read drop the record
  and emit a warning (`packages/core/src/endpoint-presence.ts:750-753`). A peer that had seen the
  agent keeps its last row until the sweep marks it `offline` after 6 s
  (`packages/core/src/endpoint-presence.ts:884-894`). A new peer never sees it, which is exactly
  today's measured behavior (#10943). The record is dropped every 2 s, so the warning repeats, and
  it reaches the Manager's log (`implementations/manager/src/boot.ts:354-356`) and the delivery
  daemon's log (`implementations/delivery/src/delivery.ts:365-368`).
- **Older Manager.** It never writes `asleep`, and the commands are not in its document
  (section 4).
- **Older delivery daemon.** It resolves a mention by name over its roster
  (`packages/core/src/endpoint-durable-backstop.ts:322-325`). With the record dropped, the name is
  absent, so a mention of a sleeping agent adds no live-channel copy. A durable channel still
  stores the copy, because its fan-out reads the members registry, not presence
  (`packages/core/src/endpoint-delivery-plane.ts:866-885`).

To keep older readers quiet, a new reader will log a dropped record once per key and status,
rather than every 2 s. That changes only the new side.

Observed on a real `nats-server`, with `@cotal-ai/core` built from `aa1038dad1`, in an open-mode
space. An agent ran and then stopped, and a stand-in keeper wrote `status: "asleep"` on its key
every 2 s.
- A peer that had seen the agent read `idle` before the sleep and `offline` 8 s into it.
- A peer that joined after the sleep read nothing for the agent, both through its watch and through
  an on-demand `readPresence`.
- The key still held the `asleep` record.
- Each peer emitted 5 `dropped presence entry` warnings in 8 s, one per keeper write.
- 9 s after the keeper stopped, the key was gone (bucket TTL).

That is the older-reader behavior stated above, and the repeated warning is the reason for the
once-per-key rule.

### What a new reader does with `asleep`

`asleep` is not live and not absent. Every site that asks "is it live" by `status !== "offline"`
must decide which it means:

| Meaning | Sites | `asleep` counts as |
|---|---|---|
| addressable: a DM, a mention, a name lookup | `extensions/connector-core/src/agent-messaging.ts:251-264`, `:360-414`; `packages/core/src/resolve.ts:91`, `:115`; `packages/core/src/endpoint-durable-backstop.ts:322-325` | present |
| reachable now: a turn, an anycast holder, a seat read | `implementations/manager/src/manager.ts:1500`; `extensions/connector-core/src/agent.ts:981`, `:1009`; `packages/workspace/src/control/seat-presence.ts:9` | not live |
| name occupancy | `implementations/manager/src/names-capacity.ts:144` | occupied |
| readiness and resume proofs | `implementations/manager/src/readiness-wait.ts:99`; `implementations/manager/src/preserved-resume.ts:531`, `:562`, `:866`, `:1260` | not live (a process must prove itself) |
| display | `implementations/cli/src/commands/who.ts`, `implementations/cli/src/commands/send.ts:554`, `packages/workspace/src/view/mesh-view.ts:639` | its own word |

`toOffline` already drops the process-only fields (`packages/core/src/endpoint-presence.ts:840-842`).
An `asleep` record carries none of them. A new reader treats an `asleep` record past the TTL as
`offline`, like any other, because a Manager that stopped writing is the truth.

### SPEC diff (§6)

```diff
-| `status` | `PresenceStatus` | MUST | `idle`, `waiting`, `working`, or `offline` |
+| `status` | `PresenceStatus` | MUST | `idle`, `waiting`, `working`, `asleep`, or `offline` |
+| `asleepSince` | number | MAY | epoch ms the agent fell asleep. Present only when `status` is `asleep` |
+| `wakeBy` | number | MAY | epoch ms after which the agent cannot wake without a new grant (§13.1). Present only when `status` is `asleep`, and only on a mesh whose root credential expires |
```

```diff
 An instance MUST refresh its own presence entry on the heartbeat interval, default 2000 ms.
 The liveness window defaults to 6000 ms. A peer whose `ts` is older than the liveness window
 is considered `offline`.
+
+`asleep` means the agent has no running process, keeps its lifecycle, and can be woken by the
+Manager that holds it. Its messages are stored for that lifecycle (§8). The holding Manager
+writes the record through a credential whose only presence row is that agent's key (Appendix B),
+heartbeats it like any record, and stops when the agent wakes or ends. A reader MUST treat an
+`asleep` agent as addressable: a direct message, a mention and a name lookup resolve to it. A
+reader MUST NOT treat it as running: it does not prove readiness, take a turn, or hold an
+anycast role. An `asleep` record past the liveness window reads `offline`, which says nobody is
+keeping it.
+
+A reader at or after this revision that meets a `status` it does not know MUST drop the record as
+today, and SHOULD report that once per key and status rather than on every heartbeat. A reader
+from before this revision drops an `asleep` record: to it the agent is absent, as an offline
+agent it never saw is today.
```

The `PresenceStatus` enum in `spec/cotal.schema.json:641-650` gains `asleep`. The schema file is
generated (`package.json:79`, `gen:schema`), so it changes with the type.

### SPEC diff (§13.9, §13.21 and Appendix B, with step 5b)

```diff
-The Manager cluster revision is 57. The closed `spawn` input accepts optional boolean
+The Manager cluster revision is <n>. The closed `spawn` input accepts optional boolean
```

where `<n>` is the revision 5b takes (section 4), with one paragraph after the revision-58 one:

```diff
+Revision <n> adds the targeted `sleep` and `wake` commands. Both take no input, ride
+`manager.lifecycle` in modes `owner` and `any`, and are granted wherever `despawn` is.
+`sleep` answers `{ name, lifecycleUid, sessionId, asleepAt, wakeBy?, keptUntil? }`;
+`wake` answers `{ name, lifecycleUid, sessionId, asleepForMs, conversation, interrupted?,
+storedCopiesFull? }`. A Manager MUST refuse `sleep` before any effect unless the seat is idle,
+holds no workflow turn, has no live children, runs on a runtime that declares how it sleeps, and
+(on the stop path) runs a connector that can continue the same conversation.
```

```diff
-`despawn`, `attach`, `input` and `interrupt` (§9), on its instance, the target owner pinned to the
+`despawn`, `attach`, `input`, `interrupt`, `sleep` and `wake` (§9), on its instance, the target owner pinned to the
```

(§13.21, `SPEC.md:6708`), and in Appendix B, the person-seat row (`SPEC.md:5261`):

```diff
-… and per command of `despawn`, `attach`, `input` and `interrupt` the instance-pinned request row in mode `owner` …
+… and per command of `despawn`, `attach`, `input`, `interrupt`, `sleep` and `wake` the instance-pinned request row in mode `owner` …
```

Appendix B also gains a `presence-keeper` row, with step 4:

```diff
+| `presence-keeper` | `$KV.cotal_presence_<space>.<owner>.<actor>` for exactly one sleeping agent; `$JS.API.INFO`; from step 6, `$JS.API.CONSUMER.INFO.DLV_<space>.dlv_<owner>-<actor>-<uid>` | own `_INBOX_<id>.>` only | one-shot, one hour; minted by the holding Manager (static/local issuer) or by `keepPresence` on its standing authority; never bound to the agent's lifecycle, never consumes or replies |
```

## 4. The Manager command document

Today: revision 58 (`implementations/manager/src/manager-service-contract.ts:1374`, SPEC §13.9
line 1168, where the prose still reads 57). Despawn row:
`implementations/manager/src/manager-service-contract.ts:1111`.

The next free revision adds two rows. Its number is not fixed here: #10893's A4.1 also advances
the document, so whichever of 5b and A4.1 lands first takes 59, and the other takes the next one.
Both rows follow `despawn`: `capability: "manager.lifecycle"`, `targeted: true`,
`modes: ["owner", "any"]`.

| Command | Input (closed) | Output (closed) |
|---|---|---|
| `sleep` | `{}` | `{ name, lifecycleUid, sessionId, asleepAt, wakeBy?, keptUntil? }` |
| `wake` | `{}` | `{ name, lifecycleUid, sessionId, asleepForMs, conversation, interrupted?, storedCopiesFull?: { limit } }` |

The target is the same triple `despawn` takes, and an asleep target resolves through the
`asleep` table as well as `agents` (`implementations/manager/src/command-dispatch.ts:314-320` reads
`agents` only). The CLI maps `sleep` and `wake` the way it maps `stop`
(`packages/workspace/src/control/manager.ts:88-97`).

Grants. `despawn` rides `SPAWN_OWNER_LIFECYCLE_COMMANDS` and `PERSON_SEAT_COMMANDS`
(`packages/core/src/endpoint-grants.ts:207`, `:228`). `sleep` and `wake` join both lists, so whoever
holds `despawn` holds them, and no new permission is added. That changes the rows the auth callout
mints, so the hosted auth deploys with 5b. The run driver's `despawn` row
(`packages/core/src/run-driver-grants.ts:147`) is not extended in this step. Run pause is a later
step.

**What an older side answers.**

- *Older Manager (one without the two commands):* the commands are not in its describe. The caller
  refuses before sending anything (`packages/core/src/endpoint-caller.ts:237`). The CLI prints
  "the Manager `<instance>` runs a release without `sleep`; nothing was sent. Update that Manager
  to put agents to sleep", and exits 2 with `TARGET_UNAVAILABLE`.
- *Older hosted side:* a host that validates the Manager through generated contracts refuses a
  cluster digest it did not generate, as `unsupported-version`, before any command is sent
  (`packages/core/src/browser-control.ts:105-110`). Whether the hosted backend uses that path is
  not visible in this repository. Either way, the rule is the one every earlier revision followed:
  the release with the new revision waits until the hosted side deploys it. Until then, a hosted
  caller gets its own refusal, and nothing runs.

What the hosted side deploys before which step: step 2 (its readers accept `asleep`), step 3 (it
fills in `rootExpiresAt`), step 4's remote half (`keepPresence`), and step 5b (the new revision
and the grant lists). Step 7 needs no cluster change, because the hosted runtime implements the
contract on its own side.

## 5. The store on disk

No third store. A sleeping seat lives in the record a supervised and adoptable seat already
writes: `.cotal/seat-records/<space>/<name>.json` (`implementations/manager/src/resume.ts:214-238`).
That record carries the full resume entry (`implementations/manager/src/preserved-resume.ts:241-312`),
with every secret by file reference and digest, never by value.

### `cotal-seat-record/v2`, the shape shared with #10893

The text below is the contract #10893 carries at `10db8715eb`, word for word, except its last
three sentences on `wakeBy` and `keptUntil`. This design narrows `wakeBy` to the credential bound.
Both documents must carry the same three sentences before the common reader step is filed. This
design adds no field to it. How this design uses each field is explained after it.

**Shared retained seat record ([#10988](https://github.com/Cotal-AI/Cotal/pull/10988)).** Use one strict `cotal-seat-record/v2` with unchanged v1 fields (`instanceId`, `supervise?`, `crashes`, `agent`), required `state: "live" | "asleep" | "ended"`, and optional top-level server-acknowledged `agentUid` (absent when unlinked). Require `sleep: { at: number, sessionId: string, reopen: boolean, sessionDigest?: string, wakeBy?: number, keptUntil?: number, reason?: string }` only when `asleep`. `reopen` declares whether wake reopens the saved conversation rather than unpausing a retained process. Require `sessionDigest` for a persisted `stop` conversation with `reopen: true`; omit it for a paused process. Record `keptUntil` when the runtime supplies a hold deadline, and `reason` when the runtime paused the seat without the Manager asking. `wakeBy` is the exact incarnation root's latest wake time for user-auth or delegated custody, and only that. `keptUntil` stays its own field: it is when the Manager renews a pause, not a wake deadline. Omit `wakeBy` when no credential bound applies, as for static auth.

`asleep` keeps the exact lifecycle and resume data, occupies its ID, holds the alias as a reservation, and does not count against the seat cap or Manager ceiling. Wake keeps the same run. For an exact sleeping lifecycle, the sleep writer may persist `ended` on a matched runtime `ended` report only after the ordinary terminal retirement and eviction complete. The permanent-ID path may also write `ended` after its exact terminal path settles. Unknown settlement holds the slot. An `ended` record has no `sleep`, cannot be adopted or resumed, and frees the alias. Keep terminal report time and reason in the existing terminal diagnostic path, not in `sleep` on an ended record. Compact after the independent launch reference is safe.

In the seat file `agent` retains the v1 entry shape, with no nested `agentUid`. In a `cotal-manager-resume/v3` transfer inventory, `agentUid` is optional on the corresponding live entry. Export it from the seat's top level and restore it to that level, after validation against the authority and exact lifecycle. Do not duplicate it inside `agent`; contradictory or unsupported shapes are held. Read v1 as live and unlinked and continue writing v1 for a plain live, unlinked seat. Deploy the common reader one release before either writer. Leave unknown versions or states alone: no adoption, cleanup or retirement. Malformed v1 keeps existing handling. On main, static custody can retire a lifecycle when its record does not parse (`implementations/manager/src/seat-custody.ts:189-198`, **main**).

The common reader remains gated until #10988 matches this contract. This is one version bump for the shared seat shape, even if the two Manager command revisions land in either order.

How this design uses the contract:

- The file is `.cotal/seat-records/<space>/<name>.json` (`implementations/manager/src/resume.ts:229-231`).
- `reopen` is true for a `stop` sleep and false for a `pause` sleep. On a `stop` wake,
  `sessionDigest` decides how Pi is relaunched. With a digest, the conversation was persisted, and
  wake uses `reopenSession`, which never recreates a missing conversation empty under the same
  id. If the saved conversation is gone, wake starts a fresh conversation under the same
  lifecycle and tells both the caller and the agent (section 1). Without a digest, the seat never
  took a turn, and wake uses `continueSession`.
- The sleep-time copy that `wake.conversationMoved: copy` needs is not a field. Its path is
  derived: `.cotal/seat-records/<space>/<name>.<lifecycleUid>.session`, beside the record, mode
  0600. Sleep writes it only under `copy`, and only when `sessionDigest` is set. Wake uses it only
  when it exists and its sha256 equals `sessionDigest`. A copy that is missing or differs is
  treated as no copy, and `conversationMoved` then refuses.
- "Holds the alias as a reservation" means a spawn under that name is refused while the seat
  sleeps. The hold is kept in the Manager's asleep table, not in the `NamesCapacity` reservation
  map, because that map counts in `occupancy().used`
  (`implementations/manager/src/names-capacity.ts:273-291`), and the contract says an asleep seat
  does not count against the seat cap or the Manager ceiling.
- A wake writes the record back as v1 when the seat is plain live and unlinked, and as v2
  `live` when it is linked.
- An `ended` record written from a runtime report has no `sleep`. The report's time and reason go
  to the existing terminal diagnostic path.
- The seat file is the one record of an asleep seat. The `cotal-manager-resume/v3` inventory
  carries live entries only, so `cotal down --preserve-state` leaves an asleep seat out of it and
  leaves its seat file and session copy where they are. Retained resume never starts it, and `up`
  finds it asleep from its seat file (see "Across a Manager restart").
- An updater restore below the reader floor is refused before install, reconcile or the old
  Manager's start, with "This Manager cannot resume this seat record. Upgrade the Manager. The
  record was kept."

### Across a Manager restart

The boot sweep reads active slots and takes back seats with a record
(`implementations/manager/src/managed-static-lifecycle.ts:885-916`). A static slot whose record
reads `asleep` is held as asleep: no adopt, no restart, no terminal, and the keeper starts again.
A user-auth Manager today writes seat records only at release
(`implementations/manager/src/preservation.ts:533-535`) and adopts only records with a
`.runtime-ref` (`:556-568`). It will read `asleep` records from the same directory at boot and hold
them the same way. A sleeping seat holds no process, so a Manager stop or `update` has nothing to
stop or release for it. The legacy update report lists `ps` rows (`implementations/cli/src/commands/update-continuity.ts:434-450`).
An asleep row will be listed under its own heading, "Asleep, kept", not as a seat that ends. The
report adds: "While this Manager restarts, its sleeping agents read `offline` to others; they
read `asleep` again once it is back."

`cotal down --preserve-state` leaves asleep seats out of the resume inventory and does not touch
their seat files, so retained resume never starts one. One change on main is required for `up`
to find them asleep. On a static-auth mesh, `up` resumes and then runs the post-adoption sweep
(`implementations/manager/src/preserved-resume.ts:354-355` calls `reconcileStaticLifecycles(true)`).
That sweep terminalizes every active slot the inventory did not adopt
(`implementations/manager/src/managed-static-lifecycle.ts:881-895`), and the seat-file check at
`:888` runs only when `postAdoption` is false. Left as it is, it would retire every asleep seat at
`up`. The post-adoption sweep therefore also holds an active slot whose seat file reads `asleep`
for that exact lifecycle, with the same check the ordinary boot sweep makes. A seat file that reads
`asleep` for a different lifecycle holds nothing, and the slot is handled as today. This keeps the
seat file as the one record (step 5b, cells 23 and 24).

### Update from a release without sleep, and back

- **Forward (v1 to v2).** Every v1 record reads as `live`, so nothing changes.
- **Back.** A reader from before v2 parses with a strict schema (`implementations/manager/src/resume.ts:219-225`),
  so a v2 record throws. For a static slot, `seatRecordFor` turns that throw into "the lifecycle is
  retired, not restarted" (`implementations/manager/src/seat-custody.ts:191-198`). A rollback would
  therefore retire every sleeping agent. So the order is:
  1. **Reader release.** It reads v1 and v2 and leaves what it does not know alone (rule 5). It
     writes v1 only. It also adds the updater preflight of rule 7, so that an update to an older
     Manager is refused before that Manager starts and can remove a record it cannot read
     (`implementations/manager/src/resume.ts:257-268`).
  2. **Writer release, one release later.** This step's `sleep`, and the permanent-ID writer, write v2.
  A rollback from the writer release to the reader release keeps every asleep record, unwoken and
  unretired, until the writer release returns. A rollback past the reader release is refused by
  the preflight while any v2 record exists.

## 6. The three requirements from the measurements on #10943

### Dropped channel posts on wake

Channel delivery keeps 1,000 copies per lifecycle and drops the oldest
(`packages/core/src/backup-config.ts:208`, `:238`, measured in #10943). A seat already learns that a
copy arrived on a full store: the delivery header carries the limit, and
`m.info.pending >= limit - 1` raises `stored-copies-full`
(`packages/core/src/endpoint-delivery-plane.ts:1126-1133`). That note is shown in `cotal_inbox`
(`extensions/connector-core/src/tool-specs-inbox.ts:489`, `:550-554`), but not in a Pi automatic
turn, which renders through `formatInjection` (`extensions/connector-core/src/control.ts:111`,
`extensions/pi/src/driver.ts:446`, `:468`).

On wake, the Manager reads the seat's delivery consumer before it starts the process. It reads
`num_pending` through a one-row grant. It has the same shape as the DM-consumer row that #10943
measured as giving the right count, but this row is for the delivery consumer, which #10943 left
denied and did not measure, so cell 7 measures it
(`$JS.API.CONSUMER.INFO.DLV_<space>.dlv_<owner>-<actor>-<uid>`), minted with the keeper
credential on the same terms. NATS does not report a discard
(`packages/core/src/endpoint-delivery-plane.ts:1125-1127`), so the count cannot be proved. What
can be proved is that the store is full: `num_pending` at or above the limit stamped on the copies
means older copies may have been dropped. The wake reply then carries `storedCopiesFull: true`
with the limit, the CLI prints it, and the first turn after wake starts with this notice, sent
through the driver's existing notice queue (`extensions/pi/src/driver.ts:155-164`):

> While you were asleep, your stored copies reached their limit of `<limit>`, so older channel
> posts may have been dropped. Channel history may still hold them: `cotal history <channel>`
> reads it.

When the store is not full, nothing is said. No exact dropped count is reported,
because no broker read proves one.

### The 90-day limit

The credential a wake depends on is the seat's own incarnation root. A user-auth seat and a
delegated seat (SPEC 13.16) connect through 300 s bearers that they exchange themselves from their
actor token. A delegated child receives that token in its handoff
(`packages/core/src/managed-handoff.ts:21-34`). Every agent exchange stamps the incarnation's root
on the bearer before signing it (`implementations/auth/src/service-exchange-routes.ts:283-286`,
through `implementations/auth/src/service.ts:1052-1054`). The bearer itself lasts 300 s at most
(`implementations/auth/src/ledger.ts:807`). The root is not the owner's ledger grant, which carries
no expiry and only admits or revokes. It is not the Manager's standing family either: those
credentials last at most 24 h (`implementations/auth/src/service.ts:403-405`), and the Manager
renews them for itself (`implementations/manager/src/credential-renewal.ts:667-700`). If that
family lapses, the Manager cannot serve `wake` until it renews it. That is a Manager failure, not a
bound on the sleep.

The root lives 90 days and is not renewed
(`implementations/auth/src/root-credential.ts:56-61`, applied at `:140`). An expired root refuses
the exchange with the expiry in UTC and a repair that depends on the seat's custody (`:125`,
repair text at `:65-74`, both from #10853). For a Manager seat that repair is to stop the seat and
spawn it again, so a new lifecycle starts. Until #10836 lands:

- `sleep` reads the root's expiry, and the credential bound is that expiry minus one hour. The Manager
  has no read of the root's expiry today, and it must not get one by minting the seat's bearer. The
  agent bearer exchange answers `{ token, owner, exp }`
  (`implementations/auth/src/service-exchange-routes.ts:302-303`), and its only caller is the
  seat's own `cotal agent-bearer`, which prints only the token
  (`implementations/auth/src/agent-bearer.ts:133-136`). For the Manager to read the expiry there,
  it would have to exchange the seat's actor token itself, and so hold a bearer that acts as the
  run. A delegated seat's Manager may not even hold the token after the handoff. The `{ bearer,
  sentinelCreds, authority? }` shape the earlier draft cited is the person's credential read
  (`packages/core/src/auth-provider.ts:588-592`), not this one.
- **The channel: the retained-agent validation the Manager already runs.** Sleep runs it as the
  wake does (`implementations/manager/src/preserved-resume.ts:667`). Its answer,
  `RetainedAgentAuthority` (`packages/core/src/auth-provider.ts:688-700`), gains an optional
  `rootExpiresAt` (epoch ms), read on the authority side from the lifecycle head's
  `currentCredentialId` and its credential row. `ensureRootCredential` reads the same row
  (`implementations/auth/src/root-credential.ts:112-128`). The read mints nothing and stamps
  nothing. When the incarnation has no root yet, because it never exchanged, the field is absent.
  That validation has two paths, and both carry it:
  - **Local:** `validateRetainedManagedAgent` (`implementations/auth/src/continuity.ts:137-167`)
    reads the auth store the Manager's process already opens.
  - **Remote:** `manager-retained-agent-validation` answers through
    `RemoteRetainedAgentValidationResult.authority`
    (`packages/core/src/remote-manager-authority.ts:201-214`), on the Manager's own standing
    authority. The host fills in the field.

  The Manager sends the actor token it already holds for that validation, as today. It is
  proof of the row, not a bearer, and no second party ends up able to act as the run.
  - A delegated seat's Manager hands the actor token into the handoff
    (`implementations/manager/src/seat-start.ts:937`) and may not keep it, so it takes the expiry
    from the enrollment answer instead. `RemoteManagedAgentEnrollmentResult.material` gains
    `rootExpiresAt` (`packages/core/src/remote-manager-authority.ts:376-392`), which the Manager
    records with the seat. The root is minted at the first exchange, after enrollment, so the
    enrollment answer carries a lower bound: the enrollment time plus 90 days. The real root is
    minted a little later and expires a little later, so a `wakeBy` taken from the bound is never
    past the real expiry. Sleep refreshes it through retained validation when the Manager still
    holds the token.
  - An older auth side omits the field. `sleep` then refuses: "this Manager cannot tell when
    `<name>`'s credential expires, so it cannot sleep it safely; update the auth service".
- `sleep` refuses with 24 hours or less left (section 1).
- The CLI prints "`<name>` can stay asleep until `<UTC>`".
- `wake` after `wakeBy` refuses as in section 1.

A static-auth seat's credential is renewed by the Manager from its seed
(`implementations/manager/src/credential-renewal.ts:524`). There is no root, so the credential
adds no credential bound to `wakeBy`. The renewal loop will include asleep seats.

| Custody | Credential bound that goes into `sleep.wakeBy` |
|---|---|
| Static-auth seat | none |
| User-auth seat on this Manager | its incarnation root's expiry minus one hour |
| Delegated seat (SPEC 13.16) | the same: its incarnation root's expiry minus one hour |

`sleep.wakeBy` is the credential bound above, and only that. The runtime's `sleep.keptUntil` is
kept on its own. It is when the Manager renews the pause (section 7, "Renewing a pause"), not a
time after which wake is refused. When the credential bound does not apply, `wakeBy` is omitted.
The CLI's "`<name>` can stay asleep until `<UTC>`" prints `wakeBy`, and is not printed when
`wakeBy` is absent.

A renewed pause does not renew the credential. The root lives 90 days and nothing renews it
(`implementations/auth/src/root-credential.ts:61`), so a user-auth or delegated seat on a `pause`
runtime can sleep at most until its `wakeBy`, however often its pause is renewed.

### The presence writer

Section 2.

## 7. Pi, and the runtime

Pi continues the exact session today. After a crash, it relaunches with `--session-id <id>`
(`extensions/pi/src/connector.ts:196`). For a manifest `continuity: exact` launch, it reopens an
existing session with `--session <id>`, which exits when there is none (`:190-195`). The extension
refuses a different session at start (`extensions/pi/src/extension.ts:232-233`, `:253-254`). The
session id is kept in a per-lifecycle state file (`extensions/pi/src/connector.ts:158-159`,
`extensions/pi/src/extension.ts:86-91`). `buildLaunch` removes that file at launch (`:220`), and
the extension writes it again at start.

A `stop` wake uses `reopenSession` when `sleep.sessionDigest` is set, so Pi never recreates a
deleted conversation empty under the old id. If the saved conversation is gone, wake starts a
fresh conversation under the same lifecycle and tells both the caller and the agent: it launches
Pi with none of `reopenSession`, `continueSession` and `resume`, so Pi mints a new session id
(`extensions/pi/src/connector.ts:192-198`) (section 1). If the file disappears between the check
and the launch, Pi's `--session` exits because there is no such session (`:190-195`). Wake then
checks the file once more and, when it is gone, takes the same fresh path. It uses
`continueSession` when there is no digest, which is a seat that never
took a turn. `sleep.reopen` itself is true for every `stop` sleep and false for a `pause` sleep.
Pi declares `supportsSleep: true`. The Pi extension serves `quiesce` from its driver state.

Every other connector leaves `supportsSleep` unset and is refused by name (section 1). That is
default-deny, the same rule as `supportsSessionContinuation` (`packages/core/src/connector.ts:459-461`).
The Manager never sends `quiesce` to a connector that does not declare `supportsSleep`. An older
connector's control server passes any op other than `shutdown` and `session` to its hook handler
(`extensions/connector-core/src/control.ts:270-279`), so sending it would be meaningless.

### The Runtime decides how a seat sleeps

How a seat sleeps is a property of the Runtime contract, not of the connector. The connector only
says whether it can continue a conversation, and only the `stop` path asks that. The Runtime
contract has no pause or resume today (`packages/core/src/runtime.ts:115-196`). It gains:

```ts
interface Runtime {
  /** How this runtime sleeps a seat. Absent: `sleep` refuses by name for this runtime. */
  readonly sleepPolicy?: "stop" | "pause";
  /** `pause` only. Freeze the seat's processes, keeping memory and disk. Resolves when the
   *  provider confirms the pause, with how long the provider keeps a paused seat and how long
   *  before that the Manager should renew it. */
  pause?(handle: AgentHandle): Promise<{ keptUntil?: number; renewMarginMs?: number }>;
  /** `pause` only. Thaw the same processes. Rejects with no side effect when it cannot;
   *  never starts the seat anywhere else. Resolves with no effect for a seat already running. */
  resume?(handle: AgentHandle): Promise<void>;
  /** Report a change the Manager did not ask for. The Manager watches every live seat on a
   *  `pause` runtime, since the provider can pause a running seat by itself. The runtime may
   *  drive `report` from its own reads (at a deadline it holds, plus a slow listing for anything
   *  unexpected); nothing requires a provider callback. */
  watchSleep?(handle: AgentHandle, report: (event: RuntimeSleepEvent) => void): () => void;
}
type RuntimeSleepEvent =
  | { kind: "paused"; at: number; reason: string; keptUntil?: number }
  | { kind: "ended"; at: number; reason: string };
```

- `stop`: the built-in `pty` runtime (`LegacyPtyRuntime`, `implementations/manager/src/runtime/pty.ts:24-25`). It
  stops the process and relaunches with session continuation (section 1), which is the computer
  path. The connector must declare `supportsSleep`.
- `pause`: freeze and thaw the same process. No connector continuation is needed, and the
  connector need not declare `supportsSleep`. `quiesce` is still sent when the connector serves
  it, so no turn starts across the pause. A `pause` runtime without `pause`, `resume` or
  `watchSleep` is refused when the Manager is built, as `supportsWorkClosure` is
  (`implementations/manager/src/seat-start.ts:274`).
- `pause` rejects: the seat stays `live`, the keeper is closed without writing, and the error is
  "`<name>` could not be paused (`<error>`); it is still running".
- `resume` rejects: the seat stays `asleep`, and the error is "`<name>` could not be resumed
  (`<error>`); it stays asleep". The Manager never falls back to a stop and a relaunch for a seat
  it froze, because the frozen process and a relaunched one would both hold the lifecycle.
- **A failed wake never moves the agent.** No runtime starts a sleeping seat anywhere else. That
  is the rule `spawnDelegated` already states for a create (`packages/core/src/runtime.ts:170-192`).

### Runtimes in this step and the next

| Runtime | What it can do today | `sleepPolicy` | When |
|---|---|---|---|
| built-in `pty` | stop and prove the exit (`implementations/manager/src/runtime/pty.ts:189`), and relaunch through the resume launch | `stop` | this step (pull request 5b) |
| tmux | spawn, stop, prove the exit (`extensions/tmux/src/runtime.ts:145`) and adopt (`:163`) | `stop` | the next step, as its own pull request after 5b. It needs only the declaration and its own cell, because the state machine is runtime-neutral |
| cmux | spawn, stop and prove the exit (`extensions/cmux/src/runtime.ts:157`) | `stop` | the same next step |
| herdr | spawn, stop and prove the exit (`extensions/herdr/src/runtime.ts:227`) | `stop` | the same next step |
| a sandbox runtime that can freeze | not in this repository | `pause` | pull request 7 defines the contract. The hosted side implements it |

Until tmux, cmux and herdr declare `stop`, a sleep there is refused with the sentence in section 1,
"runtime `<kind>` does not support sleep in this release". That is true of them: they could stop
and relaunch, but this release has not been checked on them. Every agent Cotal runs gets sleep by
the end of these steps. This step builds the computer path on `pty` with Pi first.

### The limit a runtime states

`pause` answers `keptUntil`, for example seven days after the pause for a provider that keeps a
paused sandbox that long. A runtime takes it from the provider's own record of the paused session,
once `pause` resolves, and may treat a missing value as a failed pause. `keptUntil` stays optional
in the contract, because not every runtime can state one. `sleep` stores it as `sleep.keptUntil`,
on its own. It does not go into `sleep.wakeBy` (section 6). It is when the Manager renews the
pause, not a time after which wake is refused. When `keptUntil` is absent, the Manager does not
renew, only the credential bound applies, and when that is absent too, the sleep has no stated
end. A `stop` runtime states no limit, because a stopped seat's files and session stay on disk.

### Renewing a pause

Before `sleep.keptUntil`, the Manager renews a sleeping seat on a `pause` runtime by itself, with
no caller. This is the one exception to "nothing wakes an agent by itself" (section 2). A renewal
keeps the keeper open and writing `asleep`, sends no `unquiesce`, takes no seat or ceiling slot,
and keeps `sleep.at`. It calls `resume` and then `pause`, and records the new `keptUntil`. If the
new `pause` rejects, or answers no later `keptUntil`, the seat wakes as an ordinary `wake` does
and stays live. A renewal is not a wake: it produces no wake result, no first-turn notice and no
`asleepForMs`.

- **When.** The runtime states the margin: `pause` answers `renewMarginMs` beside `keptUntil`, and
  the Manager renews at `keptUntil - renewMarginMs`. A provider that keeps a paused seat for seven
  days might state one day. The number belongs to the runtime, not to this design. A runtime that
  answers `keptUntil` without `renewMarginMs` is renewed at the midpoint between the pause and
  `keptUntil`. If a renewal fails before `resume` resolves, the Manager tries again at a tenth of
  the margin, until `keptUntil`. A Manager back from a restart renews any sleep whose renewal time
  has passed before it does anything else for that seat.
- **Why no one sees it.** The keeper is the only writer on the presence key throughout. The thawed
  process is still behind the gate `quiesce` set at sleep (section 1, step 3). It writes no
  presence record and surfaces no message, so it takes no turn. A copy it receives but does not
  surface is redelivered after its 60 s `ack_wait` (`packages/core/src/streams.ts:416`), and the
  DM consumer sets no delivery limit (`:412-419`). `quiesce` is not sent again. The gate is
  already up.
- **What it needs.** No keeper credential beyond the one the keeper already holds, and no capacity
  check, because the seat never leaves the asleep table.
- **A Manager that stops mid-renewal.** It finds the seat recorded as asleep. Its renewal calls
  `resume`, which resolves with no effect for a seat already running, and then `pause`.
- **Not past `wakeBy`.** The Manager does not renew past `sleep.wakeBy`. The seat could not wake
  then anyway. It stays asleep until `stop` or an `ended` report.
- **A failed renewal.** The new `pause` rejected or answered no later `keptUntil`. The seat wakes
  exactly as a `wake` does from step 1 of "A wake from a freeze" (section 1), except that `resume`
  has already run. The keeper is still the only writer at that point, because the gated process
  writes nothing until `unquiesce`. The Manager logs "`<name>` could not be paused again while its sleep was renewed
  (`<error>`); it is awake". With no idle trigger in this step, it stays awake until someone puts
  it to sleep, or until its runtime pauses it by itself (a `paused` report, below).

A successful renewal logs "`<name>`'s sleep was renewed until `<UTC>`". None of this was measured
on this branch. The hosted provider measurement behind it shows that a new pause gets a new full
keep counted from that pause, that the renewal is awake for about two seconds, and that process,
files and clock survive three pauses. A missed renewal was not measured.

### Reports from the runtime

- **`paused`, for a seat the Manager holds as live.** The Manager records the seat as asleep with
  `sleep.reason`, writes `asleep` through the keeper, and moves the seat to the asleep table. It
  logs "`<name>` was paused by its runtime (`<reason>`); it is asleep". If the seat was in a turn
  or held a workflow turn, the pause has already happened and cannot be refused. The turn relay
  stamps the turn as it does for a seat that died (`implementations/manager/src/turn-relay.ts:693-699`),
  so the turn ends at its deadline, and the next `wake` result carries `interrupted: true`. The
  first turn after wake says: "Your runtime paused you during a turn at `<UTC>`; that turn did not
  finish." The Manager never wakes such a seat by itself. It only renews its pause before
  `keptUntil`.
- **`ended`, for a sleeping seat whose runtime no longer holds it** (the provider's limit passed,
  or the sandbox is gone). The Manager first matches the report to that exact sleeping lifecycle
  by the runtime's own reference, independently of the report's text. Only then does it start the
  ordinary terminal for the lifecycle, as `stop` does. The seat record is rewritten as `state:
  "ended"`, with no `sleep` and with the time and reason beside it. That happens only after the
  retirement and a verified eviction (section 5, rule 3). While the settlement is unknown, the
  record stays `asleep`, and it keeps its alias and its occupancy. The presence record is deleted.
  An `ended` record holds no alias. The Manager logs "`<name>` ended while asleep (`<reason>`); its
  runtime no longer holds it". A later `wake` answers "`<name>` ended while asleep at `<UTC>`
  (`<reason>`)".
- A report the Manager cannot place (an unknown seat, or a lifecycle it does not hold) is logged
  and ignored. It never starts, stops or retires anything.
- The Manager assumes nothing about how soon a report arrives. A runtime may push reports or poll
  for them, for example by reading at a session deadline it holds and listing slowly for anything
  else. Until a `paused` report arrives, peers read `offline` for that seat (section 2, "Before
  the record is written"). With a polling runtime, that gap is about one read round trip. While a
  seat is live, the Manager acts on what it sees, the seat's own presence, and never on a report
  it is still waiting for.

The `stop` path built first (section 9) uses none of these methods, and the `pty` runtime
implements none of them. They are defined now, so the `pause` path is a runtime change and not a
change to the state machine.

## 8. Cells

Each cell runs on a real `nats-server` with the built CLI (`node bin/dist/cotal.js`), a private
HOME, COTAL_HOME, XDG_CONFIG_HOME and TMPDIR, every COTAL_* unset, `DO_NOT_TRACK=1`, and real Pi
from `extensions/pi/node_modules/.bin`, configured through `models.json` as
`bin/smoke/pi-standalone-spawn-live.smoke.ts:49-72` does. The provider is a local HTTP server in
the cell that serves the model `gpt-6.2-sol`, answers each turn, and records each request, so
"the DM is in the first turn" is read from the first recorded request after wake. No service is
installed or started outside the cell.

| # | Cell | Fails on |
|---|---|---|
| 1 | Acceptance: spawn Pi, sleep it, peer A (saw it) and peer B (joined later) each DM it, both see `asleep`, wake it | lifecycle UID changes, session id changes, a pid exists while asleep, either DM missing from the first turn, either peer reading anything but `asleep` |
| 2 | Sleep mid-turn | a sleep that succeeds while the driver is busy, or a process that stopped |
| 3 | Sleep a seat holding a workflow turn | any effect before the refusal |
| 4 | Sleep a Claude Code seat (`claude-opus-5-5`) | anything but the by-name refusal and exit 2 `UNSUPPORTED` |
| 5 | Sleep, restart the Manager, wake | the seat retired or adopted at boot, or `asleep` missing after the restart |
| 6 | Sleep on the reader-only release, roll back | (writer release) a sleeping record retired by the reader release |
| 7 | 1,001 posts while asleep | `storedCopiesFull` missing from the wake reply, or the notice missing from the first turn; and with 999 posts, either one present |
| 8 | Root lifetime shortened (as #10853's cells do), sleep, let it pass `wakeBy`, wake | anything started, or the refusal sentence missing |
| 9 | Wake at the seat cap | a process started, or the DM lost after the refusal |
| 10 | Keeper credential writes another agent's key | the broker accepting the write |
| 11 | `stop` a sleeping agent | an `asleep` record left behind, or the alias still held |
| 12 | `sleep` against a Manager from the release before 5b | anything sent, or a sentence other than section 4's |
| 13 | Delete the Pi session file while asleep, DM the seat, wake | a different lifecycle, the old session id reused (a session file recreated under it), `conversation` not `"fresh"`, `sessionId` in the result not the new process's, an exit other than 0, the CLI sentence or the first-turn notice missing, or the DM missing from the first turn |
| 14 | Change the Pi session file while asleep, wake, once under each `wake.conversationMoved` value | `copy`: the changed bytes continued, or `conversation` not `"copy"`. `refuse`: a woken process |
| 15 | A test `pause` runtime in the cell: sleep, DM the seat while frozen, wake; then report `paused` while idle (pushed, and again from the runtime's own poll after a delay), report `paused` mid-turn, report `ended` | the DM missing from the first turn after wake, a turn taken before `unquiesce`, two writers on the key, presence not `asleep` after a report, the Manager acting before a delayed report arrives, a turn not stamped, a wake that relaunches, or `ended` leaving the alias held |
| 16 | The test `pause` runtime's `resume` rejects | the seat started anywhere, or not still `asleep` |
| 17 | A delegated seat on the test `pause` runtime under user auth: sleep, check `sleep.keptUntil` against the runtime's answer and `sleep.wakeBy` against the seat's root expiry minus one hour alone; then shorten the Manager's standing lifetime below 24 h and sleep again | `wakeBy` taken from anything but the seat's root (in particular from `keptUntil`), `keptUntil` missing or not the runtime's answer, or a sleep refused because the Manager's standing credentials are short |
| 18 | Sleep a seat that spawned a child, then stop the child and sleep the parent | the first sleep succeeding, the child's lifecycle ending at any point, or the second sleep refused |
| 19 | Sleep a Pi seat on an open mesh | anything but the open-mesh refusal and exit 2 `UNSUPPORTED`, or any effect before it |
| 20 | Static auth: sleep, stop the Manager for longer than the seat credential's lifetime (shortened in the cell), start it, wake | the wake refused for an expired credential, or a credential not renewed before the probe |
| 21 | User auth: sleep, re-grant the agent while asleep, wake | anything started, or a sentence other than the grant-changed refusal |
| 22 | Sleep, then `cotal update` the Manager | the asleep record lost or retired, presence not `asleep` again after the restart, or the update report missing the "Asleep, kept" heading |
| 23 | Static-auth mesh, one asleep seat: `cotal down --preserve-state`, `cotal up` | the seat in the resume inventory, the seat started by the retained resume, the lifecycle not active after `up` (retired by the post-adoption sweep), or the seat not asleep after `up` |
| 24 | Static-auth mesh: a seat file that reads `asleep` for a different lifecycle than the active slot, then `cotal down --preserve-state`, `cotal up` | the slot held (it must be handled as on main, with no hold) |
| 25 | The test `pause` runtime states a short `keptUntil` and `renewMarginMs`: sleep, DM the seat and post on a channel it is in, let the renewal run, then a second one | a peer reading anything but `asleep` at any point, a change of `asleepSince` or `sleep.at`, a turn taken, a message surfaced or acked, `unquiesce` sent, `sleep.keptUntil` not moved to the new answer, or the success log missing; then after a real `wake`, either message missing from the first turn |
| 26 | The test `pause` runtime's second `pause` rejects during a renewal, and in a second run answers no later `keptUntil` | the seat not live afterwards, two writers on the presence key, no `unquiesce`, the seat record not `live`, or the failed-renewal log missing |
| 27 | Stop the Manager past a seat's renewal time on the test `pause` runtime, start it | no renewal before any other action for that seat, or the seat woken |
| 28 | Let `sleep.keptUntil` pass with no renewal (renewal disabled in the test runtime) and no `ended` report, wake | anything but a call to `resume`; when the test runtime then rejects, the seat not still `asleep` or a sentence other than "`<name>` could not be resumed (`<error>`); it stays asleep" |

## 9. Pull requests, in order

Each ships alone and passes its own cells. Steps 1, 2, 4 (static half) and 5a can start now. The
others wait as marked.

1. **Seat record v2 reader** (about 150 lines and a smoke). It reads v1 and v2, leaves what it does
   not know alone (section 5, rule 5), writes v1, and adds the updater preflight (rule 7). Shared
   with #10893, and whichever of the two lands first carries it. **Waits for** both designs to
   carry the section 5 shape word for word. Its first failing test is a hand-written v2 `asleep`
   file. On main, `readSeatRecord` throws on it (`implementations/manager/src/resume.ts:251-253`),
   `seatRecordFor` logs "the lifecycle is retired, not restarted"
   (`implementations/manager/src/seat-custody.ts:194-197`), and `removeSeatRecord` deletes it
   (`implementations/manager/src/resume.ts:262-266`). After the change, all three leave it alone.
   Cell 6, reader half.
2. **`asleep` presence value and readers** (about 250 lines). It adds the type, the reader rules
   from section 3, the warning sent once per key and status, the SPEC §6 text and the schema. No
   writer. **Can start now.** Its first failing test:
   `isPresenceRow({ card: { id: k, name: "a" }, status: "asleep", ts: 1, lifecycleUid: "u" }, k)`
   is false on main (`packages/core/src/subjects.ts:555`, `:589`) and must be true. The hosted
   side's readers must accept `asleep` before step 5b's writer ships.
3. **Root expiry for the Manager** (about 80 lines, auth). It adds the optional `rootExpiresAt` on
   `RetainedAgentAuthority` and on the enrollment material (section 6). It needs the hosted auth
   to deploy it.
4. **Keeper credential** (about 200 lines). It adds `presenceAsleepKeySubject`, the
   `presence-keeper` profile and builder, the static and local mint, and the SPEC Appendix B row.
   **The static half can start now**, with cell 10 on static auth. The remote half, the
   `keepPresence` operation (section 2), follows, and needs a hosted auth deploy.
5. **Sleep and wake, split in three:**
   - **5a. Connector side** (about 170 lines). It adds `quiesce`/`unquiesce` in connector-core and
     the Pi extension, served from the driver state, plus `supportsSleep` on Pi. While the gate is
     up the connector writes no presence and surfaces no message, also after a reconnect. No
     Manager caller yet. **Can start now.**
   - **5b. Manager side and the command document** (about 530 lines). It adds the state machine,
     the asleep table, the keeper's lifetime, the `sleep` and `wake` commands, the CLI verbs, the
     grants, and `sleepPolicy: "stop"` on `pty`. It also carries one required change of the
     post-adoption sweep: it holds an active slot whose seat file reads `asleep` for that exact
     lifecycle, with the boot sweep's check (section 5, "Across a Manager restart"). **Waits for**
     1 (released one release earlier), 2, 4 and 5a, and 3 for user auth. It is held for the hosted
     deploy of the new command document revision. That revision is the next free number when 5b
     or #10893's A4.1 lands, whichever is first, and is not fixed here. It also carries the fresh
     conversation for a conversation that is gone, with its result value, CLI sentence and
     first-turn notice. Cells 1-5, 8, 9, 11-13 and 18-24.
   - **5c. The moved-conversation policy** (about 120 lines). It adds `wake.conversationMoved` in
     the config, detection of a changed file by digest under both values, and the sleep-time copy
     under `copy` only. **Follows 5b.** Cell 14.
6. **Stored-copies notice on wake** (about 120 lines). It adds the keeper's DLV consumer-info row
   and the first-turn notice. Follows 5b. Cell 7.
7. **The `pause` path** (about 420 lines). It adds `pause`, `resume`, `watchSleep` and the
   reports, with the test runtime the cells use, and the renewal of a pause before `keptUntil`
   (section 7, "Renewing a pause"). No stock runtime implements it, and a hosted runtime takes it
   from here. Follows 5b. Cells 15 to 17 and 25 to 28.
8. **tmux, cmux and herdr** (about 60 lines and one cell each). Each declares `sleepPolicy: "stop"`.
   Follows 5b.

Steps 1, 2, 4 (static half) and 5a can land in any order. Step 5b needs 1 one release earlier,
plus 2, 4 and 5a. Steps 5c, 6, 7 and 8 need 5b. No step waits for the owner's answer on the
moved-conversation policy, because 5c builds both values.

## 10. Not in this step

Triggers (idle sleep, wake on a DM, wake on a mention), other harnesses, run pause and resume, a
hosted runtime's own `pause` implementation (pull request 7 defines the contract it implements),
sleep on an open mesh (section 2), and moving a sleeping agent between Managers.
