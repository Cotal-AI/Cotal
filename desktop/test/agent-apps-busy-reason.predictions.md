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
| T1 | Claude Code's sign-in #1 held; the stand-in keeps #1's progress callback; #1 is then refused; Sign in pressed again; #2 held and sends progress `#2 line` | #1's kept callback fires `#1 late line` with a claude.ai sign-in URL | Status `Finish signing in in your browser`; `.app-line` exactly `#2 line`; no Open sign-in page from #1's URL; no announcement from #1's frame | The same frame fired while #1 is still the current attempt: `.app-line` becomes `#1 late line`, and Open sign-in page appears |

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
