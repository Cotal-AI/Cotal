# AGTEC-9453: telling the person why an update was refused (design note)

Read only, with no product code. Base: main 73a9d893008abc241eecdb88b61c74286da130e6. Every file:line below is at that
commit. A claim marked [inferred] was not read from a source.

## 1. Today's path

The worker records three refusal codes, each at stage check with changed no:

- `held` is recorded at package-update :288, :337, :375, :383 and :401: a deb hold or a version pin keeps the target back,
  or the rpm policy excludes it.
- `opted-out` is recorded at :121, when the plain install unit runs while automatic installs are off.
- `unresolved` is recorded at :103, :115, :362 and :393, when last-install names an install that no pointer proves, by
  unresolved() :79-85.

The reader sends every refusal as one word. linux_update_read.rs latest_view :186-187:

```
        // Every refusal reads the same for now: the window says the update didn't start, whichever policy refused it.
        (Some("refused"), _) => return phase_view("failed", None, Some("refused")),
```

The run's code is in `run.code`, and the match ignores it.

The window has one sentence for it. app-update.ts:

- LINUX_FAILURE_REASONS :77-87 holds "refused" (:83);
- LINUX_FAILURE_SENTENCES :96-109 has `refused: "The update didn’t start."` (:102), the same text as `unsupported` (:101);
- linuxPhaseSummary renders a failed view as `LINUX_FAILURE_SENTENCES[state.reason]` (:438);
- linuxResolveAction :198-201 offers nothing for it;
- linuxNeedsCheckAgain :207-213 leaves the button at "Check now".

The shared cases, desktop/src-tauri/installers/linux-update/test/result-cases.json:

- failureReasons :26-36 holds "refused" (:32);
- failureSentences :50-60 has `"refused": "The update didn’t start."` (:56);
- refusalSentences :61-66 holds the CLI's words for each code. They name a command or the package tools, for example
  "An administrator can approve an update with `cotal update --self`." for opted-out. The window must not show these. The
  CLI reads them in update-linux-reading.ts :53-63 and :203, and keeps them.

The crossing cell, linux_update_view_cases.rs:

- :93-96 holds two cases, "refused run, opted-out" and "refused run, held", each expecting `accepted("failed",
  Some("refused"))`, action false;
- :97-98 holds the paused case, built by paused() :76-83;
- views_for_the_window :125-129 asserts that every failureReasons word has a case.

How an unresolved refusal reads today:

- An unresolved refusal is written only while unresolved() is true. That means either last-install names an unproven
  install, or a pointer is not one exact pointer.
- record_view_with returns the pause before it reads the newest run, so the refusal itself is never the view:
  - a pointer that is not one exact pointer gives the paused view, at read.rs :118-122 (the `Pointer::Invalid` branch);
  - a pending, unproven install gives the paused view through the pending branch, at :132-144.
- The pause does not read as paused in three cases:
  - The app cannot read a pointer that the worker, as root, can read. The pointer is `Pointer::Unknown`, so the window shows
    `unreadable-result` with Install as administrator. That is the window's own fact, and it says nothing about the pause.
  - Two runs share the newest start and no ended-installed pending run is found first. latest() gives Err, so the window
    shows `unreadable-result`.
  - Automatic installs are off. The view is the paused view, but linuxPhaseSummary :435 says LINUX_PAUSED only when
    `state.policy === "on"`. With the policy off it says LINUX_UNCONFIRMED_FINISH, "Cotal couldn’t confirm whether the
    update finished. It may have changed the installed Cotal.", which never says installs are paused. Install as
    administrator is still offered. This is outside this issue; I'm noting it for you.
- An unresolved refusal reaches latest_view's refused arm only when both pointers now agree and the refusal is still the
  newest run. The worker never leaves that state: an administrator install that ends the pause is a newer run. A hand-edited
  pointer could leave it. [inferred from the write sites above]

## 2. The options

Option (a): each code crosses as its own failure reason. In latest_view, `held` and `opted-out` are sent as their own words;
`unresolved` is sent as the paused view; `refused` is retired.

- The table: one table, failureReasons and failureSentences, which both sides already answer to. Nothing new is added to
  the view's shape.
- Older windows: none receive the new words. The window and the Rust reader ship in the same binary, because the frontend
  is compiled in (tauri.conf.json :10 `"frontendDist": "../dist"`). The worker that writes the codes ships in the same
  package. So no window ever reads a view from a newer reader. The CLI reads run files, not views, and already tells the
  codes apart, so it is unaffected.
- The coverage assert (view_cases.rs :125-129) then needs a case for `held` and one for `opted-out`. Those replace the two
  `refused` cases. `refused` leaves failureReasons, so it needs no case.
- `unresolved` is not added to failureReasons. Sending it as the paused view matches the worker's gate wherever it is read.
  A word the real readers would only reach through a hand-edited pointer would need an artificial case, which is weaker.

Option (b): `refused` stays, and a new closed field names the code.

- The table: a second table is needed, the refusal words, for the window to read the field against. The window's sentence
  then depends on two fields. UpdateView (update_view.rs :3-27) gains a field, parseAppUpdate gains a validation rule, and
  the views file gains a key.
- Older windows: as in (a), there is no skew.
- The coverage assert needs a second loop over the new table.

My pick is (a): one closed list, one sentence per word, and no change to the view's shape.

## 3. Window sentences, one per code (drafts for you to pick from)

These are written for a person and contain no command. Each says what the person can do.

- `held`:
  - Draft 1: "Cotal didn’t update because this computer’s package settings keep the installed version. An administrator has
    to remove that hold before Cotal can update."
  - Draft 2: "An administrator has held Cotal at its installed version, so it didn’t update. The hold has to be removed
    before Cotal can update."
  - Draft 1 covers a version pin as well as a hold, because both read as `held` (package-update :288 `$selection == hold ||
    $candidate != "$target"`). Draft 2 says only "held". I pick Draft 1.
- `opted-out`:
  - "Automatic updates are off, so Cotal didn’t update. Choose Check now, then Update, to install it with an
    administrator’s approval."
  - Why this action works: with the policy off, the window's Update sends admin-install (decide.rs install_mode :120-122),
    which never refuses as opted-out. Update shows only on an available update (apply_action :161-166), so the sentence
    names Check now first. Turning automatic updates on is the other way, and the sentence can name it instead if you
    prefer.
- `unresolved`: no new sentence. It reads as the paused view, with the existing LINUX_PAUSED or LINUX_UNCONFIRMED_FINISH.

One file, two sentences per code: result-cases.json would hold `failureSentences.held` (the window's) beside
`refusalSentences.held` (the CLI's). Each key names its reader, and the CLI's R5 compares only its own list
(update-linux-package-result.smoke.ts :163), so neither reader changes the other's words.

## 4. Unsupported prerequisites

Today every word in unsupportedReasons reads "Automatic updates aren’t available on this Linux system.". That comes from
LINUX_UNSUPPORTED_SENTENCE :91, used at :187 (the request errors) and :434 and :497 (the views).

Per-word drafts, with what the person can do:

- image-based: "Cotal can’t update itself on an image-based Linux system. Update it with your system’s own update tool."
- no-systemd: "Automatic updates need systemd, which this system doesn’t run. Install updates with the Cotal package."
- no-polkit: "Automatic updates need the system authorization service. An administrator can install it."
- no-apt: "Automatic updates need APT on this system. An administrator can install it."
- no-dnf: "Automatic updates need DNF on this system. An administrator can install it."
- unknown-format: "Cotal couldn’t tell how it was installed. Reinstall it from the deb or rpm package for this system."

I'd keep this out of this issue. It is a different phase (`unsupported`, not `failed`), it has two call sites (views and
request errors), and none of its words is a refusal. It is its own small issue with the same shape: one sentence per word,
in failureSentences' neighbour `sentences`, or a new `unsupportedSentences` key.

## 5. Order with deb slice 1

Both this change and slice 1 edit result-cases.json (failureReasons, failureSentences), app-update.ts (the two sets) and
the crossing cell. Slice 1 adds `busy`; this change adds `held` and `opted-out` and retires `refused`. This change also
edits read.rs latest_view, which slice 1 does not.

I agree with your default: slice 1 first, then this. Slice 1 is the user-visible fix for the lock (AGTEC-9388 is High), and
it waits only on #13412. This change would rebase onto slice 1's two added lines in each list, which are separate hunks.

## 6. Cells, predicted

The crossing cell (view_cases.rs and linux-update-views.cell.ts), counted from today's 24 views and 26 tests:

- "refused run, opted-out" is replaced by a case expecting `accepted("failed", Some("opted-out"))`, action false, with the
  sentence `failureSentences["opted-out"]`.
- "refused run, held" is replaced by a case expecting `accepted("failed", Some("held"))`, action false, with the sentence
  `failureSentences.held`.
- A new case, "refused run, unresolved, read as the newest run, reads as paused", seeds the refusal as the newest run with
  no pending install. It expects `{phase: unconfirmed, reason: null, unresolved: true}`, action true. The existing paused
  case stays.
- The totals become 25 views and 27 tests, with "21 of 21 accepted views compared, 0 unequal" (one more accepted view).
  Counted after slice 1, add slice 1's busy case.

Window rows (app-update.test.ts):

- The parse loop at :484-487 covers `held` and `opted-out` through failureReasons. A new row asserts that
  `{phase: "failed", reason: "refused"}` is now refused by parseAppUpdate, since `refused` leaves the set.
- A render row for each of held and opted-out checks the exact failureSentences text, that linuxResolveAction is
  undefined, that linuxNeedsCheckAgain is false (the button stays "Check now"), and that no command shows: no backtick, and
  no "cotal update".
- The Rust unit test in read.rs: a refused run with each code. held and opted-out give failed with that word; unresolved
  gives unconfirmed with unresolved true.

## 7. Open for you

- (i) Option (a) or (b). My pick is (a).
- (ii) The held and opted-out sentences.
- (iii) Whether unsupported's per-word sentences become their own issue. My pick is yes.
- (iv) The automatic-off pause wording in section 1, which never says "paused". It is outside this issue, and I'd file it
  on its own if you agree.
