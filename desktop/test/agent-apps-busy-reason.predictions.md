# Predictions: an Agent apps row blocked by another app's change says why, and a late frame can't overwrite a retry

These were written before the change and before any run, and none was run first to see it fail. The cell file is
`desktop/test/agent-apps-busy-reason.test.ts`. It drives the real `AgentApps` class, bundled for a jsdom window, on the
`PANEL` from `agent-apps-panel.ts`, with every request and announcement recorded.

The apps are Claude Code (`claude`) and Codex (`codex`), both missing. The stand-in service answers Claude Code's install as
signed-out, so the window goes on to Claude Code's sign-in, which the cell holds open until it releases it.

"The reason" below means exactly: `Waiting for Claude Code's sign-in to finish.`

## How the keyboard reaches the button in this test

A real enabled `<button>` turns Enter and Space into a `click` itself: Enter on keydown, Space on keyup. The blocked row's button
is a real enabled `<button>`, so that native activation is the only keyboard path. There is no separate key handler.

jsdom 29.1.1 does not synthesise that click from a key: its `HTMLButtonElement` activation behaviour handles only form submit and
reset (`jsdom/lib/jsdom/living/nodes/HTMLButtonElement-impl.js`, `_activationBehavior`). So the keyboard rows check what jsdom can
show:

- the focused button is `document.activeElement`;
- it is not `disabled`, so a browser would deliver the key to it;
- then the `click` a browser makes from that key is dispatched on it.

The key-to-click step itself is checked on the real window, on the Ubuntu VM: Enter and Space each give exactly one announcement.
No cell calls a handler directly; every press goes through the button.

## Rows

| Row | State | Press | Expected | Control |
| --- | --- | --- | --- | --- |
| B1 | Claude Code's sign-in held | none | Codex row: `.app-line` is exactly the reason; its Install has `aria-disabled="true"`, is not `disabled`, and its `aria-describedby` includes that line's id. Claude Code row: status `Finish signing in in your browser`, and no `Waiting for` line | Nothing running: Codex has no `.app-line`, and its Install has neither `disabled` nor `aria-disabled` |
| B2a | as B1 | `click()` on Codex's Install | Right after the press, with no await: requests `[]`; announcements exactly `[the reason]`; the line still reads the reason and carries `data-pressed`; Codex shows no installing status | Same press, nothing running: requests `["agent-app-install:codex"]`; announces `Installing Codex.` |
| B2b | as B1 | `focus()` on Codex's Install, which is `document.activeElement` and not `disabled`; then the click Enter makes | Same as B2a: exactly one announcement | Same press, nothing running: requests `["agent-app-install:codex"]` |
| B2c | as B1 | `focus()` on Codex's Install, which is `document.activeElement` and not `disabled`; then the click Space makes | Same as B2a: exactly one announcement | Same press, nothing running: requests `["agent-app-install:codex"]` |
| B2k | as B1 | Codex's Install focused; the click Enter makes, then the click Space makes | Requests `[]`; announcements exactly `[the reason, the reason]`, one per press | Same press, nothing running: the first press sends `agent-app-install:codex` |
| B3 | as B1, Codex's detail open | `click()`, then the click Enter makes, then the click Space makes, each on the focused detail action (`document.activeElement`, not `disabled`) | The detail's action has `aria-disabled="true"` and is not `disabled`; the detail shows the reason; each press announces the reason once and sends nothing (3 announcements, requests `[]`) | Nothing running: the detail's Install is enabled, with no `aria-disabled` and no reason line; a click sends `agent-app-install:codex` |
| B4 | Claude Code installing, signing in or setting up chats; Codex updating; Codex opening its recovery folder | none, the other row rendered | The other row's line, exactly, for each: `Waiting for Claude Code to finish installing.` / `Waiting for Claude Code's sign-in to finish.` / `Waiting for Claude Code's chat setup to finish.` / `Waiting for the Codex update to finish.` / `Waiting for Windows to open the Codex folder.` (5 rows, 0 wrong) | After each is released: the other row has no reason line |
| B5 | Check again's list read held | none | Every row's action is truly `disabled`, with no `aria-disabled` and no reason line | B1, where the same row's action is `aria-disabled` and not `disabled` |
| T1 | Claude Code's sign-in #1 held; the stand-in keeps #1's progress callback; #1 is then refused; Sign in pressed again; #2 held and sends progress `#2 line` | #1's kept callback fires `#1 late line` with a claude.ai sign-in URL | Status `Finish signing in in your browser`; `.app-line` exactly `#2 line`; no Open sign-in page from #1's URL; no announcement from #1's frame | The same frame fired while #1 is still the current attempt: `.app-line` becomes `If the page didn’t open, choose Open sign-in page.`, and Open sign-in page appears |

The cell asserts each row's control with it, and prints `COUNT busy_reason rows=9 wrong=0`.

The busy app's own action stays natively `disabled`, as today. So does every action while Check again reads the list (B5).

## The existing agent-apps tests that read a button's `disabled`

Each is listed with why it keeps its result:

- `agent-apps-own-chats.test.ts:126` asserts the running app's own Set up chats is `disabled` while it runs. The running app's own
  action stays natively disabled, so this is unchanged.
- `agent-apps-fix-in-connection.test.ts:374` asserts Install is enabled with nothing running. Unchanged.
- `agent-apps-late-read.test.ts:90`, `agent-apps-failed-read.test.ts:79`, `agent-apps-completed-update.test.ts:70` and
  `agent-apps-codex-recovery.test.ts:90` count enabled buttons as `!button.disabled`. Each holds only list reads
  (`holdRead`/`holdNextRead`), never another app's action, so none of their views has a blocked row. Unchanged.
- `agent-apps.test.ts:33-34` compares `rowView(...)` exactly. `attempt` is optional on `Activity` and `rowView` never reads it,
  so its output is unchanged.
- `agent-apps-progress-kept.test.ts` reads `disabled` only on Connect, Sign in, Sync, Repair and Settings controls, none of them
  an Agent apps row. Unchanged.

The whole desktop suite keeps its result: 1496 tests, 1489 pass, 0 fail, 7 skipped at main. The new file adds its tests to
that count.

## Corrected after the first run

The keyboard rows (B2b, B2c, B2k and B3's keyboard presses) and the keyboard section above were corrected after the first run of
the cells, which ran against a version that also had its own `keydown` handler.

- **What was wrong:** with that handler, B2b's and B2c's controls predicted that a dispatched `keydown` on an enabled button
  sends the install. jsdom delivers no click from a key, so they sent nothing, contradicting this file's own keyboard section.
- **What changed:** the `keydown` handler was dropped, so native activation is the only keyboard path. The keyboard rows now
  dispatch the click the key makes, on the focused, enabled button.
- **What did not change:** the expected requests and announcements.
- **B2k is kept, not folded into B2b and B2c.** It is now the same press as B2b and B2c, twice in a row on one focused button, and
  it adds one fact they don't: a second press right after the first gives a second announcement and still no request.
- **The total was corrected too:** the line above first read `rows=10`, a miscount made when B2k was added. The table has always
  had 9 rows (B1, B2a, B2b, B2c, B2k, B3, B4, B5, T1), and none is missing.

## Corrected after the real-window check

- The keyboard section said the real window would show that Enter and Space each give exactly one announcement. What it showed: on a fresh window, the first press of each kind (pointer, Enter after focus, Space after focus) puts the reason in the window's live region and starts nothing. A second or third press right after leaves the live region unchanged, because the window's `announce()` skips a sentence the region already holds (`main.ts:38-41`).
- So B2k's "a second press gives a second announcement" holds for the calls these cells record, not for what the live region shows. The cells and their literals are unchanged.

## Revision: a repeated press is heard, and the pressed mark follows its reason (written before the change, not run)

### A repeated press re-announces, through a press-only path

The window's `announce()` set the live region through `text()`, which returns when the region already holds the sentence, so
a second press on the same blocked action was silent. It moves into its own module, `desktop/src/announcer.ts`, which
`main.ts` imports: `announceIn(region, message, options?)`.

- Without options it is as before: the region is set only when the text differs, so the polled notices that call it on every
  refresh are not repeated.
- With `{ again: true }`, the path only a person's press uses, a region that already holds the message is emptied, and the
  message is set again one animation frame later. A live region speaks on a change of its content. Emptying it and setting it
  in the same task can merge into no change at all, so the frame between them makes two separate changes.
- Any announcement made before that frame cancels it, so a later sentence is never overwritten by the repeat.
- Presses at least one frame apart each give one announcement. Two presses within one frame give one, since the second finds
  the region empty and sets it at once.

The blocked press in `agent-apps.ts` calls `host.announce(reason, { again: true })`; every other call is unchanged.

The Linux real window can't show repeats: the real-window check found that WebKitGTK sends no AT-SPI event for `#announcer`.
The proof for repeats is row R1, which drives the real module on a DOM node.

### The pressed mark is bound to the reason that was pressed

The window keeps the app and the reason a press found. A row's line is marked `data-pressed` only while that row's current
reason equals the pressed one, and the mark is dropped as soon as the reason changes or goes.

### The keyboard rows are named for what they do

The test DOM has no native key activation, so no cell can honestly press Enter or Space. B2b and B2c become one row, B2f: a
focused control activated by `click()`. B3's three presses are three such clicks. The Enter and Space claim rests on the
real-window check above, where the first press of each kind put the reason in the live region and started nothing.

### Rows

B1, B2a, B2k, B5 and T1 keep their expectations. B2k also checks that both of its presses reach the host with `{ again: true }`.

| Row | State | Press | Expected | Control |
| --- | --- | --- | --- | --- |
| B2f | as B1 | `focus()` on Codex's Install (`document.activeElement`, not `disabled`), then `click()` | requests `[]`; announcements exactly `[the reason]`, in the same frame | the same press with nothing running: requests `["agent-app-install:codex"]` and `Installing Codex.` announced |
| B3 | as B1, Codex's detail open | three focused `click()`s on the detail's action | 3 announcements of the reason, requests `[]` | as before |
| B4 | as before | as before | as before; the opening-recovery case now also renders after the folder opens, and Claude Code's row has no `Waiting for` line then, as the other four kinds check | `COUNT busy_reason_kinds rows=5 wrong=0` |
| P1 | Claude Code's install held; Codex's Install pressed; then the install answers signed out, and the window goes on to Claude Code's sign-in, held | none after the handover | Codex's line reads exactly `Waiting for Claude Code's sign-in to finish.` and has no `data-pressed` | before the handover, Codex's line reads `Waiting for Claude Code to finish installing.` and has `data-pressed` |
| R1 | a `role="status"` region holding `Installing Claude Code.`, in a jsdom window with animation frames | `announceIn(region, reason, { again: true })` 3 times, one frame apart | a MutationObserver counts the region's text becoming the reason exactly 3 times | the same region, then `announceIn(region, reason)` without the press path and one frame: 0 more |

`COUNT busy_reason rows=10 wrong=0`: B1, B2a, B2f, B2k, B3, B4, B5, T1, P1, R1. `COUNT busy_reason_kinds rows=5 wrong=0`.

This replaces the earlier `rows=9` total, and the earlier "Corrected after the real-window check" note on B2k. A repeated press
now changes the live region; R1 shows it.

## Revision: presses closer together than one frame are said once (written before the change, not run)

### The rule

Presses closer together than one animation frame are said once. Not every press can be heard: a live region speaks on a change,
and two presses within one frame leave no time between them for two changes.

`desktop/src/announcer.ts` keeps the pending repeat's message with its frame. A call for the message already waiting returns
before anything else, so the region stays empty until that frame and then becomes the message once. A different message still
cancels the waiting repeat and is written at once.

Before this, the second of two close presses cancelled the first's frame and wrote the reason back in the same task, beside the
emptying, so the change could merge into none. With the rule, the one announcement for both presses is the change after the
frame.

The `AgentAppsHost.announce` doc line and the changeset say the same. The changeset gains: "Presses closer together than one
screen refresh are said once."

### B2k drives the real announcer

B2k routes the panel's announcements, from just before its presses, into `announceIn` (imported from `../src/announcer.ts`) on
a `role="status"` region in a `pretendToBeVisual` jsdom window with `requestAnimationFrame` bound, as R1 does. The region
already holds the reason, as it does after an earlier press. A MutationObserver counts how often its text becomes the reason.

| Part | Presses | Expected |
| --- | --- | --- |
| close | two focused clicks on the blocked Codex Install, with no frame between them | right after both clicks the region is empty; after one frame it is the reason; it became the reason exactly once; requests `[]` |
| apart (control) | the same two clicks, one frame apart, on a fresh panel and region | it became the reason exactly twice; it ends as the reason; requests `[]` |
| idle (control) | one focused click with nothing running | the first request is `agent-app-install:codex` |

B2k's name becomes: `B2k: two presses less than a frame apart are said once, a frame apart twice, and neither sends anything`.
Its assertion message is exactly: `` `B2k and its controls: close=${close.became} emptyBetween=${close.emptyBetween} apart=${apart.became} sent=${close.sent + apart.sent}` ``,
which reads `B2k and its controls: close=1 emptyBetween=true apart=2 sent=0` when it holds.

It stays one row.

### Names that claimed more than their cell shows

The other click rows record the host's calls; they do not reach a live region. Their names now say what they observe:

- B2a and B2f: `${id}: ${label} on the blocked Codex Install asks the window to say the reason once, in the same frame, and
  sends nothing`.
- B3: `B3: Codex's own detail says the same, and each of three focused clicks asks the window to say the reason and sends
  nothing`.
- The file header says the clicks ask the window to say the reason, that B2k and R1 drive the real announcer, and that presses
  closer together than one frame are said once.

### Totals

`COUNT busy_reason rows=10 wrong=0`. `COUNT busy_reason_kinds rows=5 wrong=0`.

The desktop suite at a trial merge on main 988ac1ac: main's own count there plus 11 tests and plus 11 passes, 0 failed, and
the same skips as main. Revision f1 was +11 over that base, and this revision adds no test.

### Sentence map

| Sentence | Where | The line that makes it true |
| --- | --- | --- |
| "presses closer together than one animation frame are said once" | `announcer.ts` doc of `pending` and of `announceIn` | `if (waiting?.message === message) return;` before any write |
| "a different message still cancels the waiting repeat and is written at once" | `announcer.ts` doc of `announceIn` | `if (waiting) { cancelAnimationFrame(waiting.frame); … }`, then `region.textContent = message` when it differs |
| "`again` is for a person's press … presses closer together than one animation frame are said once" | `agent-apps.ts` `AgentAppsHost.announce` doc | `act()`'s blocked branch is the only `{ again: true }` caller, and `announceIn` as above |
| "That action can still be pressed: a click, Enter or Space says why it waits and starts nothing." | changeset (unchanged) | a click: B2a, B2f, B3; Enter and Space: the button stays enabled (`setActionState`) and the real-window check |
| "Presses closer together than one screen refresh are said once." | changeset | the `waiting?.message === message` return; B2k close |
| B2k's name | test | the close, apart and idle parts above |
| B2a, B2f and B3 names: "asks the window to say the reason" | test | they assert the host's recorded `announce` calls |
| the header | test | B2k and R1 import `announceIn`; the other click rows read the recorded calls |

## Revision: the first press on a new reason marks its frame (written before the change, not run)

### What was missed

When the region held a different sentence, the first press wrote the reason at once and left nothing waiting. A second press in
a separate task before the next frame found the reason already there, emptied the region and set it again a frame later. So two
presses less than one frame apart could be heard twice. B2k did not see it: its region already held the reason, and both clicks
ran in one task.

### The rule now

`announceIn` with `again`, for a sentence the region does not hold, writes it at once and leaves a one-frame mark: a pending
entry for that sentence with nothing left to write. A second call for the same sentence inside that frame finds the mark and
returns. The frame clears the mark and writes nothing. A press after the frame repeats, as before. A different sentence still
cancels any pending entry or mark and is written at once. A call without `again` leaves no mark, as before.

### Rows

B2k is split in two, and the total becomes eleven rows.

| Row | Start | Presses | Expected |
| --- | --- | --- | --- |
| B2k | the region holds `Sign in to Claude Code in your browser.`; the frame is one the cell fires itself | two focused clicks on the blocked Codex Install, with a macrotask (`setImmediate`) between them, both before the frame fires | the region became the reason exactly once after the two presses; still once after the frame fires; it ends as the reason; requests `[]` |
| B2k control, same cell | the same region, after that frame | one more focused click, then the frame fires | the count becomes exactly 2, so the counter sees a repeat |
| B2k idle control | nothing running | one focused click | the first request is `agent-app-install:codex` |
| B2r | the region already holds the reason (the earlier B2k) | two clicks with no frame between, then the same two a frame apart | once and twice, as before; requests `[]` |

B2k's name: `B2k: from another sentence, two presses in separate tasks before one frame are said once, and a press after it again`.
Its assertion message is exactly:
`` `B2k and its controls: close=${close} afterFrame=${afterFrame} again=${again} sent=${sent}` ``, which reads
`B2k and its controls: close=1 afterFrame=1 again=2 sent=0` when it holds.

B2r's name: `B2r: from the reason already shown, two presses less than a frame apart are said once, a frame apart twice, and
neither sends anything`. Its message is the earlier B2k message with `B2r` in place of `B2k`.

R1 is unchanged: its region holds a different sentence, so its first press now leaves a mark, which the frame between presses
clears. It still counts 3 pressed and 0 plain.

`COUNT busy_reason rows=11 wrong=0`: B1, B2a, B2f, B2k, B2r, B3, B4, B5, T1, P1, R1. `COUNT busy_reason_kinds rows=5 wrong=0`.

The desktop suite at a trial merge on current main: main's own count plus 12 tests and plus 12 passes, 0 failed, the same
skips. The earlier revision was +11, and B2r adds one test.

### Sentence map

| Sentence | Where | The line that makes it true |
| --- | --- | --- |
| "Presses closer together than one animation frame are said once" | `announcer.ts` docs; `agent-apps.ts` `AgentAppsHost.announce` doc | the first press on a new sentence leaves a mark for one frame, and a repeat finds the mark or the waiting write and returns |
| "a different sentence cancels any pending entry or mark and is written at once" | `announcer.ts` doc | `cancelAnimationFrame` of the pending frame, then the write |
| "Presses closer together than one screen refresh are said once." | changeset (unchanged) | as above; B2k and B2r |
| "That action can still be pressed: a click, Enter or Space says why it waits and starts nothing." | changeset (unchanged) | a click: B2a, B2f, B2k, B2r, B3; Enter and Space: native activation on the enabled button and the real-window check |
| B2k's and B2r's names | test | their parts above |
| B2a, B2f, B3: "asks the window to say the reason" | test (unchanged) | they assert the host's recorded calls |
| R1: "the press path makes the live region say the same reason again, and the plain path does not" | test (unchanged) | 3 pressed, 0 plain |
| the header: "B2k and R1 drive the real announcer module" | test | B2k, B2r and R1 import `announceIn`; the header names all three |

## Revision: the promise says what the mechanism does (written before the change, not run)

### The rule, as `announceIn` keeps it

A press either writes the reason at once (when the region holds another sentence) or empties the region and writes the reason
at the next animation frame (when it already holds it). Either way it leaves an entry until that frame. Every further press for
the same reason before the next animation frame finds the entry and adds nothing, so those presses are said once. A press after
that frame says the reason again.

That is a rule about animation frames, not about time. Two presses less than one refresh interval apart that fall on either
side of a frame are two announcements. The earlier wording ("presses closer together than one animation frame", "closer
together than one screen refresh", "less than a frame apart") promised a duration the mechanism does not keep. It is
withdrawn here, and the earlier revisions that use it are superseded by this one.

### What changes

No code line changes. Only these words do:

- The changeset loses "Presses closer together than one screen refresh are said once." and keeps "That action can still be
  pressed: a click, Enter or Space says why it waits and starts nothing."
- `announcer.ts`, the `pending` doc and the `announceIn` doc, and `agent-apps.ts`'s `AgentAppsHost.announce` doc say: "Presses
  before the next animation frame are said once, and a press after it says the reason again."
- The test file header says B2k, B2r and R1 drive the real announcer, where presses before the next animation frame are said
  once.
- B2k: `B2k: from another sentence, two presses in separate tasks before the next frame are said once, and a press after it again`.
- B2r: `B2r: from the reason already shown, two presses before the next frame are said once, with a frame between them twice,
  and neither sends anything`.

The assertion messages, the cells and their literals do not change.

### Totals

`COUNT busy_reason rows=11 wrong=0`, `COUNT busy_reason_kinds rows=5 wrong=0`, as before. The desktop suite keeps its counts at
the same base: main's own plus 12 tests and plus 12 passes, the same skips.

### Sentence map

| Sentence | Where | The line that makes it true |
| --- | --- | --- |
| "the sentence a press last asked for, until the next animation frame: a write still waiting for that frame, or a mark left by a write made at once" | `announcer.ts` `pending` doc | `pending.set(…, requestAnimationFrame(() => { pending.delete(region); … }))`, in both branches |
| "Presses before the next animation frame are said once, and a press after it says the reason again." | `announcer.ts` `pending` and `announceIn` docs; `agent-apps.ts` host doc | `if (waiting?.message === message) return;` while the entry stands; the frame's `pending.delete(region)` ends it, so the next press takes the write or the empty-and-rewrite path |
| "a different message cancels the frame and is written at once" | `announceIn` doc | `cancelAnimationFrame(waiting.frame)`, then `region.textContent = message` |
| "That action can still be pressed: a click, Enter or Space says why it waits and starts nothing." | changeset | a click: B2a, B2f, B2k, B2r, B3; Enter and Space: native activation on the enabled button, and the real-window check |
| B2k's name | test | two presses with a macrotask between, before `fire()`: once; one more press after `fire()`: twice |
| B2r's name | test | no frame between the presses: once; `await live.frame()` between them: twice; requests `[]` |
| the header | test | B2k, B2r and R1 import `announceIn` |

The word "refresh" stays where it names a status refresh, not a time ("a notice that a refresh repeats is not spoken again",
`announcer.ts`), and in the host and panel code it names the list read. Neither is a time claim.
