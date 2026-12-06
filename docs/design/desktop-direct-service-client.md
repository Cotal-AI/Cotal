# Desktop requests without a helper process

## Goal and measurements

The app should hold one authenticated connection to the background service. The service should answer app requests itself. The app should not start Node for each request or keep another Node process alive permanently.

Released Cotal 0.197.1 takes the following time for 30 individual bridge calls on each hosted system. Values are median / 95th percentile / maximum in milliseconds. The fixture has a real installed service, no signed-in account and no Managers.

| Request | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Status | 1373 / 1428 / 1438 | 1062 / 1687 / 1911 | 2803 / 2877 / 2916 |
| Spaces | 1325 / 1367 / 1401 | 1117 / 1699 / 1778 | 1589 / 1610 / 1644 |
| Service status | 1324 / 1364 / 1364 | 879 / 1116 / 1228 | 1591 / 1626 / 1632 |

The time from result to process exit is small. Preserve the existing one-shot exit contract. A second measurement separates bare Node startup, CLI startup, a warm authenticated service call and a warm bridge call. Warm status should reach the app in under 50 ms on an idle fixture. Measure occupied fixtures separately. Status currently refreshes agent and connector information and checks restart evidence. The bridge also checks service ownership. These reads can take time independently of Node startup.

## Where requests belong

The service already implements most operations in `bin/daemon/worker.ts` and `server.ts`. `bin/daemon/desktop.ts` translates app requests, checks versions, adds ownership information and runs local maintenance. Move only service-owned work into the service. The Rust app owns transport, its own version and location, and app-only presentation. It must not infer authority from a successful connection alone.

In the interim, one bundled Node process carries the watch and the short requests. Each request uses the existing verified client; mutations are sent once. Long operations keep their isolated one-shot bridge. In the direct design, a single verified service connection carries correlated requests and status events. A one-shot bundled CLI remains for local maintenance that must work without a service or must replace that service.

| Operation | Interim | End state and reason |
| --- | --- | --- |
| about | Helper | Rust app supplies its own version and OS metadata. Service supplies its computer name when available. |
| command-line | One-shot | Local installer command adoption. It changes app-owned OS files and works without service. |
| status | Helper | Service returns status; app projects version and verified installation ownership. |
| status-watch | Helper | Same direct connection delivers correlated pushed status. |
| log | Helper | Service reads its own log when available; bounded local read when stopped. |
| update-policy | Helper | Service reads/writes shared preferences when available; local fallback for stopped service and updater. |
| update-latest | Helper | App release lookup, independent of service. Use native release client or local one-shot. |
| update-release | Helper | App release assets, independent of service. Same as update-latest. |
| update-settings | Helper | Service preference mutation. |
| service | Helper | Service supplies lifecycle portrait; local one-shot if service absent. |
| name | Helper | Service owns computer name and rename. |
| spaces | Helper | Service owns cached and refreshed space catalog. |
| service-status | Helper | Service owns connection and Manager observations. |
| connect-check | Helper | Existing service readiness operation. |
| register | Helper | Existing service registration operation. |
| register-again | Helper | Service renews the registration through existing checks. |
| service-connect | Helper | Existing service connection operation. |
| service-disconnect | Helper | Service withdraws only the selected space and confirms outcome. |
| space-intent | Helper | Existing service Add and intent mutation. |
| space-recover | Helper | Existing service custody transition. |
| manager-start | Helper | Existing service Manager start; separate deadline, no blocking watch. |
| start | Helper | Local one-shot if service is stopped: the service cannot start itself. |
| stop | Helper | Local one-shot controls native task/unit and confirms stop. |
| restart | One-shot | Local operation replaces/restarts the service. |
| remove-service | One-shot | Local operation removes native registration after consent. |
| install | One-shot | Local creation of native registration and service. |
| setup | One-shot | Works before service exists. Retain progress and local discovery. |
| login | One-shot | Service owns device sign-in. Direct request can carry progress and cancellation later. |
| logout | Helper | Service owns logout when running; local cleanup path remains available when stopped. |
| agent-stop | One-shot | Existing service agent operation, direct when parity is proven. |
| agent-terminal | One-shot | Service returns verified terminal arguments; Rust performs existing native launch. |
| agent-apps | Helper | Service owns inventory and pickup. Local inspection remains available without service. |
| agent-app-install | One-shot | Installer process and its lifetime need an independent local owner. |
| agent-app-sign-in | One-shot | Local installer/sign-in process ownership and progress. |
| repair-plan | Helper | Service-owned checks may move into service; stopped service needs local one-shot plan. |
| repair-apply | One-shot | Local repair can start or replace a service; keep consent and progress. |

The app has 36 request variants today. Some are accepted by the bridge but currently used only inside setup. Preserve the closed operation list; a direct connection does not grant a generic command interface.

## Authentication and connection lifetime

Endpoint naming and peer proof are in `bin/daemon/endpoint.ts`, `client.ts` and `packages/seat/native/peercred*.c`. Implement the same rules in Rust using native APIs. The TypeScript client remains for the CLI. Keep a shared fixture and expected outcomes, rather than relying on two independent sets of assertions.

On Linux, resolve the user runtime directory, check directory ownership and mode, check the socket, then use `SO_PEERCRED` on the connected socket. On macOS, use the native user cache directory, `LOCAL_PEERCRED` and `LOCAL_PEERPID`. On Windows, derive the named pipe from the current SID, open with identification-only security quality of service and a bounded wait, then read the server PID, token user and creation time through the native APIs. All platforms compare the live peer with the protected daemon lifetime record, including its creation time. Reject before sending any request if a check fails. Keep the same handle used for verification. Do not trust a user-supplied endpoint or executable.

| Shared case | Both clients must observe |
| --- | --- |
| Owned service with matching lifetime | Request and correct result |
| Service absent | Not running, no request sent |
| Foreign user or denied pipe access | Peer identity refusal |
| Same user but wrong PID | Lifetime owner refusal |
| PID reused with different creation time | Lifetime owner refusal |
| Missing, unreadable or empty lifetime record | Refusal, not inferred ownership or absence |
| Unix directory or socket permissions/owner invalid | Refusal before connect |
| Unix path is a symlink or wrong file type | Refusal before connect |
| Peer closes during identification | Refusal, no request sent |
| Pipe busy or socket timeout | Bounded timeout |
| Unknown protocol/version or malformed frame | Refusal, no mutation sent for incompatible protocol |
| Oversized frame, duplicate or wrong request ID | Bounded rejection and connection recovery |
| Service replaced while connected | Old pending operations fail or reconcile; new connection obtains fresh identity |

Run identical fixtures against `openVerified` and the Rust client on all three hosted operating systems. Positive cases also test that status, spaces and service-status match the current bridge projections. The existing native peer identity tests are the starting point.

The server already supports several requests on one connection, including watch and finite responses (`server.ts:236–405`). It limits connections to 64 requests today. The direct client must rotate a connection at the bound, or the service must add a bounded persistent app session with per-request and in-flight limits. Do not remove input bounds globally. Preserve 64 KiB line limits and request IDs. The app keeps one connection except during a short reconnect. It fails pending requests on disconnect, never silently replays a mutation, and refreshes the watch after authentication. A newly connected service may be a different version. Read compatible status, but preserve the existing version/protocol guards on mutations. The app never loads another installation's code to match it.

The Rust transport owns timeouts, cancellation and correlation. A hung request has its own bound; closing a connection invalidates all unanswered IDs. Long requests or login streams must not block status events. Keep the existing per-operation deadlines until measurement supports separate changes. The app's initial screen paints from the latest pushed status. Actions return their own result; the next valid watch frame confirms the new state. A removed row must remain until authoritative removal is confirmed. Account-wide disconnect still verifies each target, and agent stop must not hide an agent before verified retirement. These checks can use a newer watch frame or an authoritative mutation result instead of another unconditional status poll.

## Update and interim lifetime

The interim helper is owned by the Rust app, not the webview. It uses correlated bounded frames and keeps one process for watch and ordinary requests. Start it from the packaged runtime, verify its own version and maintain a generation for pending requests. If it dies, report the unanswered requests as unconfirmed and start it for the next request. No one-shot fallback for requests assigned to the helper. Never replay a sent mutation. Separate local one-shot requests remain explicit.

The app update admission already drains active operations. Extend it to stop the watch and ask the helper to exit before replacing files. Wait within a measured bound and kill only the app-owned helper if it does not exit. Keep service and Manager processes untouched. A Windows hosted update cell must confirm the helper exits, its runtime files can be replaced, and the new app can reconnect. Linux service-only replacement and all service restarts reconnect without restarting the window. Native app replacement continues to use the existing app relaunch flow.

Remove the interim helper when direct status, watch and short operations have matching response and refusal tests, and the local-only operations have explicit one-shot routes. It is not a permanent compatibility fallback. The direct route has no Node process to drain when replacing a service.

## Size and order

These estimates are lines of implementation and tests, not a commitment to new abstractions.

| Step | Files | Rough size |
| --- | --- | --- |
| Baseline measurements and fixture | 2–4 | 150–300 lines |
| Independent cheap removals | 2–4 | 50–150 lines |
| Interim shared Node stdio helper, watch, lifecycle and failure tests | 5–8 | 350–650 lines |
| Direct Rust endpoint, peer and lifetime proof on three OSes, shared fixtures | 6–10 | 450–850 lines |
| Direct status/watch/spaces/service-status, version and ownership projection | 4–7 | 200–400 lines |
| Direct short mutations, remove duplicate refreshes, local fallback routing | 5–10 | 300–600 lines |
| Update and UI performance proofs | 3–6 | 200–400 lines |

Measure first, then land cheap independent changes. The exit wait is not worth a contract change based on the baseline. Cache Linux terminal detection per app run. Next choose whether the interim helper saves time. The first direct route includes native proof on three systems, so it is not just three request handlers. If the shared peer fixture and first direct read route fit the same delivery window as the interim helper, skip the interim and build the direct route first. Otherwise ship the interim only as a measured bridge to the direct implementation. Do not build both transports indefinitely.

Measure before and after on the same hosted OS runners: cold helper or connection start, 30 warm reads, process counts and memory (RSS or working set), click to first visible change and click to final verified state. Direct status tests use the real service. The real app window is needed for click-to-paint, confirmed Remove and watch-driven UI behavior. Include idle and occupied fixtures. No changes in this design are intended for the frozen release.
