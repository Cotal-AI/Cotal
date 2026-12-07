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
`toolViewDefect`), and those resolve to this workspace's core. They are not vendored: `toolViewDefect` comes
from core's `tool-view.js`, which imports `canonical-json.js`, which imports the npm package
`json-canonicalize`, and an npm alias would resolve every `@cotal-ai` dependency of the old package to the
workspace's new code. The reader logic under test, its parse, its closed-schema fence and its egress policy,
is the published one. To show that the core it runs on is the release's, the smoke also compares the three
built core files that carry those four constants with the 0.198.0 core tarball:

| | |
|---|---|
| Package | `@cotal-ai/core@0.198.0` |
| Tarball integrity (registry `dist.integrity`) | `sha512-dw2q81mqujJZ7R2yWmQu9kzbhQOte/EeK2/BKudsNtADeKeMl4fRj+/53M6DMszJk89OatCTHRhMoy3PQpMBzw==` |
| Tarball shasum (registry `dist.shasum`) | `d218473e9e0c2a7e77ffd0cde352ca7b404e3221` |
| `package/dist/agui-kind.js` sha256 | `f7833bf907a0619bf7af37811dede91d76b368503869ac3eccfb30f6bf05d3af` |
| `package/dist/tool-view.js` sha256 | `67c7188207d897ea2ae5512a2ae796371bfaae3e573b8576eb2a2bbf29badf40` |
| `package/dist/canonical-json.js` sha256 | `6c003824c6ccb7cee5b808d52800be3f356b93622409d9d3e42023b4d24dffb1` |

The pin is about those bytes, so it goes red on any change to those three files, and its message says that the
frozen 0.198.0 reader no longer runs on 0.198.0's own modules, so that whoever changes one decides then whether
to vendor the release's core modules after all. At the head that added it, the branch changes nothing under
`packages/core`.

`json-canonicalize` is the one part this pin does not cover. `canonical-json.js` imports it, and core 0.198.0
declares it as `"json-canonicalize": "2.0.0"`, an exact version, which the registry serves as 2.0.0. This
workspace declares the same exact version, and `pnpm-lock.yaml` resolves `json-canonicalize@2.0.0`. They
do not differ today, but nothing in the smoke checks it.
