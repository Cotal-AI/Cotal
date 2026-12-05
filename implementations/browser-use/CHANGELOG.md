# @cotal-ai/browser-use

## 0.197.0

No changes in this release.

## 0.196.0

### Patch Changes

- 6937d89: Agents can drive hosted Browser Use browsers through a registered endpoint while a person watches the live view, with the new `@cotal-ai/browser-use` extension. `cotal browser-use serve --key-file <path> --endpoint <name>` serves `run`, `status`, `stop-run` and `close` under the `browser-use.drive` capability and `watch` under `browser-use.watch`, so an owner grants them separately. Only the caller that opened a session can use it. A session whose caller stops calling is closed and its browser stopped, and shutdown stops every browser the server opened. Before the extension is added, `cotal browser-use` names the package that provides it.
