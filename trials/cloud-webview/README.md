# Cloud webview trial: round 6

Pushes to `trial/cloud-webview` run the trial on macOS 15, Windows Server 2022 and Ubuntu 24.04 hosted runners. Each runner uploads `results-<os>.json` and screenshots. The runner creates a private temporary profile. The child loads loopback fixtures, and the fixture reports through changes to its document title.

Tauri creates the main window and its local view. The trial creates and owns the second view with [Wry 0.57.1](https://docs.rs/wry/0.57.1/wry/), without an IPC handler. Linux runs both `build_as_child` under X11 and `build_gtk` in a `GtkFixed` over the local view. The Windows discard probe uses a native child HWND only if a direct cycle observes a local resize or focus mismatch.

Each step records its actions, observations, elapsed time and errors. Native event times use the app process clock; receipt times use the driver clock from before spawn. Paint Timing entries use the document clock. The second animation frame is recorded separately. Cold and warm launch separate processes sharing only the warm profile from the cold launch. The offline test closes the loopback server and reloads the same page in the warm process.

Load episodes join Wry callbacks, native events and the two loopback origins' request logs. Request records contain only method, target, time, port, fetch destination and user agent. Address changes use WebView2 `SourceChanged`, WKWebView `URL` KVO and WebKitGTK `notify::uri`. Reported mutation latency uses the difference between the page and native wall clocks. The ended-address check matches only those top-level native notifications, and keeps the frame and fetch requests as controls.

Permission and surface probes use a fresh child process per action and a native input click. The fixture records user activation and any script resolution or rejection. Desktop captures and local click reports show what the driver received while the surface could be open. Download artifacts include a before and after listing of the Downloads folder with unrelated names redacted.

Storage probes relaunch with the same profile or WKWebsiteDataStore identifier, then drop the child and attempt deletion. The macOS configuration variant supplies its own named store to Wry. HTTPS uses a certificate created inside the job: WebView2 matches the origin and certificate in its certificate-error callback, WKWebView compares the leaf in its server-trust challenge, and WebKitGTK registers the certificate for loopback in the trial context. The UA probe compares the default with `FixtureProbe/1` appended through each engine's settings and records the document, image, fetch and worker requests.

Item 19 uses a separate default-menu process. It captures the menus over a link, image, selected text and plain element. WebView2 exposes labels and names, WebKitGTK exposes stock actions, and macOS records AppKit menu tracking notifications when delivered. For recognized enabled commands it captures the keyboard highlight before activation and records subsequent native events, requests and the desktop. Item 12 retains the Windows disabled-menu setting and records local-strip clicks before and after the dismissal attempt.

Wry 0.57.1's [WebView2 initialization](https://docs.rs/wry/0.57.1/x86_64-pc-windows-msvc/src/wry/webview2/mod.rs.html#677-679) casts to `ICoreWebView2Settings9` and calls `SetIsNonClientRegionSupportEnabled(true)` on line 678. The refusal probe applies `false` on the child after creation, then tests a page drag region. It also cancels Basic authentication on Windows and claims the authentication, fullscreen and context-menu signals on Linux.

Both Linux modes remain in the result. `direct` uses X11 `build_as_child`; `gtk` uses `build_gtk` in the trial `GtkFixed`. Compare their raw click, typing, Tab and Shift+Tab traces under item 3. New probes write to item 20 (private relaunch and disk listings), 21 (ten fresh views and process-tree RSS), 22 (Windows focus bridge), and 23 (native refusal settings and callbacks).

Items 24–26 use the same local-only HTTPS fixture and a neutral `__Host-fixture-view` cookie. Item 24 creates ten writer/reader pairs, queues the reader immediately after the writer is discarded, and records Windows profile deletion attempts separately. Item 25 calls `cookies_for_url` from the finished page-load callback and from a separate event-loop command in independent processes. A process that enters the call without returning within ten seconds is stopped. Item 26 scans the trial data and cache roots for the literal marker in UTF-8 and UTF-16. It records file names and sizes, plus read errors. It cannot detect encrypted or compressed marker values through a literal match.

## Follow-up result fields

27. **Stable Tauri child discard:** Item 4 records ten Windows direct make/drop/resize/focus cycles. The trial manifest omits Tauri's `unstable` feature; the local screen uses the stable `WebviewWindow` API.
28. **HttpOnly native read:** Item 25 records whether Wry returned the Secure HttpOnly fixture cookie and elapsed milliseconds, including the call after the load callback returns.
29. **`localhost` Secure cookie:** Item 25 `secureControl` reports whether the fixture server received its Secure HttpOnly cookie on a second HTTPS `localhost` request. Both native calls also use `localhost`.
30. **Ordinary disk control:** Item 26 `ordinaryControl` records the same writes and scans after discard and after quit, with a different marker and a dedicated persistent profile.
31. **Private mode read-back:** Windows `profile-private-mode` events report the native `IsInPrivateModeEnabled` value or the API error.
32. **Single-entry close:** Windows and both Linux modes record `history.length`, native close events, and Windows HWND existence or GTK widget destruction before driver cleanup.
33. **Refused Basic challenge:** Item 23 records Linux `load-failed` domain and numeric code. Windows records whether the original fixture HTTP 401 document remains.
34. **Browser surfaces:** Records API types, trusted chooser clicks, page outcomes and screenshots, plus TLS client-certificate requests. Credentials are checked for API presence without invoking sign-in. AirPlay is attempted on macOS only.
35. **Debug Inspect entry:** The hosted driver builds the same trial with Cargo's debug profile, sets Wry devtools off, and records the default right-click menu and screenshot. The native trace prints the debug-assertions setting.
