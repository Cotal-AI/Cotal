# Predictions for the Node SDK download retries

Written before the change, the test and any run, from the source at main 1f105c00704ba868bdb71e759d3d35eddd40d307. Nothing here
was run. Line numbers are main's.

## Today

- packages/workspace/scripts/build-native.mjs :23-29 calls `fetch` once, with `AbortSignal.timeout(60_000)`. A connection failure
  rejects with `TypeError: fetch failed` and a ConnectTimeoutError or similar as its cause, which is the 0.220.0 failure. A timeout
  rejects with a `TimeoutError`. Either ends the build on the first try.
- packages/seat/scripts/build-native.mjs :175-180 runs `curl.exe` once, with `--max-time 120` and no connect timeout. Any nonzero
  exit ends the build.

## After the change

The workspace script tries up to 3 times, but only when no answer came back. That means `fetch` rejected with `TypeError: fetch
failed`, or a `TimeoutError` came either before the headers or while the body was read. It waits 2 s between tries. Any other
outcome fails at once, on the first try:
- an answer that is not OK, such as a 404, gives `Node SDK download failed: 404`;
- a checksum mismatch gives `Node SDK checksum mismatch: <path>`;
- any other error while the body is read.

After 3 tries it throws `Node SDK download failed after 3 attempts: <path>`, with the last error as its `cause`. Node prints the
whole cause chain, so the connect error stays readable.

The seat script tries `curl.exe` up to 3 times, but only on exits 6 (name not resolved), 7 (no connection) and 28 (timed out). It
waits 2 s between tries. `--connect-timeout 10` is added. Every other exit fails at once:
- 22, which `--fail` gives for a server's answer such as a 404 or a 503;
- a signal;
- a missing executable;
- a checksum mismatch, which is checked after curl.

The failure message keeps its fields (path, status, signal, stderr, error) and ends with `, after N attempt(s)`.

Neither side retries a server's answer. So a 503 is not retried on either side.

## Longest total wait for one file

| side | cause | before | after |
|---|---|---|---|
| workspace | no connection (undici's own 10 s connect timeout) | 10 s | 3 × 10 + 2 × 2 = 34 s |
| workspace | connected, then stalled until the 60 s timeout | 60 s | 3 × 60 + 2 × 2 = 184 s |
| seat | no connection | up to 120 s | 3 × 10 + 2 × 2 = 34 s |
| seat | connected, then stalled until `--max-time 60` | 120 s | 3 × 60 + 2 × 2 = 184 s |

`--connect-timeout` bounds only the connection. A stall after connecting still runs to the 60 s limit on each try. The workspace
downloads its files in parallel. The seat downloads its two files one after the other, so its worst case is twice the row above.

After review, the seat's limit per try went from 120 s to 60 s, the limit the workspace already had for the same files. The
Windows job runs both builds, so its downloads take at most 184 + 368 = 552 s of the job's 10 minutes.

## The tests

Workspace: a new `smoke:workspace-native-sdk-download` (packages/workspace/smoke/native-sdk-download.smoke.ts), registered in
package.json with its own gate fragment.
- It copies scripts/ and native/node-sdk.json into a temp folder and sets the pinned headers digest to that of the fake bytes. The
  shipped URL and the shipped pin stay as they are.
- It runs the unchanged script through `--import` of a preload, which:
  - sets `process.platform` to darwin, so only the headers are fetched;
  - replaces `fetch` with a scripted one that logs each URL;
  - replaces `setTimeout` for the 2 s retry wait only: the wait is logged and runs at once;
  - puts a fake `tar` alone on PATH, which logs that it ran and exits 3.

| row | fetch answers | fetch calls | waits logged | tar reached | the run says |
|---|---|---|---|---|---|
| refused twice, then OK | fetch failed, fetch failed, 200 | 3 | 2000, 2000 | yes | stops at the fake tar |
| a timeout, then OK | TimeoutError, 200 | 2 | 2000 | yes | stops at the fake tar |
| a body timeout, then OK | 200 with a body that errors TimeoutError, 200 | 2 | 2000 | yes | stops at the fake tar |
| no answer three times | fetch failed × 3 | 3 | 2000, 2000 | no | `Node SDK download failed after 3 attempts: node-v22.23.3-headers.tar.gz`, and the connect error printed as its cause |
| 404 | 404 | 1 | none | no | `Node SDK download failed: 404` |
| wrong bytes | 200 with other bytes | 1 | none | no | `Node SDK checksum mismatch: node-v22.23.3-headers.tar.gz` |

Every logged URL is `https://nodejs.org/dist/v22.23.3/node-v22.23.3-headers.tar.gz`. Confidence is high for every row except the
body timeout. That one is medium: it relies on `arrayBuffer()` rejecting with the stream's own error.

Seat: four new rows in packages/seat/smoke/platform.smoke.ts, run through its existing route, the unchanged script with a fake
`curl.exe` and the win32 preload. That preload also replaces `Atomics.wait` for the retry wait, so the waits are logged, not slept.
The fake curl logs each call.

| row | curl exits | curl calls | waits | the run says |
|---|---|---|---|---|
| timed out twice, then OK | 28, 28, 0 | 3 for the headers, then 1 for node.lib | 2000, 2000 | `Node SDK checksum mismatch for win-<arch>/node.lib`: the fake library bytes don't match the real pin, which is the stop the row wants |
| no connection three times | 7, 7, 7 | 3 | 2000, 2000 | `Node SDK download failed for node-v22.23.3-headers.tar.gz: status 7, signal null, stderr "", after 3 attempts` |
| a server's answer | 22 | 1 | none | `... status 22, signal null, stderr "", after 1 attempt` |
| wrong bytes | 0 with other bytes | 1 | none | `Node SDK checksum mismatch for node-v22.23.3-headers.tar.gz` |

The existing seat rows still pass: their expected text is a prefix of the new message. The curl argv includes
`--connect-timeout 10`.

## Not changed

- No new dependency, and no change to the pinned version, the digests or the URLs.
- scripts/native-artifact-source.mjs reuses a native build only when its inputs are identical, and both script folders are among
  those inputs. A changed script means a fresh build. So the changed `sourceHashes` doesn't break a reused receipt.
- The changeset names both packages. The workspace script is in the tarball, but no install hook runs it.
