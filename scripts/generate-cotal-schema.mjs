import { writeFileSync } from "node:fs";
import stringify from "safe-stable-stringify";
import { createGenerator } from "ts-json-schema-generator";

// Parse the source once and reuse the generator for all three roots.
const generator = createGenerator({
  path: "packages/core/src/types.ts",
  tsconfig: "tsconfig.json",
  additionalProperties: true,
});
// Keep the CLI's stable key order and detached schema objects before post-processing.
const generate = (type) => JSON.parse(stringify(generator.createSchema(type)));

const schema = generate("CotalMessage");
const definitions = schema.definitions ?? {};
const message = definitions.CotalMessage;
const part = definitions.Part;
const extensionPartKind = definitions.ExtensionPartKind;
for (const type of ["Presence", "AgentCard", "ToolView"]) {
  const extra = generate(type).definitions ?? {};
  for (const [name, definition] of Object.entries(extra)) definitions[name] ??= definition;
}

if (!message?.anyOf || message.anyOf.length !== 3) {
  throw new Error("expected CotalMessage to generate three routing variants");
}

const routes = ["channel", "to", "toService"];
for (const variant of message.anyOf) {
  const required = variant.required ?? [];
  const route = routes.find((field) => required.includes(field));
  if (!route) throw new Error("CotalMessage variant is missing a required route field");
  const forbidden = routes.filter((field) => field !== route);
  variant.not = { anyOf: forbidden.map((field) => ({ required: [field] })) };
}
message.oneOf = message.anyOf;
delete message.anyOf;

// One variant per CORE kind plus the reverse-DNS extension variant. The count is asserted rather
// than inferred so adding a core kind cannot silently skip the `oneOf` conversion below — which is
// what makes the variants mutually exclusive instead of merely permitted.
const PART_VARIANTS = 4; // text, data, artifact, extension
if (!part?.anyOf || part.anyOf.length !== PART_VARIANTS) {
  throw new Error(`expected Part to generate ${PART_VARIANTS} variants (text, data, artifact, extension), got ${part?.anyOf?.length}`);
}
// The schema is AUTHORITATIVE for message shapes (SPEC §5), so it must not be looser than the
// runtime guard — a schema admitting `digest: "banana"` while `isArtifactPart` refuses it means the
// two disagree about what a conformant message is, and the spec says the schema wins. TypeScript
// cannot express either constraint, so both are pinned here, the same way ExtensionPartKind's
// pattern is below.
const artifactPart = part.anyOf.find((v) => v.properties?.kind?.const === "artifact");
if (!artifactPart) throw new Error("expected an artifact Part variant");
artifactPart.properties.digest.pattern = "^sha256:[0-9a-f]{64}$";
artifactPart.properties.size.type = "integer";
artifactPart.properties.size.minimum = 0;

part.oneOf = part.anyOf;
delete part.anyOf;

if (!extensionPartKind) {
  throw new Error("expected ExtensionPartKind definition");
}
extensionPartKind.pattern = "^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$";

// SPEC §6: the presence `prompts` and `sent` counts are non-negative integers, which TypeScript
// cannot say.
for (const [name, fields] of [["PresencePrompts", ["open", "seq"]], ["PresenceSent", ["waiting", "seq"]]]) {
  const def = definitions[name];
  if (!fields.every((field) => def?.properties?.[field])) throw new Error(`expected ${name} with ${fields.join(" and ")}`);
  for (const field of fields) {
    def.properties[field].type = "integer";
    def.properties[field].minimum = 0;
  }
}

// SPEC §6: the presence `options.seq` settings counter is a non-negative integer too.
const presenceOptions = definitions.PresenceOptions;
if (!presenceOptions?.properties?.seq) throw new Error("expected PresenceOptions with seq");
presenceOptions.properties.seq.type = "integer";
presenceOptions.properties.seq.minimum = 0;

// SPEC §6: the presence `nativeControls.seq` native controls counter is a non-negative integer too.
const presenceNative = definitions.PresenceNativeControls;
if (!presenceNative?.properties?.seq) throw new Error("expected PresenceNativeControls with seq");
presenceNative.properties.seq.type = "integer";
presenceNative.properties.seq.minimum = 0;
// The counter is a hint and carries nothing else: no row, state or link may ride beside `seq`.
presenceNative.additionalProperties = false;
const nativePins = definitions.Presence?.properties?.nativeControlsOutputDigests;
if (!nativePins?.items) throw new Error("expected Presence.nativeControlsOutputDigests as an array");
nativePins.items.pattern = "^sha256:[0-9a-f]{64}$";
nativePins.maxItems = 8;
nativePins.minItems = 1;

const sleepAt = definitions.Presence?.properties?.sleep?.properties?.at;
if (!sleepAt) throw new Error("expected Presence.sleep.at");
sleepAt.type = "integer";
sleepAt.minimum = 0;
sleepAt.maximum = 8_640_000_000_000_000;

// SPEC 13.19: a tool call view is closed at every level, and its bounds are the ones
// `packages/core/src/tool-view.ts` enforces. JSON Schema counts string length in code points, as
// that validator does. The 1 MiB bound on the whole view has no JSON Schema keyword.
const toolView = definitions.ToolView;
const toolViewLocation = definitions.ToolViewLocation;
const toolViewDiff = definitions.ToolViewDiff;
if (!toolView?.properties?.title || !toolView.properties.locations || !toolView.properties.diffs) throw new Error("expected ToolView with title, locations and diffs");
if (!toolViewLocation?.properties?.path || !toolViewLocation.properties.line) throw new Error("expected ToolViewLocation with path and line");
if (!toolViewDiff?.properties?.path) throw new Error("expected ToolViewDiff with path");
for (const definition of [toolView, toolViewLocation, toolViewDiff]) definition.additionalProperties = false;
toolView.properties.title.minLength = 1;
toolView.properties.title.maxLength = 256;
toolView.properties.locations.maxItems = 64;
toolView.properties.diffs.maxItems = 64;
for (const definition of [toolViewLocation, toolViewDiff]) {
  definition.properties.path.minLength = 1;
  definition.properties.path.maxLength = 4096;
}
toolViewLocation.properties.line.type = "integer";
toolViewLocation.properties.line.minimum = 1;

writeFileSync("spec/cotal.schema.json", `${JSON.stringify(schema, null, 2)}\n`);
