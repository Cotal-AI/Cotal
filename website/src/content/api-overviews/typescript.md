TypeDoc generates this reference from the source of each published `@cotal-ai/*` package
when the documentation site is built. Each import path is a module. A package's main import
path is its `index` module, so `@cotal-ai/core` is documented as `index` and
`@cotal-ai/core/session-browser` as `session-browser`.

A signature can name a type that no import path exports. That type appears by name, without
a link, and the docs build reports it as a TypeDoc warning.

The guides explain how the packages fit together:

- [TypeScript SDK](/api-reference/embedding/) lists the published packages and how to install them.
- [Examples](/api-reference/embedding/#examples) are working programs built on these packages.

To implement a client in another language, start with the [Cotal wire specification](https://github.com/Cotal-AI/Cotal/blob/main/SPEC.md).
