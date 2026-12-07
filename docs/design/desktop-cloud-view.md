# Cotal Cloud in the desktop app

**Status:** Proposed, fourth draft after five reviews. Nothing here is built. The Cloud side of the sign-in handoff is merged on Cloud and not yet live. The window trial has not chosen a shape.

The desktop app shows the live Cotal Cloud site inside its main window. It keeps Tauri 2 and the system web view. The installer contains no copy of the site, so a Cloud deployment needs no app release. When the view holds a saved copy, how soon a new deployment shows is the site's own update behaviour. Cloud in the app needs macOS 14 or later, Windows or Linux. Web push, passkeys, downloads inside the view and a bundled browser engine are outside this release.

## Decided since the first draft

- The Cloud page never loads in the web view that holds the local screens. The one-web-view shape is out.
- What may load is decided by the address alone. The first version takes over no system delegate.
- Only `https://cotal.cloud` loads as the page of the view. Sign-ins recorded under the older `https://cloud.cotal.ai` address get the view too.
- The sign-in handoff uses the routes and signals agreed with Cloud, listed under "The sign-in handoff".
- A session made by the handoff is an app session. It cannot approve, pay or change how the person signs in. Those actions open the system browser.
- macOS 13 gets no Cloud view. Home keeps **Open dashboard** there.

Decided in the third draft:

- The address rule has two gates: before a load starts, and when a page load commits. It has no exception. The Cloudflare check is framed only by Cloud's sign-in page, which the app never shows.
- On Windows and Linux the app adds listeners of its own beside Wry's: frame loads and external schemes on Windows, failed loads on both. It replaces nothing Wry set, and it adds nothing on macOS.
- The system browser opens only for pages on Cloud. A link from Cloud to another site does nothing in the first version.
- The background service reports a lasting identifier for each sign-in. A Cloud store belongs to one identifier, and the app deletes every other Cloud store.
- The view signs in with one handoff at the start of every app run. Native code counts handoffs per sign-in, not per page load.
- The updater's window check is changed only if the trial reproduces a failure in the chosen shape.

Decided in the fourth draft:

- A Cloud page cannot open the system browser by itself. A new-window request shows one line in the app's own strip with **Open in browser**, and the browser opens on that click. The one-per-second rule is gone.
- The address rule covers documents, the page and its frames, and says so. Blank and inline frames load, because they hold only what the document that made them wrote. What a loaded page fetches is Cloud's content policy, not this rule.
- The view refuses every permission request: camera, microphone, screen capture, location, notifications.
- The sign-in identifier is the fingerprint the service already derives for the Manager binding. No new field is saved, and sign-ins made before this change have one.
- A store is deleted only on a definite answer from the service, never on a missing or unreadable one.
- The app reads the sign-in from the status watch it already keeps and sends the service one new request, the code request. Neither counts in the wait before an update.
- On Windows the Cloud view gets a parent of its own inside the main window. Parking a discarded view is out.

## The app today

[`desktop/package.json`](../../desktop/package.json) pins the JavaScript API at 2.12.4. [`desktop/src-tauri/Cargo.lock`](../../desktop/src-tauri/Cargo.lock) pins Rust Tauri at 2.12.5 and Wry at 0.57.1. [`desktop/src-tauri/tauri.conf.json`](../../desktop/src-tauri/tauri.conf.json) declares one initially hidden 880 by 660 window with bundled pages and `frame-src 'none'`. [`desktop/index.html`](../../desktop/index.html) defines the local Home, Agent apps and Settings tabs. [`desktop/src-tauri/capabilities/default.json`](../../desktop/src-tauri/capabilities/default.json) grants `core:default` and `deep-link:default` to the `main` window and declares no remote grant. [`desktop/src-tauri/src/app.rs`](../../desktop/src-tauri/src/app.rs) registers the app commands separately from that file, and registers the shell and opener plugins with their defaults.

[`desktop/index.html`](../../desktop/index.html) labels the Home action **Open dashboard**. [`desktop/src/main.ts`](../../desktop/src/main.ts) builds the dashboard address from the selected account or verified space, then opens the system browser. `isCotalCloudIdp` in [`desktop/src/model.ts`](../../desktop/src/model.ts) treats both `https://cotal.cloud/api/auth` and `https://cloud.cotal.ai/api/auth` as Cotal Cloud.

[`desktop/src/main.ts`](../../desktop/src/main.ts) calls the native `daemon_request` command. Progress arrives on a Tauri channel; the final result is the command's own return value. [`desktop/src-tauri/src/app.rs`](../../desktop/src-tauri/src/app.rs) validates the request, starts the packaged `daemon desktop` client and writes a JSON line to its input. The client in [`bin/daemon/desktop.ts`](../../bin/daemon/desktop.ts) routes operations to the background service over a peer-checked Unix socket on macOS and Linux and a named pipe on Windows ([`bin/daemon/client.ts`](../../bin/daemon/client.ts)). The signed-in service session stays with the background service, as [`desktop/README.md`](../../desktop/README.md) describes.

Six facts about the pinned versions shape everything below. They were read in the Tauri 2.12.5, Wry 0.57.1, opener 2.7.2 and shell 2.6.0 sources.

1. Tauri puts `window.isTauri` and `__TAURI_INTERNALS__.invoke` into every main-frame document of a web view it manages, whatever the capability file grants. The capability file grants to the window, which covers every view in it.
2. The shell and opener plugins each add a click handler to every managed view. It swallows a plain left click on an `http`, `https`, `mailto` or `tel` link with `target="_blank"` and then calls a command a remote page may not call, so the click does nothing. Opener has a switch for this (`open_js_links_on_click(false)`); shell 2.6.0 has none.
3. Wry's navigation callback receives the address and nothing else, on all three systems. It gets no gesture, method, response or status code. Wry owns the WebKit delegates. On macOS and Linux the callback fires for the page and for every frame, and cannot tell them apart. On Windows Wry registers the page's event only, so a frame load never reaches the callback.
4. Wry's page-load callback fires for the page only, with the address and no status: once when the engine commits the load (WebKit's commit, WebView2's content-loading event) and once when it finishes. A failed load breaks that pattern differently on each system. On Windows it may finish without the first event ([Microsoft's navigation events](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/navigation-events): "there may or may not be a ContentLoading event"). On Linux it still raises the finish, right after the engine's load-failed signal. On macOS Wry forwards no failure, so a load that fails raises no finish.
5. Wry's new-window callback carries the address and no gesture and no requesting frame, so the app cannot tell a clicked link from a script's `window.open`. WebView2 turns its popup blocker off for an embedded view ([Microsoft's reference](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2newwindowrequestedeventargs)), so there a script can ask without a click. Wry's download handler allows every download unless the app sets one, and on macOS a link marked as a download goes to that handler without passing the navigation callback (`wkwebview/navigation.rs`). On Windows the engine's own context menus and browser shortcut keys are on unless the app turns them off. Wry's permission handler exists on all three systems; when the app sets none, Wry grants camera and microphone requests on macOS (`wkwebview/class/wry_web_view_ui_delegate.rs`).
6. Wry hands out the native view on each system. On Windows and Linux the engine's events and signals are additive, so the app can listen beside Wry without replacing anything Wry set. Wry 0.57.1 listens to none of these: WebView2's frame-navigation-starting event, its external-scheme event, its process-failed event and the success flag and error status of its navigation-completed event; WebKitGTK's load-failed and web-process-terminated signals. On macOS a web view has one navigation delegate, and Wry owns it; Wry passes on the end of the page process there through a handler the app can set.

## Who is trusted

The trust boundary is the OS user account, as [`desktop/README.md`](../../desktop/README.md) already says for the background service. Any program running as that user can ask the service for a sign-in code, so the app makes no attempt to prove which program asked. What follows from that is a limit on what an app session may do, not an instance check. See "What an app session may do".

## What can load

One origin loads as the page of the Cloud view: `https://cotal.cloud`. Parse the address and compare the parsed scheme, host and effective port. Reject user information, other ports, other schemes, a trailing dot, IDNA lookalikes, and `data:` and `blob:` documents. A parser lowercases the host, so letter case is not a separate test. Account settings, deep links, redirects and saved history cannot extend the rule.

The rule is by address only, because that is all the pinned callbacks deliver. It covers documents: the page of the view and every frame inside it. It does not cover what a loaded page fetches, such as images, scripts and requests. Cloud's content policy governs those, and a request to another site is not a page from another site. The rule has two gates.

**Before a load starts**:

- A load to `https://cotal.cloud` continues.
- Every other load is cancelled, for the page and for a frame alike, with two frame addresses let through: `about:blank` and `about:srcdoc`. A frame at either holds only what the document that made it wrote into it, with that document's origin and content policy or less, and WebView2 cannot cancel a `srcdoc` frame at all ([Microsoft's reference](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2navigationstartingeventargs)). `data:` and `blob:` frames are cancelled. The first gate on macOS and Linux cannot tell a frame from the page (fact 3), so `about:blank` passes there for both; the second gate sees only the page and refuses it. When a load is cancelled the app shows one line in its own strip, with no button: "Cotal didn't open that page because it is outside Cotal Cloud."
- There is no exception for another site. The second draft let frames load `https://challenges.cloudflare.com`. The dashboard frames that origin only on its sign-in page, and the app never shows that page (see the table below), so nothing in the app needs it. Cloud's content policy lists that origin on every page; the app's rule is narrower on purpose. Cloud keeps the pages the app loads, and the code request, free of any interactive check at its edge. If the edge ever answered a page load in the view with a check of its own, that check could not run, because the frame it needs is outside the rule; an edge refusal of the code request counts as "no usable answer" below.
- On macOS and Linux, Wry's navigation callback carries this gate for the page and for frames (fact 3), and a link to another scheme such as `mailto:` or `cotal:` is cancelled by the same rule.
- On Windows, Wry's callback sees the page only. The app adds two listeners of its own to the Cloud view (fact 6): one for frame loads, with the same rule, and one for the engine's external-scheme event, which cancels every launch. Without the second, a `mailto:` or `cotal:` link could leave the view through the engine's own prompt, and `cotal:` would reach the app's deep-link handler.

**When a page load commits, and again when it finishes** (the page-load callback, fact 4): the app reads the page's address. If it is not on `https://cotal.cloud`, the app stops the load, hides the view and shows the "outside Cotal Cloud" line. This is the check that the page itself is on Cloud, and it is how the app sees the signal addresses below. By the time a load commits, the request has been sent and the page has begun to arrive, so this gate is the backstop for a route the first gate missed; hiding does not undo what such a page already ran. The two callbacks of one load are one observation: the app acts on the first and does nothing more on the second. A change inside one document (a fragment or history-state change) raises no page load. It cannot change the origin, so the origin rule loses nothing; it does mean the app cannot see a path the dashboard reaches that way (see the paragraph below the table).

Other rules:

- A new-window request never opens anything by itself. If its address passes the origin rule, the app shows one line in its own strip, "Open this page in your browser?", with one button, **Open in browser**. The browser opens on that click, with a fresh GET that carries none of the view's cookies, headers or referrer, and the line becomes "Opening your browser…". A later request replaces the line's target; nothing queues. The click is in the app's own strip, so it is a person's click whatever asked for the window; the callback itself cannot tell a click from a script (fact 5). A request for any other address opens nothing and shows the "outside Cotal Cloud" line. The app never creates a second window. Cloud's pages use no `window.open`; their links to the browser are plain links to fixed paths on Cloud that carry no code or credential. Cloud keeps tenant-built frames in a sandbox that allows no new windows, and the hosted check shows that a `window.open` from such a frame reaches no callback. What the browser does once it has the address runs under the browser's own session, as for any link a person opens. Known limits of the first version: a link from Cloud to another site does nothing in the app, and a Cloud link to the browser takes a second click.
- The app sets a download handler that refuses every download, including attachments, generated blobs and downloads from frames, and shows one line: "Downloads aren't available in the app." On macOS a link marked as a download reaches this handler without passing the first gate (fact 5); the refusal is the same, and the request for it has been sent by then. Cloud offers a browser link where a download matters. The conversation export makes its file in the page and would be refused, so in an app session Cloud shows a browser link in its place (last row of the table under "What an app session may do").
- On Windows the app turns off the engine's own context menus and browser shortcut keys for the Cloud view. By Microsoft's description of that switch, editing keys such as copy and paste stay; the trial checks it.
- The app sets Wry's permission handler to refuse every request from the view: camera, microphone, screen capture, location, notifications and anything else the engine asks about (fact 5). Cloud's pages ask only for notifications, in two settings that then show their refused state. Copy buttons write to the clipboard on a click, which raises no permission request; the trial checks that they work on each system.
- The view keeps the engine's own client name. Cloud's edge turns away clients whose name looks like a tool, so the app sets no name of its own on the view.

The two gates have to hold for every route: each redirect hop, `about:blank` as the page, a nested frame, history and reload, form submission, script navigation, dropped files and links, a link marked as a download, and on macOS and Linux the engine's context-menu commands.

The app catches three exact paths on `https://cotal.cloud` and never leaves any of them on screen:

| Path | Meaning | What the app does |
| --- | --- | --- |
| `/api/auth/handoff/ended` | The web session inside the app is gone. | A new handoff, within the bound under "How often". |
| `/api/auth/handoff/refused` | Cloud refused the handoff, or the exchange failed. | Its own "couldn't sign you in" row. |
| `/signin` | Cloud's own sign-in page. The dashboard goes to `ended` only while its marker from the last exchange is still in the store's page storage, and the engine may have evicted that marker. | The same as `ended`. The person never types a password or picks a provider in the app. |

An arrival at one of these is a request from a page, never proof. A link or a script on a Cloud page can send the view to any of the three. The most a forged arrival does is start one handoff, which gives the same sign-in a fresh web session, or show the "couldn't sign you in" row with **Try again**; the bound under "How often" caps repeats. None of the three can show inside a frame. Cloud's pages, the sign-in page included, refuse to be framed (`X-Frame-Options: DENY` and `frame-ancestors 'none'`, measured on the live site), and the three handoff pages send `frame-ancestors 'none'`. The one Cloud document that may be framed is the host of a tenant-built frame, and its content policy lets it load no child frame from any address.

The app sees an address only when a page load commits or finishes. The dashboard also reaches its sign-in page by changing the address inside one document, which the app cannot see. That route matters only in a store that has lost the marker while the app is running, because the handoff at the start of every run writes the marker again. The hosted check includes it: with the marker removed by the test, an ended session must still not leave the sign-in page on screen. If it does, Cloud and the app agree on a signal the engine cannot evict by itself before the view ships.

**Open: what the callbacks deliver.** Facts 3 to 6 were read in the source, not measured. The trial records, per system, what the navigation, page-load, new-window, download and permission callbacks and the app's own listeners receive, including for a new view before the app's first load, for a frame load, for a blank and an inline frame, for a link to another scheme, for a failed load and for each route listed above, and whether hiding at commit happens before that page's scripts have any effect the person can see. If a route cannot be held by address, the view is unavailable on that system.

## Where Cloud data lives

Cloud gets its own browser store, separate from the local pages and from the system browser. Local preferences, update state and service credentials stay outside it.

Each store belongs to one sign-in. The saved record holds the token, its expiry, the subject and display names ([`implementations/auth/src/login.ts`](../../implementations/auth/src/login.ts)) and no field that names the sign-in. One value already does: for the Manager binding the service derives a fingerprint of the sign-in, a SHA-256 of its token (`managerLogin` in [`bin/daemon/manager-withdrawal.ts`](../../bin/daemon/manager-withdrawal.ts)). The token is set when the sign-in is made and nothing in `login.ts` changes it afterwards, so the fingerprint names exactly one sign-in, exists for sign-ins made before this change, and needs no new saved field. The service can hold sign-ins for several hosts; it reports the fingerprint of the Cotal Cloud sign-in of the selected account, in the status watch the app already keeps. The app names the store by a hash of that fingerprint with a fixed label, so no folder name is a value another part of the system uses. Neither value is the token and neither can be turned into it. A store is never reused for another sign-in.

| System | Store |
| --- | --- |
| macOS 14 and later | A persistent `WKWebsiteDataStore` whose identifier, 16 bytes, is taken from the store's name ([WebKit's profile documentation](https://webkit.org/blog/14423/building-profiles-with-new-webkit-api/)). |
| macOS 13 | None. Earlier versions have one persistent store, and Wry 0.57.1 silently uses the default store when an identifier is passed there, which would put Cloud's data in the local pages' store. Native code checks the system version before creating the view. |
| Windows | A WebView2 user data folder of its own ([Microsoft's isolation options](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/multi-profile-support)). An environment variable or a registry value can override the folder an app asks for ([Microsoft's environment reference](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/webview2-idl)), so the app reads back the folder the engine reports. If it is not the one the app asked for, the app makes no view and deletes nothing (row 5). |
| Linux | A WebKitGTK context with its own persistent [website data manager](https://webkitgtk.org/reference/webkit2gtk/stable/class.WebsiteDataManager.html) and its own data and cache directories. |

One rule decides which store may be opened: the store named by the sign-in fingerprint the service reports now. Every other Cloud store on disk is an orphan, whatever happened before, including a crash in the middle of a sign-out.

- Before the app makes a view, and at every launch, it reads the current fingerprint and deletes every Cloud store that is not named by it. With a definite "no sign-in", that is every Cloud store.
- The rule acts only on a definite answer. When the service does not answer, or its answer cannot be read, the app opens no store and deletes none; that is row 1.
- When the app signs out, including a partial outcome that cleared the local sign-in, or learns that the sign-in is gone or changed, it hides the Cloud pages in the same frame, drops any handoff in flight, discards the view and then deletes the store.
- A deletion can fail while the engine still holds the store. A store that could not be deleted is never opened, and the deletion is tried again at the next launch and before the next view.
- A sign-out that stops after Cloud revoked the sign-in and before the local record was cleared leaves the service reporting the same sign-in ([`implementations/auth/src/logout.ts`](../../implementations/auth/src/logout.ts) revokes first). The store then stays. Offline, its saved copy can still be shown to the same person. Online, Cloud refuses the next code request for a dead sign-in, the service reports that a sign-in is required as it does today, and the store is deleted as for any sign-in that is gone.

The app does not rely on the engines' clear-browsing-data calls, which return before the data is gone on all three systems. A cancelled sign-out that leaves the same sign-in in place clears nothing. A network outage is not a sign-out. The system browser's cookies are untouched.

Treat a missing or evicted saved copy as a first load. The engines promise no lifetime for it. WebKit's tracking prevention describes a [seven-day limit on script-writable storage](https://webkit.org/tracking-prevention/) for sites without interaction and eviction under [storage pressure](https://webkit.org/blog/14403/updates-to-storage-policy/); whether the seven-day limit applies to this app's view is not measured. Chromium evicts [least recently used](https://chromium.googlesource.com/chromium/src/+/main/storage/browser/quota/) data.

**Open: offline support.** On WebKitGTK 2.52.6 with a plain view and a direct connection, the site's service worker activated and the saved copy painted with no network at all (first paint 1.02 s cold, 0.25 s warm, 0.27 s offline). The trial has not yet shown the same inside the app on any system; its Linux and macOS runs registered a worker that never activated, behind the trial's own proxy. Until a run without that proxy says otherwise, the open item is that the trial cannot show it yet, not that it does not work.

## The sign-in handoff

The person never types anything. The app turns the computer's own sign-in into a web session for the view.

1. Native code starts a handoff only when Cloud is the selected host and the background service confirms a current sign-in. Each handoff carries the sign-in's fingerprint (see "Where Cloud data lives") and a number of its own. When a result arrives for a fingerprint that is no longer current, or for a handoff that is no longer the one in flight, the app ignores it and loads nothing with it.
2. Native code asks the background service for a one-time code. The request is not in the list of requests the local pages may send, and it adds no power beyond the sign-in the service already holds. It starts, stops, repairs and reconnects nothing. It does not count as an app operation for the wait before an update and takes none of the app's request slots (see "Desktop updates take priority"). It gets 10 seconds; no answer in that time counts as "no usable answer". The service calls `POST /api/auth/handoff/code` at the address the sign-in is recorded under and follows no redirect to another host.
3. Cloud answers with a code that lives 60 seconds, works once and is stored only as a hash. It gives at most three codes per sign-in per minute; beyond that it answers 429. A restart of the sign-in server drops outstanding codes.
4. Native code loads `https://cotal.cloud/api/auth/handoff#<code>` in the Cloud view with the request header `x-cotal-app: 1` and nothing else added. The code travels in the fragment, which is not part of the HTTP request, so no server access log and no referrer holds it. It does sit in the view's own address until the page removes it in step 6; the trial checks that back, reload and a relaunch never bring it back.
5. Cloud serves that page only when the header is present and `Sec-Fetch-Site` is absent or `none`. Anything else is sent to `/api/auth/handoff/refused` with the fragment emptied. An ordinary browser cannot put the header on a navigation, which is what stops one person from signing another person's browser in to their own account.
6. The page removes the code from its address before anything else, posts it to `/api/auth/handoff/exchange` and goes to `/` on success or to the refused path on failure. Every handoff response carries `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. The site's service worker must not answer these paths from its saved copy.
7. The exchange is refused when the view already carries another account's session. The app prevents that by giving each sign-in its own store.

The web session is new for that account and linked to the computer's sign-in. Cloud checks at the exchange that this sign-in is still alive, and after a successful exchange it ends the app sessions made earlier for the same sign-in, so a handoff at every start does not pile sessions up. Forgetting the computer or revoking that sign-in ends the session in the same step.

**What the app cannot take back.** Dropping a handoff means the app stops waiting and ignores the result. It does not recall a code that Cloud already issued: that code stays good for its 60 seconds, for whoever holds it. The app itself holds it only in memory; the engine has the address it was given until the page removes the code in step 6, which is what the trial's back, reload and relaunch check is for. After **Sign out on this computer only**, which tells Cloud nothing, the web session made by an earlier handoff stays valid on Cloud until the sign-in expires or is revoked from a browser; the only cookie for it was in the store the app deleted. The header in step 5 is not a secret and proves nothing about the caller. It only keeps an ordinary browser out, as step 5 says; any program running as this user can already ask the service for a code ("Who is trusted"). Such a program that exchanges a code of its own ends the app's web session, as any later exchange does; the app then signs in again inside the bound below.

**When the session ends.** Cloud's page moves once, as a whole page, to `/api/auth/handoff/ended` when the server gives a definite "nobody is signed in". It never goes there when the answer is unknown or the network is down. The address may carry `next`, the same-origin path the person was on. Cloud checks `next`; the app checks it again with its own origin rule and ignores it if it fails. The path shows one static line, "Signing you in again…", in the app and in an ordinary browser, and moves nowhere by itself. Cloud changes the path only after telling the app side.

**How often.** Native code keeps the count, per sign-in, where the page cannot reach it. A reload, a step back, a reconnect or a new view does not reset it. It lives in memory and starts again with each app run; across runs the bound is Cloud's own, so a fourth start inside one minute gets the wait row.

- One handoff is in flight at a time. A second request while one runs is ignored.
- A handoff starts in four cases only: the view is made, the page arrived at `ended` or at the sign-in page, the person chose **Try again** or **Show live pages**, or the retry in the last bullet fires. The view is made once per app run and sign-in, so every run begins with a fresh web session and a fresh marker in the page's storage, and the app never has to guess whether an old session is still good. The cost is that an online start shows "Opening Cotal Cloud…" for the length of one handoff before the pages appear, even when a saved copy exists.
- Without a click, at most two handoffs start in any 60 seconds, the retry included. A third inside that time shows the failure row and starts nothing. A person's **Try again** always starts one, unless the wait row is showing.
- An arrival at `refused` counts only for the handoff in flight. An arrival at `ended` or at the sign-in page counts only from a page that is showing. Any other arrival there, or one that comes after the view was hidden for a sign-out, is ignored. The page controls its own address, so an arrival is a request, never proof of anything.
- A 429 from the code request shows the wait row for 60 seconds from that answer, Cloud's own window, with no button. After the 60 seconds the section shows the "isn't answering" row, with **Try again** and its retry.
- A handoff that has not reached `/`, `ended` or `refused` 30 seconds after the code was loaded counts as "not answering". Its late result is ignored.
- A handoff never interrupts a page that is loaded and working: it runs before the first page is shown, or after Cloud itself left the page for `ended`.
- While the Cloud section is showing "no network" or "not answering", the app starts a handoff again every 60 seconds. While it shows the saved copy with the offline line it asks for no code, because a code would run out before the person chose **Show live pages**. There it reads the service's own account status, which the watch already carries and which records whether the service's last call to Cloud was refused, unreachable or rate-limited ([`bin/daemon/account-retry.ts`](../../bin/daemon/account-retry.ts)).

After a handoff that began at `ended` with a valid `next`, the app waits for `/` to finish loading and then loads `next` once. `next` is refused when it fails the origin rule, lies under `/api/auth/` or is `/signin`.

**Reachable or not** is decided by native code at the start, since the engine reports no status. The code request says "no network", "answered", "wait" or "no usable answer". On "no network" at the start of a run the app loads `/` anyway: if a page load finishes within 10 seconds and no failure was reported for it, the engine had a saved copy and the app shows it with the offline line; if none does, there is nothing to show. On "no network" after Cloud left for `ended` the app loads nothing, since the saved copy belongs to a session that is gone. After a handoff, the committed and finished addresses say where it ended. While a page is showing, the app does not watch the network; Cloud's own pages say when they lose it.

A finished load is not proof of a good page: Wry reports "finished" without a status (fact 4). The app learns of a failed load in a different way on each system, and ties the failure to its load before it shows anything. On Windows its own listener reads the engine's navigation-completed event. The success flag there is false for a network failure, for an HTTP error answer and for a load that was cancelled ([Microsoft's reference](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2navigationcompletedeventargs)), so the app reads the error status beside it and counts only a network failure of a load it did not cancel. On Linux its own listener takes the engine's load-failed signal, marks that load failed and ignores the finish that follows. On macOS Wry forwards the engine's commit and finish and no failure, so a failed load raises no finished event and the 30 seconds or the 10 seconds above catch it. A page load that fails on macOS while pages are showing cannot be seen by the app at all; the engine keeps the page that was showing. An error page that Cloud itself serves is a Cloud page and stays.

**Not measured.** Whether WKWebView and WebView2 send `Sec-Fetch-Site: none` on a native load and deliver a header given to Wry's `load_url_with_headers`. Both are measured on WebKitGTK 2.52.6 only. A sign-in recorded under the old address has not been run end to end.

## What an app session may do

Cloud marks the session as an app session and enforces the limits on the server. In the view, each of these shows one sentence and one link, and the link opens the system browser:

| Action | Sentence in the Cloud page |
| --- | --- |
| Billing and plan changes | To change billing, open this page in your browser. |
| Set or change a password | To set a password, open this page in your browser. / To change your password, open this page in your browser. |
| The list of sign-ins | To see your sign-ins, open this page in your browser. |
| Approve a device | To approve this device, open the page in your browser and enter the device code. |
| Approve or deny an agent's request | To approve or deny this request, open it in your browser. |
| Sign out and forget a computer | To sign out and forget {name}, open this page in your browser. |
| Export a conversation | To export this conversation, open this page in your browser. |

The export row is not a limit Cloud enforces on the server: nothing about it is sensitive, the dashboard just does not offer a download the app would refuse. Everything a person can read stays readable in the view, including the request they are asked to approve. The links are plain same-origin new-window links, which the app hands to the browser under the rule above, after the one click in the app's strip that the rule asks for. The Cloud pages offer no **Sign out** in an app session; signing out is the app's Settings action. The Cloud view does not ship to people before these limits are live on Cloud.

What a person does in the dashboard has the same effect as in a browser. One of those effects reaches this computer: when a space leaves the account's list, the background service disconnects that space's Manager and service connection here ([`bin/daemon/account-reconcile.ts`](../../bin/daemon/account-reconcile.ts)). That happens the same way from a browser on any device, and the dashboard asks first ("Remove {computer} from {space}?"). The design does not move it to the browser. It is something the person asked for and confirmed, which the rule about running agents allows, and an app session gains nothing there that a program running as this user does not already have through the service. The owner can decide otherwise; it would be one more row in the table above.

The rule for the app itself is narrower. Making, loading, renewing, hiding or clearing the view reads the sign-in from the status watch the app already keeps and sends the background service one kind of request, the code request. Neither starts, stops, repairs or reconnects anything. Nothing is sent to any agent or Manager.

**Open with the owner: approvals inside the app.** The default is the browser, because a session created without the person typing anything must not be able to approve an agent's request. Approving inside the app would need its own design for showing that a person is at the window.

## What the person sees

A fourth item, **Cotal Cloud**, goes at the top of the app's icon strip. Home, Agent apps and Settings keep their labels and order. On a computer that can show the view, the Home button **Open dashboard** becomes **Show Cotal Cloud** and selects the Cloud item. The tray's dashboard action stays on the browser path.

Every click reacts in the same frame: the item is selected, or the button shows progress.

The table says what the Cloud section shows while it is selected. Exactly one row applies. Rows 1 to 5 are checked in that order before any view exists; the first that holds wins and no view is made. Rows 6 to 14 describe a view. Each is entered by the event its first column names and stays until the next such event, so the latest event decides the row; the end of the page process (row 14) wins over anything that arrives after it. "Showing" means the view is visible with a Cloud page whose load finished with no failure reported for it. The view is hidden in every row except 8 and 9.

| Row | What the app knows | Text and behaviour |
| --- | --- | --- |
| 1 | The local state is unknown or needs attention: the background service does not answer, setup is unfinished, or the service is older than the app and its status carries no sign-in fingerprint | Cotal Cloud opens here once this computer is ready. **Show Home** selects Home, which shows the problem and its fix. |
| 2 | The app is signed out | Sign in to use Cotal Cloud here. **Sign in** selects Home and starts the existing sign-in there, with its existing texts. |
| 3 | Another Cotal host is selected | This computer is connected to {host}. **Open its dashboard in your browser** is today's Home action, unchanged, including its existing answer when no verified address is saved. |
| 4 | macOS 13 | Cotal Cloud in the app needs macOS 14 or later. No button. Home keeps **Open dashboard**. |
| 5 | The view cannot start | Cotal Cloud can't be shown inside the app on this computer. {reason} **Try again** only when a retry can help. No browser button. Home keeps **Open dashboard**. |
| 6 | A handoff or the first load is running and no page was showing when it began. This is the row at the start of a run and after **Try again** | Opening Cotal Cloud… |
| 7 | A handoff is running and a page was showing when it began: Cloud left for `ended`, or the person chose **Show live pages** | Signing you in to Cotal Cloud… |
| 8 | A handoff reached `/` and the page finished loading | The pages. No sentence from this table and no button. |
| 9 | At the start of a run the code request said "no network" and the saved copy finished loading within 10 seconds | The pages. One quiet line above them: You're offline. This shows what was loaded last. |
| 10 | The code request said "no network" and no saved copy is showing: the 10 seconds passed at the start of a run, or the handoff began at `ended` | Can't reach Cotal Cloud. Check your internet connection. This doesn't affect agents on this computer. **Try again** |
| 11 | Cloud gave no usable answer: the code request failed on Cloud's side or at its edge or got no answer in 10 seconds, the 30 seconds ran out, a page load failed after the code request was answered, or the wait of row 12 ended | Cotal Cloud isn't answering right now. This doesn't affect agents on this computer. **Try again** |
| 12 | The code request answered "wait" less than 60 seconds ago | Cotal Cloud is asking this computer to wait a moment before signing in again. No button. After the 60 seconds the section shows row 11. |
| 13 | The handoff ended at `refused`, or the bound under "How often" was reached | Cotal couldn't sign you in to Cotal Cloud. **Try again** |
| 14 | The view's page process ended. Wry's handler reports it on macOS; the app's own listeners do on Windows and Linux (fact 6) | Cotal Cloud stopped unexpectedly. This doesn't affect agents on this computer. **Try again** makes a new view. |

- Row 1 is not a takeover. The takeover is an event, described in the next section; row 1 is what the person finds if they select Cloud again while the problem is still there.
- Rows 10, 11 and 14 say "This doesn't affect agents on this computer." That is true whatever the agents are doing; the app does not claim they are running.
- **Try again** shows progress on the button in the same frame, and the section then shows row 6. Each row has at most one button.
- Rows 4 and 5 can have no fix. They say so plainly. **Show Cotal Cloud** on Home never opens the browser instead; on those computers Home keeps **Open dashboard**.
- `{reason}` and `{host}` are plain text. The reason is short and holds no code, address, credential or raw engine error. `{host}` is the existing selected-host display.
- One-line notices in the app's own line, each gone at the next action. Without a button: "Cotal didn't open that page because it is outside Cotal Cloud.", "Opening your browser…", "Downloads aren't available in the app.", and, when the system refuses to open the browser, "Cotal couldn't open your browser." With its one button: "Open this page in your browser?" and **Open in browser**, which shows "Opening your browser…" in the same frame.
- The app's sign-out confirmation gains one sentence: "This also signs you out of Cotal Cloud in this app."
- No row offers a command, an address or a copy-paste step. The code and manual link in today's browser sign-in are on main and are not changed here.
- While the Cloud section is selected and shows row 10 or 11, the app retries by itself every 60 seconds, as "How often" says, and goes live without a click when Cloud answers. In row 9 it asks for no code. When the service's account status says Cloud is reachable again, the app does not replace pages the person may be reading: the line becomes "Cotal Cloud is reachable again." with **Show live pages**, and the handoff runs on that click. If the person has switched to a local screen, the selection stays where they put it.
- The existing ready-to-update prompt is not a row of this table. It appears in the app's own strip over whichever row applies.
- The engine's own error page is never left on screen. A failed load hides the view and shows row 10 or 11.
- Stale pages are never shown after a sign-out or a host change.

## The local screens take priority

Home, Agent apps and Settings stay one click away. Native code owns the selected section and the local status watch even while Cloud is shown. On a change to signed out, sign-in required or unfinished setup, the app selects Home and focuses its current action. It brings the local screen forward for a problem the person can act on: a stopped service, a full disk, a needed repair, an update that needs attention. It uses the existing decisions in [`desktop/src/main.ts`](../../desktop/src/main.ts) and [`desktop/src/model.ts`](../../desktop/src/model.ts), acts on the change and not on every status tick, and leaves a switch the person makes afterwards alone. Loading, renewing, an outage or a recovery in the Cloud view never takes focus and never blocks a local screen.

**Open with the owner: first section at launch.** The proposed default selects Cloud on a foreground launch once the sign-in and the local state are known to be healthy. If the owner prefers local first, only the initial selection changes: start on Home and load Cloud when it is selected.

**Other hosts.** The first version shows no other host's dashboard inside the app. Revisit only if the owner asks and a reviewed design replaces the fixed-origin rule.

## Cloud has no app API

The Cloud page has no way to call the app. With the pinned Tauri that cannot be reached by granting nothing, because a managed view gets the invoke function anyway (fact 1 above). So the requirement is stated as two tests, on every system and in a tenant frame:

- Every call or message from the Cloud page, from the page itself or from a nested frame, reaches no app handler and runs no app command. What a page can cause in the app is only what this document names: an arrival at a caught path, a new-window request, and a refused load, download or permission, each handled by native code from the address alone.
- Nothing the app sends to the local page, such as a status push, is ever delivered to or evaluated in the Cloud document.

The Cloud view also carries neither plugin click handler (fact 2), and a test proves that a click on a `target="_blank"` link reaches the new-window callback. How the view is kept free of both depends on the window shape below. A view the app creates itself has no injected object and no plugin scripts. What is left of a message channel differs by system, as read in Wry 0.57.1 with no handler passed: on macOS no message handler is registered at all; on Linux the handler is registered only when one is passed; on Windows Wry registers no receiver, but the engine's own `chrome.webview` object is still there for the page to post to. So the first test is "absent" on macOS and Linux and "posts reach nothing" on Windows, and it is run, not assumed, on all three.

The existing grant moves from the window to the local view, so no later view in the same window inherits it. A check in the test suite fails if the capability file or `tauri.conf.json` gains a remote entry.

A later bridge from Cloud to the app needs its own review. Wry reports the main frame's address for a call from a frame on Linux, and Cloud renders tenant-built frames, so no command may be granted whose safety depends on telling a tenant frame from the page.

## Desktop updates take priority

The Cloud view adds no new wait before an update. A handoff, a store deletion, a fetch or a service worker in the Cloud page does not hold the app's busy flag and is not waited for. A file chooser, a script dialog or a `beforeunload` prompt can be open only while the window is open, and while the window is open today's rule already defers an automatic replacement; **Restart to update** is the person's own click. On macOS Wry runs the file chooser as a modal panel on the main thread (`wkwebview/class/wry_web_view_ui_delegate.rs`), which the updater also needs, so the hosted check runs a replacement with a chooser open instead of taking this from the source. When a replacement starts, native code abandons Cloud work. After the relaunch the app reads local status and the sign-in again before it reuses Cloud data.

One existing wait needs care. Before it replaces itself, the updater waits up to five seconds for the app's own requests to the service to finish and otherwise answers "An app operation is still running. Finish it, then choose Restart to update." ([`desktop/src-tauri/src/updater.rs`](../../desktop/src-tauri/src/updater.rs), [`desktop/src-tauri/src/app_activity.rs`](../../desktop/src-tauri/src/app_activity.rs)). The code request must not be counted there. It is sent outside that counter, and a replacement that starts while it runs drops it. It also takes none of the app's request slots, which refuse a request when they are full (`run_request` in [`desktop/src-tauri/src/app.rs`](../../desktop/src-tauri/src/app.rs)). The sign-in fingerprint comes with the status watch, which is counted in neither. The app adds no status call of its own for the view: a full status read asks every Manager for its agents ([`bin/daemon/worker.ts`](../../bin/daemon/worker.ts)).

Today's rule stays: the updater defers an automatic replacement while the app window is open, and it asks Tauri for its web view windows to decide that. The preferred shape below leaves the window a web view window, so that read should keep working. That is checked, not assumed: the trial shows the updater deferring while the window is open with Cloud shown, in the chosen shape. The read is changed only if that check is red, and then against that reproduced failure.

While Cloud is shown, the existing ready-to-update prompt appears in the app's own strip.

**Open: a window left on Cloud all day.** Under today's rule it holds back automatic updates all day. That is true for a local screen too, but Cloud makes a long-open window likely. The bound belongs to the fast-updates work, not to this design.

Opening, switching, hiding or closing the Cloud view, losing its renderer, going offline, renewing its session and deleting its store send no stop, restart or disconnect to any agent, Manager or the background service. The app's own sign-out is a separate, confirmed action with its existing consequences.

## The window shape

Three shapes were considered. One is out, one keeps the app's injected interface in the Cloud page, and the third is unproven.

| Shape | Finding |
| --- | --- |
| One web view that switches between local and Cloud | Out. The Cloud document would receive the app's invoke function and its status pushes. |
| A second view managed by Tauri in the same window | Needs Tauri's `unstable` feature, a change at every place that asks for the main web view window (first paint, show, the Windows taskbar pin, the updater's visibility read) and a way to remove the shell plugin's click handler, which has no switch. Tauri 2.12.5's own `navigate()` takes only an address; sending `x-cotal-app` would mean reaching the native view through `with_webview` and writing the header load per system. Possible, but it keeps the injected invoke function (fact 1), which the third shape does not have. |
| A child view the app creates itself with Wry, outside Tauri's manager | Preferred if it measures clean. It gets no injected object, no plugin scripts and no label; the window stays a web view window, so the updater's read should keep working (checked in the trial); Wry's `load_url_with_headers` can send the header. Cost: Wry becomes a direct dependency pinned to the exact version already in the lock file, with one copy in the tree, and the app handles resize, visibility and focus itself. |

For the third shape, Wry 0.57.1 has `build_as_child`, and Tauri's window gives the handle it needs, on macOS and Windows. On Linux that call is X11 only by Wry's own comment; Wayland needs `build_gtk` with a container of the app's own, because placing the view in the window's default box stacks it under the local view.

One Windows finding from the source decides how the view may be discarded. Wry attaches a hook to the parent window for resize and focus when it builds an ordinary view, which is how Tauri builds the local one. It attaches none for a child view, yet dropping any view, a child included, removes that hook from the parent (`webview2/mod.rs`, the `Drop` implementation and `dettach_parent_subclass`). So discarding a Cloud view whose parent is the main window may leave the local screen without resize and focus handling until the app restarts. The trial first reproduces exactly that on the unchanged Wry. The candidate answer is a parent of its own: the app makes a child window inside the main window and builds the Cloud view on it, so the hook Wry removes on drop was never on the main window, and the view can be dropped and its store closed and deleted at sign-out. The trial checks that answer as well. The third draft's answer, parking a discarded view until the app exits, is out: a parked view keeps its store open, and the store must be deletable at sign-out. If the parent of its own does not work, the view is unavailable on Windows.

**Open: the trial.** Per system, for the third shape: no `__TAURI_INTERNALS__` and no `isTauri` in the Cloud page; a `_blank` click reaches the new-window callback; the updater defers while the window is open; the header arrives and `Sec-Fetch-Site` is absent or `none`, recorded which; layout beside the local view, including Wayland; keyboard focus moves between the two views and back; a screen reader reads both; a change of display scale; closing to the tray and reopening; the first-close explanation still shows; cold, warm and offline first paint; whether a Cloud page can enter element fullscreen, and that Escape brings the app's strip back; copy buttons write to the clipboard; a failed load on Linux reaches the app's listener and on macOS raises no finished event. On Windows also: a frame load and a `mailto:` and `cotal:` link reach the app's two listeners and are cancelled, with no prompt from the engine; a failed load is reported with its success flag; with the view on a parent of its own and after the Cloud view is discarded and made again three times, the local screen still resizes with the window and takes keyboard focus, and copy and paste work with the engine's menus and shortcut keys off. If the shape fails on a system, the view is unavailable there and the row "The view cannot start" applies. There is no second shape to fall back to and no runtime switch.

## The two icon strips

The app's own strip stays, with one-click access to the local screens. Cloud's strip stays too. Placement, spacing and the focus path between them are **open with the owner**: the trial supplies screenshots at the default and the minimum window width, with Cloud focused and with a local screen selected, and the owner chooses.

## What must pass before shipping

**Unit tests.** The origin function, with a trailing dot, the default port, user information, letter case (a mixed-case host is the same origin), IDNA, `data:` and `blob:`. The frame rule: `about:blank` and `about:srcdoc` pass for a frame, `data:` and `blob:` do not, and `about:blank` fails as the page. The macOS version gate. The check that no remote entry exists in the capability file or `tauri.conf.json`. The `next` check, including a path under `/api/auth/` and `/signin`. The handoff counter: single flight, two in 60 seconds without a click with the retry included, the 60-second wait, the 10-second bound on the code request, the 30-second bound, no code request while the saved copy shows, and an arrival that belongs to no handoff in flight. The orphan rule for stores, for each point at which a sign-out can be interrupted, and for a missing or unreadable answer from the service.

**Render cells** in [`desktop/test/render/fixtures.mjs`](../../desktop/test/render/fixtures.mjs), one per row of the state table and one per change from one row to the next that the table names: text, buttons present and absent, same-frame feedback, selected item and keyboard focus. Also the sign-out confirmation, each one-line notice, the **Open in browser** line, and each local takeover.

**Hosted check** on macOS, Windows and Linux with the system engine, against a controlled page that reports to the test server. The shipped app accepts one origin and takes it from nowhere at run time, so this check uses a test build: the origin, scheme included, is replaced at compile time by the test server's loopback address behind a test-only feature, the way the updater proof builds are made today, and a guard fails the release build if that feature is on. No runner needs the real name or a certificate for it. The check covers both tests under "Cloud has no app API", both gates on every route listed, the new-window rule, including that nothing opens before the click in the strip and that a script's `window.open` opens nothing, the download, permission and Windows menu rules, the header on the handoff load (after the trial has first measured it on each engine), the three caught paths, the handoff counter, a stale handoff after sign-out, store separation from the local pages and the browser, the orphan rule after a sign-out interrupted at each step and after signing in again, and, on macOS and Windows, update replacement with a stalled or crashed Cloud view, with an open file chooser and with a code request in flight. Each of those replacements runs with no agent running, where it must happen, and once with an agent running, where it must be refused exactly as it is today. Linux has no in-app replacement, so that part does not run there. What a loopback address cannot show, such as TLS, how the engines treat `Secure` and host-prefixed cookies on a real name, and Cloud's edge, is in the test-machine part below.

For each Cloud operation the check keeps the service's status watch open from before the operation to after it and requires that no push in between reports a lost or restarted Manager or service connection. It also compares, before and after, the process identity of the service, a Manager and an agent. Two status reads alone would miss a connection that dropped and came back in between, and process identity alone would miss a disconnect that leaves the process running.

**On a test machine, not on hosted runners.** The handoff against the real site with a disposable sign-in, which also shows that no check at Cloud's edge stands in front of the pages the app loads or the code request. A sign-in recorded under the old address. The saved copy after seven idle days on macOS.

**Not proven by any of these.** macOS 13 itself: no hosted runner has it, so only the version gate is tested. A real person's account with real spaces.

## Open points

| Point | Waits on |
| --- | --- |
| The window shape | The trial |
| What the callbacks deliver per system | The trial |
| The request headers on WKWebView and WebView2 | The trial |
| Offline support inside the app | A trial run without the proxy |
| Placement of the two icon strips | The owner, after screenshots |
| First section at launch | The owner |
| Approvals inside the app | The owner; the default is the browser |
| A window left on Cloud all day and automatic updates | The fast-updates work |
| The Cloud side of the handoff going live, and the old-address rehearsal | Cloud |
| The sign-in page reached without a page load, in a store that lost the marker during a run | The hosted check, then Cloud if it fails |
| The sign-in fingerprint in the service's status watch | The build; it comes before the view |
| Discarding the Cloud view on Windows: reproduce the lost resize and focus handling, then the parent of its own | The trial |
| Removing a computer from a space inside the app: allowed as in a browser, or browser only | The owner; the default is allowed |
| Links from Cloud to other sites do nothing in the app | Known limit of the first version |
| A Cloud link to the browser takes a second click in the app's strip | The owner; the default is the second click |
| The browser link for the conversation export | Merged on Cloud, live with the handoff |
