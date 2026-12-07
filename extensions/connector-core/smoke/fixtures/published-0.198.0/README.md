# The published 0.198.0 reader, vendored

`agui.js` is the built reader module of `@cotal-ai/connector-core@0.198.0`, byte for byte, taken from the
registry tarball with `npm pack @cotal-ai/connector-core@0.198.0` into a scratch folder outside the
repository. It is never retyped and never rebuilt. `agui-run-usage.smoke.ts` runs it against the frames
this tree emits, to show that a reader released before `cotal.usage` carried a model still parses,
fences and keeps them.

| | |
|---|---|
| Package | `@cotal-ai/connector-core@0.198.0` |
| Tarball integrity (registry `dist.integrity`) | `sha512-mOEG3O3VGqDi0Y9WswgrxpRU49OnHJN7B2jJ64GKgvN7uoeImaol38iuGSRnQqCzmfY108oabXmVouCkn8gKPw==` |
| Tarball shasum (registry `dist.shasum`) | `8095c4a588ef8d8babaa0559a13a130bb37ba795` |
| File in the tarball | `package/dist/agui.js` |
| sha256 of `agui.js` | `b271cc9e776bb876c4d381abd167a942534c5b3076c3da8cc2a6fec631e7ac63` |

The smoke recomputes the file's sha256 and compares it with the value above, so an edit to the fixture
turns that cell red.

The module imports only `@cotal-ai/core` (the frame kind, the event types, `isAguiFramePart` and
`toolViewDefect`). Those four resolve to this workspace's core, not to 0.198.0's, because an npm alias would
resolve every `@cotal-ai` dependency of the old package to the workspace's new code as well. The reader
logic under test, its parse, its closed-schema fence and its egress policy, is the published one.
