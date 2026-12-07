# Cotal Cloud in the desktop app

**Status:** Proposed, second draft after two reviews. Nothing here is built. The Cloud side of the sign-in handoff is written and not yet live. The window trial has not chosen a shape.

The desktop app shows the live Cotal Cloud site inside its main window. It keeps Tauri 2 and the system web view. The installer contains no copy of the site, so a Cloud deployment reaches the app on the next online load. Cloud in the app needs macOS 14 or later, Windows or Linux. Web push, passkeys, downloads inside the view and a bundled browser engine are outside this release.

## Decided since the first draft

- The Cloud page never loads in the web view that holds the local screens. The one-web-view shape is out.
- What may load is decided by the address alone. The first version takes over no system delegate.
- Only `https://cotal.cloud` loads in the view. Sign-ins recorded under the older `https://cloud.cotal.ai` address get the view too.
- The sign-in handoff uses the routes and signals agreed with Cloud, listed under "The sign-in handoff".
- A session made by the handoff is an app session. It cannot approve, pay or change how the person signs in. Those actions open the system browser.
- macOS 13 gets no Cloud view. Home keeps **Open dashboard** there.

## The app today

[`desktop/package.json`](../../desktop/package.json) pins the JavaScript API at 2.12.4. [`desktop/src-tauri/Cargo.lock`](../../desktop/src-tauri/Cargo.lock) pins Rust Tauri at 2.12.5 and Wry at 0.57.1. [`desktop/src-tauri/tauri.conf.json`](../../desktop/src-tauri/tauri.conf.json) declares one initially hidden 880 by 660 window with bundled pages and `frame-src 'none'`. [`desktop/index.html`](../../desktop/index.html) defines the local Home, Agent apps and Settings tabs. [`desktop/src-tauri/capabilities/default.json`](../../desktop/src-tauri/capabilities/default.json) grants `core:default` and `deep-link:default` to the `main` window and declares no remote grant. [`desktop/src-tauri/src/app.rs`](../../desktop/src-tauri/src/app.rs) registers the app commands separately from that file, and registers the shell and opener plugins with their defaults.

[`desktop/index.html`](../../desktop/index.html) labels the Home action **Open dashboard**. [`desktop/src/main.ts`](../../desktop/src/main.ts) builds the dashboard address from the selected account or verified space, then opens the system browser. `isCotalCloudIdp` in [`desktop/src/model.ts`](../../desktop/src/model.ts) treats both `https://cotal.cloud/api/auth` and `https://cloud.cotal.ai/api/auth` as Cotal Cloud.

[`desktop/src/main.ts`](../../desktop/src/main.ts) calls the native `daemon_request` command. Progress arrives on a Tauri channel; the final result is the command's own return value. [`desktop/src-tauri/src/app.rs`](../../desktop/src-tauri/src/app.rs) validates the request, starts the packaged `daemon desktop` client and writes a JSON line to its input. The client in [`bin/daemon/desktop.ts`](../../bin/daemon/desktop.ts) routes operations to the background service over a peer-checked Unix socket on macOS and Linux and a named pipe on Windows ([`bin/daemon/client.ts`](../../bin/daemon/client.ts)). The signed-in service session stays with the background service, as [`desktop/README.md`](../../desktop/README.md) describes.

Three facts about the pinned versions shape everything below. They were read in the Tauri 2.12.5, Wry 0.57.1, opener 2.7.2 and shell 2.6.0 sources.

1. Tauri puts `window.isTauri` and `__TAURI_INTERNALS__.invoke` into every main-frame document of a web view it manages, whatever the capability file grants. The capability file grants to the window, which covers every view in it.
2. The shell and opener plugins each add a click handler to every managed view. It swallows a click on a `target="_blank"` link and then calls a command a remote page may not call, so the click does nothing. Opener has a switch for this (`open_js_links_on_click(false)`); shell 2.6.0 has none.
3. Wry's navigation callback receives the address and nothing else, on all three systems. It gets no gesture, method, response or status code. Wry owns the WebKit delegates.

## Who is trusted

The trust boundary is the OS user account, as [`desktop/README.md`](../../desktop/README.md) already says for the background service. Any program running as that user can ask the service for a sign-in code, so the app makes no attempt to prove which program asked. What follows from that is a limit on what an app session may do, not an instance check. See "What an app session may do".

## What can load

One origin loads in the Cloud view: `https://cotal.cloud`. Compare scheme, host and effective port with a URL parser. Reject user information, other ports, other schemes, a trailing dot, mixed-case and IDNA lookalikes, and `data:` and `blob:` documents. Account settings, deep links, redirects and saved history cannot extend the rule.

The rule is by address only, because that is all the pinned callback delivers:

- A top-level load to `https://cotal.cloud` continues.
- A frame load to `https://challenges.cloudflare.com` continues. That is the one outside origin the dashboard frames today (the check on its sign-in pages). On macOS and Linux the navigation callback also fires for frame loads and cannot tell them from the page itself, so the list must be exact.
- Every other load is cancelled. The app shows one line in its own strip, with no button: "Cotal didn't open that page because it is outside Cotal Cloud."
- A new-window request for an `https` address opens once in the system browser. The app shows "Opening your browser…" in its own line above the pages. The request to the browser is a fresh GET with none of the view's cookies, headers or referrer. Any other new-window request opens nothing. The app never creates a second window.
- Every download is cancelled, including attachments, generated blobs and downloads from frames. Cloud offers a browser link where a download matters.

After each finished load the app reads the view's address. That is the check that the top-level document is still on Cloud, and it is how the app sees the two signal addresses below. The gate has to hold for every route: each redirect hop, `about:blank`, same-document changes, history and reload, form submission, script navigation, dropped files and links, and the engine's context-menu commands.

The app catches two exact paths on `https://cotal.cloud` and never leaves either on screen:

| Path | Meaning | What the app does |
| --- | --- | --- |
| `/api/auth/handoff/ended` | The web session inside the app is gone. | One new handoff. |
| `/api/auth/handoff/refused` | Cloud refused the handoff, or the exchange failed. | Its own "couldn't sign you in" row. |

**Open: what the callbacks deliver.** The trial records, per system, what the navigation, new-window and download callbacks receive, including for a frame load and for each route listed above. If a route cannot be held by address, the view is unavailable on that system.

## Where Cloud data lives

Cloud gets its own browser store, separate from the local pages and from the system browser. The app chooses the store's identifier, one per sign-in, and never reuses one. Local preferences, update state and service credentials stay outside it.

| System | Store |
| --- | --- |
| macOS 14 and later | A persistent `WKWebsiteDataStore` with the app's identifier ([WebKit's profile documentation](https://webkit.org/blog/14423/building-profiles-with-new-webkit-api/)). |
| macOS 13 | None. Earlier versions have one persistent store, and Wry 0.57.1 silently uses the default store when an identifier is passed there, which would put Cloud's data in the local pages' store. Native code checks the system version before creating the view. |
| Windows | A WebView2 user data folder of its own ([Microsoft's isolation options](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/multi-profile-support)). |
| Linux | A WebKitGTK context with its own persistent [website data manager](https://webkitgtk.org/reference/webkit2gtk/stable/class.WebsiteDataManager.html) and its own data and cache directories. |

When the app signs out, including a partial outcome that cleared the local sign-in, or learns that the sign-in is gone or changed, it hides the Cloud pages, drops any handoff in flight and discards the view. Then it removes the store:

1. Write a "retired" mark for that store identifier.
2. Delete the store after the view is gone.
3. On the next launch, delete every retired store that is still there.

A retired store is never opened again. The app does not rely on the engines' clear-browsing-data calls, which return before the data is gone on all three systems. A cancelled sign-out that leaves the same sign-in in place clears nothing. A network outage is not a sign-out. The system browser's cookies are untouched.

Treat a missing or evicted saved copy as a first load. The engines give no lifetime for it: WebKit caps script-writable storage at [seven days without interaction](https://webkit.org/tracking-prevention/) and evicts under [storage pressure](https://webkit.org/blog/14403/updates-to-storage-policy/); Chromium evicts [least recently used](https://chromium.googlesource.com/chromium/src/+/main/storage/browser/quota/) data.

**Open: offline support.** On WebKitGTK 2.52.6 with a plain view and a direct connection, the site's service worker activated and the saved copy painted with no network at all (first paint 1.02 s cold, 0.25 s warm, 0.27 s offline). The trial has not yet shown the same inside the app on any system; its Linux and macOS runs registered a worker that never activated, behind the trial's own proxy. Until a run without that proxy says otherwise, the open item is that the trial cannot show it yet, not that it does not work.

## The sign-in handoff

The person never types anything. The app turns the computer's own sign-in into a web session for the view.

1. Native code starts a handoff only when Cloud is the selected host and the background service confirms a current sign-in. Each handoff carries the sign-in's generation. A result, cookie or store that belongs to an older generation is thrown away.
2. Native code asks the background service for a one-time code. The request is not in the list of requests the local pages may send, and it adds no power beyond the sign-in the service already holds. The service calls `POST /api/auth/handoff/code` at the address the sign-in is recorded under.
3. Cloud answers with a code that lives 60 seconds, works once and is stored only as a hash. It gives at most three codes per sign-in per minute; beyond that it answers 429. A restart of the sign-in server drops outstanding codes.
4. Native code loads `https://cotal.cloud/api/auth/handoff#<code>` in the Cloud view with the request header `x-cotal-app: 1` and nothing else added. The code travels in the fragment, so no access log or referrer holds it.
5. Cloud serves that page only when the header is present and `Sec-Fetch-Site` is absent or `none`. Anything else is sent to `/api/auth/handoff/refused` with the fragment emptied. An ordinary browser cannot put the header on a navigation, which is what stops one person from signing another person's browser in to their own account.
6. The page removes the code from its address, posts it to `/api/auth/handoff/exchange` and goes to `/` on success or to the refused path on failure. Every handoff response carries `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. The site's service worker must not answer these paths from its saved copy.
7. The exchange is refused when the view already carries another account's session. The app prevents that by giving each sign-in its own store.

The web session is new for that account and linked to the computer's sign-in. Forgetting the computer or revoking that sign-in ends it in the same step.

**When the session ends.** Cloud's page moves once, as a whole page, to `/api/auth/handoff/ended` when the server gives a definite "nobody is signed in". It never goes there when the answer is unknown or the network is down. The address may carry `next`, the same-origin path the person was on. Cloud checks `next`; the app checks it again with its own origin rule and ignores it if it fails. The path shows one static line, "Signing you in again…", in the app and in an ordinary browser, and moves nowhere by itself. Cloud changes the path only after telling the app side.

**How often.** One handoff per view load. One more after `ended`. A second `ended` after that, or `refused`, shows the failure row. A person's **Try again** is a new load. A 429 from the code request shows the wait row. A renewal never interrupts a page that is loaded and working: it runs when the view loads, or after Cloud itself went to `ended`.

**Reachable or not** is decided by native code, since the engine reports no status. The code request says "no network" or "answered". After the load, the finished address says where it ended. No finished load within a stated bound is "Cotal Cloud isn't answering right now."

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

Everything a person can read stays readable in the view, including the request they are asked to approve. The links are plain same-origin new-window links, which the app hands to the browser under the rule above. The Cloud pages offer no **Sign out** in an app session; signing out is the app's Settings action. The Cloud view does not ship to people before these limits are live on Cloud.

What a person does in the dashboard has the same effect as in a browser, including removing a space from this computer. That is their action. The rule for the app is narrower: loading, renewing, hiding or clearing the view sends nothing to any agent, Manager or the background service.

**Open with the owner: approvals inside the app.** The default is the browser, because a session created without the person typing anything must not be able to approve an agent's request. Approving inside the app would need its own design for showing that a person is at the window.

## What the person sees

A fourth item, **Cotal Cloud**, goes at the top of the app's icon strip. Home, Agent apps and Settings keep their labels and order. On a computer that can show the view, the Home button **Open dashboard** becomes **Show Cotal Cloud** and selects the Cloud item. The tray's dashboard action stays on the browser path.

Every click reacts in the same frame: the item is selected, or the button shows progress. When two rows apply, the first in this order wins.

| Order | State | Text and behaviour |
| --- | --- | --- |
| 1 | A local problem needs attention | The local screen comes forward. See "The local screens take priority". |
| 2 | The app is signed out | Sign in to use Cotal Cloud here. **Sign in** selects Home and starts the existing sign-in there, with its existing texts. |
| 3 | Another Cotal host is selected | This computer is connected to {host}. **Open its dashboard in your browser** uses the existing verified browser route and today's "Opening the dashboard…". |
| 4 | macOS 13 | Cotal Cloud in the app needs macOS 14 or later. No button. Home keeps **Open dashboard**. |
| 5 | The view cannot start | Cotal Cloud can't be shown inside the app on this computer. {reason} **Try again** only when a retry can help. No browser button. Home keeps **Open dashboard**. |
| 6 | Sign-in handoff failed | Cotal couldn't sign you in to Cotal Cloud. **Try again** |
| 7 | Cloud asks the computer to wait | Cotal Cloud is asking this computer to wait a moment before signing in again. No button until the minute is over. |
| 8 | Cloud does not answer | Cotal Cloud isn't answering right now. Agents on this computer keep running. **Try again** |
| 9 | No network and no saved copy | Can't reach Cotal Cloud. Check your internet connection. Agents on this computer keep running. **Try again** |
| 10 | No network, saved copy | Keep the pages. One quiet line above them: You're offline. This shows what was loaded last. |
| 11 | First load, no saved copy | Opening Cotal Cloud… |
| 12 | Handoff running | Signing you in to Cotal Cloud… |
| 13 | Saved copy shown while the online check runs | The pages, usable, with a small progress mark in the app's own line. No sentence. |
| 14 | Live | The pages. No app sentence and no button. |

- "Agents on this computer keep running." appears only in rows below row 1, so only while the background service answers.
- **Try again** shows progress on the button in the same frame, with the line "Checking Cotal Cloud…".
- `{reason}` and `{host}` are plain text. The reason is short and holds no code, address, credential or raw engine error. `{host}` is the existing selected-host display.
- The app's sign-out confirmation gains one sentence: "This also signs you out of Cotal Cloud in this app."
- A link that leaves Cloud shows "Opening your browser…" in the app's line; a cancelled load shows the "outside Cotal Cloud" line. Neither has a button.
- No row offers a command, an address or a copy-paste step. The code and manual link in today's browser sign-in are on main and are not changed here.
- When the network returns, a visible offline or unreachable view retries by itself. If the person has switched to a local screen, the selection stays where they put it.
- Stale pages are never shown after a sign-out or a host change.

## The local screens take priority

Home, Agent apps and Settings stay one click away. Native code owns the selected section and the local status watch even while Cloud is shown. On a change to signed out, sign-in required or unfinished setup, the app selects Home and focuses its current action. It brings the local screen forward for a problem the person can act on: a stopped service, a full disk, a needed repair, an update that needs attention. It uses the existing decisions in [`desktop/src/main.ts`](../../desktop/src/main.ts) and [`desktop/src/model.ts`](../../desktop/src/model.ts), acts on the change and not on every status tick, and leaves a switch the person makes afterwards alone. Loading, renewing, an outage or a recovery in the Cloud view never takes focus and never blocks a local screen.

**Open with the owner: first section at launch.** The proposed default selects Cloud on a foreground launch once the sign-in and the local state are known to be healthy. If the owner prefers local first, only the initial selection changes: start on Home and load Cloud when it is selected.

**Other hosts.** The first version shows no other host's dashboard inside the app. Revisit only if the owner asks and a reviewed design replaces the fixed-origin rule.

## Cloud has no app API

The Cloud page has no way to call the app. With the pinned Tauri that cannot be reached by granting nothing, because a managed view gets the invoke function anyway (fact 1 above). So the requirement is stated as two tests, on every system and in a tenant frame:

- Every call from the Cloud page is refused and has no effect.
- Nothing the app sends to the local page, such as a status push, is ever evaluated in the Cloud document.

The Cloud view also carries neither plugin click handler (fact 2), and a test proves that a click on a `target="_blank"` link reaches the new-window callback. How the view is kept free of both depends on the window shape below. A view the app creates itself has no injected object, no plugin scripts and, on macOS, no message handler at all unless one is passed; for that shape the first test becomes "the interface is absent".

The existing grant moves from the window to the local view, so no later view in the same window inherits it. A check in the test suite fails if the capability file or `tauri.conf.json` gains a remote entry.

A later bridge from Cloud to the app needs its own review. Wry reports the main frame's address for a call from a frame on Linux, and Cloud renders tenant-built frames, so no command may be granted whose safety depends on telling a tenant frame from the page.

## Desktop updates take priority

The Cloud view adds no new wait before an update. A handoff, a store deletion, a fetch, a service worker, a dialog or a `beforeunload` prompt in the Cloud page cannot hold the app's busy flag or delay a replacement. When a replacement starts, native code abandons Cloud work. After the relaunch the app reads local status and the sign-in again before it reuses Cloud data.

Today's rule stays: [`desktop/src-tauri/src/updater.rs`](../../desktop/src-tauri/src/updater.rs) defers an automatic replacement while the app window is open. The updater asks Tauri for its web view windows to decide that. In a shape where the window holds a second managed view, Tauri stops listing it, and the app would replace itself under an open window. Whatever the shape, the visibility test must use the OS window, and a test must show the updater still sees it.

While Cloud is shown, the existing ready-to-update prompt appears in the app's own strip.

**Open: a window left on Cloud all day.** Under today's rule it holds back automatic updates all day. That is true for a local screen too, but Cloud makes a long-open window likely. The bound belongs to the fast-updates work, not to this design.

Opening, switching, hiding or closing the Cloud view, losing its renderer, going offline, renewing its session and deleting its store send no stop, restart or disconnect to any agent, Manager or the background service. The app's own sign-out is a separate, confirmed action with its existing consequences.

## The window shape

Three shapes were considered. One is out, one cannot pass Cloud's gate, and the third is unproven.

| Shape | Finding |
| --- | --- |
| One web view that switches between local and Cloud | Out. The Cloud document would receive the app's invoke function and its status pushes. |
| A second view managed by Tauri in the same window | Needs Tauri's `unstable` feature, a new visibility test in the updater, a change at every `get_webview_window` call and a way to remove the shell plugin's click handler, which has no switch. Tauri 2.12.5's `navigate()` takes only an address, so this view cannot send `x-cotal-app` and Cloud would refuse its handoff. |
| A child view the app creates itself with Wry, outside Tauri's manager | Preferred if it measures clean. It gets no injected object, no plugin scripts and no label; the window stays a web view window, so the updater's test keeps working; Wry's `load_url_with_headers` can send the header. Cost: Wry becomes a direct dependency pinned to the exact version already in the lock file, with one copy in the tree, and the app handles resize, visibility and focus itself. |

For the third shape, Wry 0.57.1 has `build_as_child`, and Tauri's window gives the handle it needs, on macOS and Windows. On Linux that call is X11 only by Wry's own comment; Wayland needs `build_gtk` with a container of the app's own, because placing the view in the window's default box stacks it under the local view.

**Open: the trial.** Per system, for the third shape: no `__TAURI_INTERNALS__` and no `isTauri` in the Cloud page; a `_blank` click reaches the new-window callback; the updater still sees the window; the header arrives and `Sec-Fetch-Site` is `none`; layout beside the local view, including Wayland; keyboard focus moves between the two views; cold, warm and offline first paint. If the shape fails on a system, the view is unavailable there and the row "The view cannot start" applies. There is no second shape to fall back to and no runtime switch.

## The two icon strips

The app's own strip stays, with one-click access to the local screens. Cloud's strip stays too. Placement, spacing and the focus path between them are **open with the owner**: the trial supplies screenshots at the default and the minimum window width, with Cloud focused and with a local screen selected, and the owner chooses.

## What must pass before shipping

**Unit tests.** The origin function, with a trailing dot, the default port, user information, letter case, IDNA, `data:` and `blob:`. The macOS version gate. The check that no remote entry exists in the capability file or `tauri.conf.json`. The `next` check.

**Render cells** in [`desktop/test/render/fixtures.mjs`](../../desktop/test/render/fixtures.mjs), one per row of the state table and one per pair where the order matters: text, buttons present and absent, same-frame feedback, selected item and keyboard focus. Also the sign-out confirmation, the two one-line notices, and each local takeover.

**Hosted check** on macOS, Windows and Linux with the packaged app and the system engine, against a controlled page that reports to the test server: both tests under "Cloud has no app API", the address gate on every route listed, the new-window and download rules, the header on the handoff load, both caught paths, the repeat bound, a stale handoff after sign-out, store separation from the local pages and the browser, retired-store deletion after an interrupted sign-out, and update replacement with a stalled or crashed Cloud view. Process identity of the service, a Manager and an agent is compared before and after each Cloud operation.

**On a test machine, not on hosted runners.** The handoff against the real site behind its Cloudflare check, with a disposable sign-in. A sign-in recorded under the old address. The saved copy after seven idle days on macOS.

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
