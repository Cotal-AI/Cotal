# Predictions: cancelling a service sign-in from the window

Written before the change and before any run. None was run first to see it fail. The cells are in
`desktop/test/agent-apps-sign-in-cancel.test.ts`. They drive the real `AgentApps` class, bundled for a jsdom window, on the
`PANEL` from `agent-apps-panel.ts`, with every request, announcement and progress frame recorded. The native test is in
`desktop/src-tauri/src/lib.rs`.

The base is main `28bca638`, which holds the service change (B1) as one squashed commit, so slice A's attempt numbers, the
announcer and the blocked-row rule are all present.

## The rule

- **The service attempt.** The window keeps the attempt the service sends on a sign-in's first `agent-app-progress` frame,
  `attempt` in the form `[A-Za-z0-9_-]{22}`, beside slice A's attempt number. It keeps it only while that number is current. A
  later frame never replaces it.
- **Where Cancel is.** Once the service attempt is known, the row and the app's own page both offer **Cancel**. It keeps its
  place while the sign-in is waiting, and a second press does nothing. Once the sign-in URL is known, **Open sign-in page** sits
  beside it. No action turns into
  a different action under the pointer, so Cancel is never replaced by Open sign-in page. A sign-in with no service attempt (an
  older service, or the local path) offers no Cancel. An attempt is taken only in the form `[A-Za-z0-9_-]{22}` with nothing
  after it: the pattern has no `m` flag, so `$` matches only at the end of the input, and an attempt followed by any ECMAScript
  line terminator (`"\n"`, `"\r"`, `"\r\n"`, U+2028 or U+2029) is refused.
- **A press, in the same frame.** Before any await, a press:
  - marks the row's line `data-pressed`;
  - announces "Cancelling the sign-in." through the press path (`{ again: true }`);
  - marks the activity `cancelling`, so Cancel is shown but does nothing on a second press;
  - re-renders.
  
  Then it sends `{ op: "agent-app-sign-in-cancel", attempt }` once.
- **What the answers show.** The sign-in's own request settles before the cancel's answer (the service answers a cancel only
  after the attempt has settled). The sign-in's own result changes the row: a `CANCELLED` refusal removes the activity, and Cancel
  with it, so between that refusal and the cancel's answer the row shows Sign in with no Cancel. The cancel's answer chooses what
  is said. The sign-in's own result is dropped when a newer attempt has started. The cancel's answer is dropped once any newer
  attempt for that app has started, settled or not: the panel keeps, per app, the newest attempt number started, which settling
  does not clear, and compares the pressed attempt against it.

  | Cancel answer | Row | Said |
  | --- | --- | --- |
  | `cancelled`, naming the pressed attempt | the activity is gone, so the row shows the app's own state again (Sign in, for an app still signed out), with no failed state, and the change is free | "The sign-in was cancelled. Nothing was signed in." |
  | `completed` | the normal signed-in result | the normal signed-in sentence |
  | `not-found` | whatever the sign-in's own result made it | "Cotal couldn't find that sign-in to cancel. It may already have finished." |
  | `UNKNOWN_OP` (an older service) | unchanged: still signing in; Cancel stays, and a further press does nothing for this attempt | "This background service can't cancel a sign-in. The sign-in ends when you finish it in your browser, or when it times out." |
  | `OPERATION_UNKNOWN` | unchanged | "Cotal couldn't confirm the cancel. If the sign-in is still waiting, it ends when you finish it in your browser, or when it times out." |

  "Cancelled" is said only on a `cancelled` answer naming the pressed attempt. No sentence names a minute count.

- **The native request.** `DesktopRequest` gains `agent-app-sign-in-cancel { attempt }`. Its `validate` accepts only the
  `[A-Za-z0-9_-]{22}` form. Its timeout is 150 s, not shorter than the bridge's 90 s (`bin/daemon/desktop-app-routing.ts:325`, in `cancelServiceSignIn`),
  so the window never says "couldn't confirm" before the bridge has decided.

### When every request slot is taken

The window has four request slots (`desktop/src-tauri/src/app.rs:596`), and a cancel takes one like any request
(`request_slots.rs:13-21`: only the watch and the ownership read are exempt). If all four are held, the cancel waits for a slot
in arrival order (`request_slots.rs:18-21`). Its 150 s limit starts only once it has one (`app.rs:139-140`). So a press with
every slot busy reacts in the same frame, as any press does, and its request stays pending. What it then says depends on how it
ends: an answer once a slot frees, or the native error if it is later dropped. It is never "cancelled" without a `cancelled`
answer.

This is a native wait, so the window cell (C9) checks the window's half: the press reacts in the same frame, with the request
still pending, and nothing is said until the request settles. The slot wait itself is a native fact, and stays as it is.

## Cells

| Row | State | Press | Expected | Control in the same cell |
| --- | --- | --- | --- | --- |
| C1 offered | Claude Code's service sign-in held; its first frame carries attempt `aaaaaaaaaaaaaaaaaaaaaa` and no URL; a second frame carries a URL | none | after the first frame, the row and the app's page each show Cancel; after the second, Cancel is still there, in the same place, and Open sign-in page sits beside it on both | the same sign-in, its frames carrying no attempt: no Cancel on the row or the page |
| C2 cancelled | as C1 | Cancel; the sign-in answers `USAGE_INVALID`/`CANCELLED`; the cancel answers `cancelled` `aaa…` | after the sign-in's refusal settles and before the cancel answers, the row shows Sign in with no Cancel; then the requests end with `agent-app-sign-in-cancel:aaaaaaaaaaaaaaaaaaaaaa`; the row is the app's own state again (Sign in), with no failed state; `busy` is false; the announcements end with "The sign-in was cancelled. Nothing was signed in." | the same sign-in refusal with the cancel answering `not-found`: the announcements never include "The sign-in was cancelled." |
| C3 completed | as C1 | Cancel; the sign-in answers signed-in; the cancel answers `completed` | the normal signed-in row and sentence; never "cancelled" | (C2 is its cancelled side) |
| C4 not-found | as C1 | Cancel; the sign-in fails `OPERATION_FAILED`; the cancel answers `not-found` | the failed sign-in row, as today; the announcements end with "Cotal couldn't find that sign-in to cancel. It may already have finished." | C2 |
| C5 older service | as C1, and the cancel is refused `UNKNOWN_OP` | Cancel | still signing in, with Cancel still shown; the announcements end with the older-service sentence; never "cancelled"; a second press sends nothing | C1's control: an older service sends no attempt, so no Cancel |
| C6 unconfirmed | as C1, and the cancel is refused `OPERATION_UNKNOWN` | Cancel | still signing in; the announcements end with the unconfirmed sentence; never "cancelled" | C2 |
| C7 late answer after a retry | sign-in #1 held with `aaa…`; Cancel pressed; #1 refused `OPERATION_FAILED`, its cancel answer held; Sign in pressed again, #2 held with `bbbbbbbbbbbbbbbbbbbbbb`; then #1's cancel answer `cancelled` `aaa…` is released | — | #2 still signing in, its Cancel naming `bbb…` (a press sends `agent-app-sign-in-cancel:bbb…`); nothing announced from #1's answer | the same answer released while #1 is still current: "The sign-in was cancelled. Nothing was signed in." is announced |
| C7b late answer after a completed retry | sign-in #1 held with `aaa…`; Cancel pressed; #1 refused `USAGE_INVALID`/`CANCELLED` (the activity is gone); Sign in pressed again, #2 with `bbb…`, which answers signed-in; then #1's cancel answer `cancelled` `aaa…` is released | — | the row is signed in; nothing is announced from #1's answer | C7's ordering, in the same cell: #2 still held when #1's answer arrives, and nothing is announced from it either |
| C8 same frame | as C1 | Cancel, read with no await; then a second press in the same frame | the line has `data-pressed`; the announcements end with exactly one "Cancelling the sign-in."; exactly one `agent-app-sign-in-cancel` request is sent, and it has not resolved | a press on Cancel with the stand-in answering at once: the same frame reaction, then the answer's sentence after it |
| C9 every slot busy | as C1, and the stand-in holds the cancel request unanswered, as a request waiting for a slot does | Cancel | in the same frame: the line has `data-pressed` and "Cancelling the sign-in." is announced; the request is pending; nothing more is said while it waits; still signing in | the request then released with `cancelled` `aaa…`: the cancelled sentence, said once |

| C10 attempt with a line terminator | Claude Code's service sign-in held, once for each suffix; its first frame carries `aaaaaaaaaaaaaaaaaaaaaa` followed by `"\n"` (LF), `"\r"` (CR), `"\r\n"` (CRLF), U+2028 (LS) or U+2029 (PS) | a press where Cancel would be | for each suffix: no Cancel on the row or the page, and no `agent-app-sign-in-cancel` request is sent. The cell prints `C10 suffixes LF=refused CR=refused CRLF=refused LS=refused PS=refused control=offered` | the same sign-in, its first frame carrying `aaaaaaaaaaaaaaaaaaaaaa` with nothing after it: Cancel on the row and the page |

`COUNT sign_in_cancel rows=11 wrong=0`.

### Native (`desktop/src-tauri/src/lib.rs`, beside the existing `validate` test)

- `agent-app-sign-in-cancel` with a 22-character attempt in the form validates.
- With 21 or 23 characters, a character outside the form, or an extra field, it does not.
- Its `timeout_seconds` is at least 90.

This host has no Rust toolchain, so the native test is written here and run by the lab.

## The existing tests

`rowView`'s signing-in case gains a second action only when the activity has a service attempt. The existing agent-apps tests
never send an attempt on a frame, so their rows keep one action and their results.

The desktop suite at a trial with current main: main's own count plus this lane's new tests, each passing, with the same skips.
