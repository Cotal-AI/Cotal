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
for (const type of ["Presence", "AgentCard"]) {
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

// SPEC §6: the presence `prompts` counts are non-negative integers, which TypeScript cannot say.
const presencePrompts = definitions.PresencePrompts;
if (!presencePrompts?.properties?.open || !presencePrompts.properties.seq) throw new Error("expected PresencePrompts with open and seq");
for (const field of ["open", "seq"]) {
  presencePrompts.properties[field].type = "integer";
  presencePrompts.properties[field].minimum = 0;
}

const sleepAt = definitions.Presence?.properties?.sleep?.properties?.at;
if (!sleepAt) throw new Error("expected Presence.sleep.at");
sleepAt.type = "integer";
sleepAt.minimum = 0;
sleepAt.maximum = 8_640_000_000_000_000;

writeFileSync("spec/cotal.schema.json", `${JSON.stringify(schema, null, 2)}\n`);
