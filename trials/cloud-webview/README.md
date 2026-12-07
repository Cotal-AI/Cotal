# Cloud webview trial: round 6

Pushes to `trial/cloud-webview` run the trial on macOS 15, Windows Server 2022 and Ubuntu 24.04 hosted runners. Each runner uploads `results-<os>.json` and screenshots. The runner creates a private temporary profile. The child loads loopback fixtures, and the fixture reports through changes to its document title.

Tauri creates the main window and its local view. The trial creates and owns the second view with [Wry 0.57.1](https://docs.rs/wry/0.57.1/wry/), without an IPC handler. Linux runs both `build_as_child` under X11 and `build_gtk` in a `GtkFixed` over the local view. The Windows discard probe uses a native child HWND only if a direct cycle observes a local resize or focus mismatch.

Each step records its actions, observations, elapsed time and errors. Native event times use the app process clock; receipt times use the driver clock from before spawn. Paint Timing entries use the document clock. The second animation frame is recorded separately. Cold and warm launch separate processes sharing only the warm profile from the cold launch. The offline test closes the loopback server and reloads the same page in the warm process.

Load episodes join Wry callbacks, native events and the two loopback origins' request logs. Request records contain only method, target, time, port, fetch destination and user agent. Address changes use WebView2 `SourceChanged`, WKWebView `URL` KVO and WebKitGTK `notify::uri`. Reported mutation latency uses the difference between the page and native wall clocks. The ended-address check matches only those top-level native notifications, and keeps the frame and fetch requests as controls.

Permission and surface probes use a fresh child process per action and a native input click. The fixture records user activation and any script resolution or rejection. Desktop captures and local click reports show what the driver received while the surface could be open. Download artifacts include a before and after listing of the Downloads folder with unrelated names redacted.
