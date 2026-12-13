/**
 * Tolerated outputs without a broker (SPEC 13.7 "Tolerated output"): the earlier-output comparison
 * and the delta it yields, the removal that answers in the pinned contract, the one pin predicate,
 * the responder's proof of what it lists, the cluster document's grammar, the browser generator's
 * check, and a browser host's fallback to its highest earlier held revision of a cluster URN.
 *
 * Run: pnpm smoke:contract-tolerance
 */
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import {
  buildClusterDocument, compileContract, contractDigest, parseClusterDocument, pinsServedContract, serviceContractTable,
  singleDocumentClosure, ContractInvalidError, EpEnvelopeError, VOID_SCHEMA,
} from "../src/index.js";
import { applyOutputDelta, earlierOutputContracts, earlierOutputDelta } from "../src/contract-tolerance.js";
import { browserServiceSurface, type BrowserContractSet } from "../src/browser-control.js";
import { generateBrowserContracts } from "../src/browser-validators-build.js";
import { prepareContractValidator } from "../src/contract-validator.js";
import { describeContracts } from "../src/endpoint-serve.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const digestOf = (root: unknown) => singleDocumentClosure(root).closureDigest;
const closed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, properties, ...extra });
const notEarlier = (served: unknown, earlier: unknown, why: RegExp) =>
  assert.throws(() => earlierOutputDelta(served, earlier, "fixture"), (e: unknown) => e instanceof ContractInvalidError && why.test(e.message));

// The served output adds `extra` at the root, `added` inside `inner`, and `tag` inside each item.
const EARLIER = closed({
  name: { type: "string" },
  inner: closed({ kept: { type: "integer" } }),
  items: { type: "array", items: closed({ id: { type: "string" } }) },
}, { required: ["name"] });
const SERVED = closed({
  name: { type: "string" },
  inner: closed({ kept: { type: "integer" }, added: { type: "integer" } }),
  items: { type: "array", items: closed({ id: { type: "string" }, tag: { type: "string" } }) },
  extra: { type: "string" },
}, { required: ["name"] });

// The comparison: what it accepts and the delta it yields.
const delta = earlierOutputDelta(SERVED, EARLIER, "fixture");
assert.deepEqual([...(delta.drop ?? [])], ["extra"]);
assert.deepEqual([...(delta.properties?.get("inner")?.drop ?? [])], ["added"]);
assert.deepEqual([...(delta.properties?.get("items")?.items?.drop ?? [])], ["tag"]);
assert.ok(Object.isFrozen(delta));
const underOpen = earlierOutputDelta({ type: "object", properties: { inner: closed({ a: { type: "string" }, b: { type: "string" } }) } },
  { type: "object", properties: { inner: closed({ a: { type: "string" } }) } }, "fixture");
assert.deepEqual([...(underOpen.properties?.get("inner")?.drop ?? [])], ["b"], "a closed site below an open ancestor takes an addition");
const nullable = earlierOutputDelta(closed({ a: { type: "string" }, b: { type: "string" } }, { type: ["object", "null"] }), closed({ a: { type: "string" } }, { type: ["object", "null"] }), "fixture");
assert.deepEqual([...(nullable.drop ?? [])], ["b"], "a site typed object or null takes an addition");

// The comparison: what it refuses.
notEarlier(EARLIER, EARLIER, /identical/);
notEarlier(EARLIER, SERVED, /is removed/);
notEarlier(closed({ title: { type: "string" } }), closed({ name: { type: "string" } }), /is removed/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { required: ["a", "b"] }), closed({ a: { type: "string" } }, { required: ["a"] }), /required/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { required: ["b"] }), closed({ a: { type: "string" } }), /required/);
notEarlier({ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } }, { type: "object", properties: { a: { type: "string" } } }, /no property may be added/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { minProperties: 1 }), closed({ a: { type: "string" } }, { minProperties: 1 }), /no property may be added/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { dependentRequired: { a: ["a"] } }), closed({ a: { type: "string" } }, { dependentRequired: { a: ["a"] } }), /no property may be added/);
for (const keyword of ["anyOf", "oneOf", "allOf"])
  notEarlier({ [keyword]: [closed({ a: { type: "string" }, b: { type: "string" } })] }, { [keyword]: [closed({ a: { type: "string" } })] }, /differs/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { enum: [{ a: "x" }] }), closed({ a: { type: "string" } }, { enum: [{ a: "x" }] }), /differs/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { const: { a: "x" } }), closed({ a: { type: "string" } }, { const: { a: "x" } }), /differs/);
notEarlier({ type: "array", uniqueItems: true, items: closed({ a: { type: "string" }, b: { type: "string" } }) },
  { type: "array", uniqueItems: true, items: closed({ a: { type: "string" } }) }, /differs/);
notEarlier(closed({ a: { type: "string", maxLength: 9 } }), closed({ a: { type: "string", maxLength: 8 } }), /differs/);
notEarlier({ not: closed({ a: { type: "string" }, b: { type: "string" } }) }, { not: closed({ a: { type: "string" } }) }, /differs/);
notEarlier({ if: closed({ a: { type: "string" }, b: { type: "string" } }) }, { if: closed({ a: { type: "string" } }) }, /differs/);
notEarlier(closed({}, { patternProperties: { "^x": closed({ a: { type: "string" }, b: { type: "string" } }) } }),
  closed({}, { patternProperties: { "^x": closed({ a: { type: "string" } }) } }), /differs/);
notEarlier(closed({ inner: closed({ a: { type: "string" }, b: { type: "string" } }) }, { enum: [{}] }),
  closed({ inner: closed({ a: { type: "string" } }) }, { enum: [{}] }), /differs/);
notEarlier({ additionalProperties: false, properties: { a: { type: "string" }, b: { type: "string" } } },
  { additionalProperties: false, properties: { a: { type: "string" } } }, /no property may be added/);
notEarlier(closed({ a: { enum: ["x", "y"] } }), closed({ a: { enum: ["x"] } }), /differs/);
notEarlier(closed({ a: { type: "string" }, b: { type: "string" } }, { additionalProperties: true }), closed({ a: { type: "string" } }, { additionalProperties: true }), /no property may be added/);
notEarlier(closed({ a: { type: "string", description: "new" } }), closed({ a: { type: "string", description: "old" } }), /differs/);
notEarlier(closed({ a: { type: "integer" } }), closed({ a: { type: "number" } }), /differs/);
notEarlier(closed({ a: { type: "string" } }, { $defs: { x: { type: "string" } } }), closed({ a: { type: "string" } }), /in one schema only/);
notEarlier(closed({ a: { $ref: "#/$defs/x" } }, { $defs: { x: { type: "string" } } }), closed({ a: { type: "string" } }), /reference/);
notEarlier(closed({ a: { type: "string" } }), closed({ a: { $ref: "#/$defs/x" } }, { $defs: { x: { type: "string" } } }), /reference/);

// The removal: exactly the additions, nested and in arrays, without touching the input.
const reply = { name: "n", extra: "x", inner: { kept: 1, added: 2 }, items: [{ id: "a", tag: "t" }, { id: "b" }] };
const before = JSON.stringify(reply);
assert.deepEqual(applyOutputDelta(reply, delta), { name: "n", inner: { kept: 1 }, items: [{ id: "a" }, { id: "b" }] });
assert.equal(JSON.stringify(reply), before, "the served reply is not mutated");
assert.ok(compileContract({ root: EARLIER }).validate(applyOutputDelta(reply, delta)), "what remains validates against the earlier schema");
const proto = applyOutputDelta(JSON.parse('{"__proto__":{"polluted":true},"extra":1,"name":"n"}'), delta) as Record<string, unknown>;
assert.ok(Object.hasOwn(proto, "__proto__") && !Object.hasOwn(proto, "extra") && ({} as Record<string, unknown>).polluted === undefined, "__proto__ stays data");
const opaque = { type: "object", additionalProperties: false, properties: { fact: { type: "object" }, constructor: { type: "string" }, extra: { type: "string" } } };
const opaqueDelta = earlierOutputDelta(opaque, { ...opaque, properties: { fact: { type: "object" }, constructor: { type: "string" } } }, "fixture");
const fact = { goalId: "g", data: { extra: 1, nested: { extra: 2 } } };
const kept = Object.fromEntries(Object.entries(applyOutputDelta({ fact, constructor: "c", toString: "t", extra: "x" }, opaqueDelta) as object)) as Record<string, unknown>;
assert.equal(JSON.stringify(kept.fact), JSON.stringify(fact), "an open object, such as a digested fact, is byte-identical");
assert.ok(kept["constructor"] === "c" && kept["toString"] === "t" && !Object.hasOwn(kept, "extra"), "constructor and toString stay data, declared or not");
const addsConstructor = earlierOutputDelta(closed({ a: { type: "string" }, constructor: { type: "string" } }), closed({ a: { type: "string" } }), "fixture");
const withoutConstructor = applyOutputDelta(JSON.parse('{"a":"x","constructor":"c"}'), addsConstructor) as object;
assert.ok(!Object.hasOwn(withoutConstructor, "constructor") && Object.keys(withoutConstructor).join() === "a", "an added property named constructor is dropped");
assert.equal(applyOutputDelta("text", delta), "text");
assert.equal(applyOutputDelta(null, delta), null);

// The pin predicate every serving seam shares.
const D_IN = digestOf(VOID_SCHEMA), D_OUT = digestOf(SERVED), D_EARLIER = digestOf(EARLIER), D_OTHER = digestOf({ type: "string" });
const decl = { inputDigest: D_IN, outputDigest: D_OUT, toleratedOutputDigests: [D_EARLIER] };
assert.equal(pinsServedContract(decl, { inputDigest: D_IN, outputDigest: D_OUT }), true);
assert.equal(pinsServedContract(decl, { inputDigest: D_IN, outputDigest: D_EARLIER }), true);
assert.equal(pinsServedContract(decl, { inputDigest: D_IN, outputDigest: D_OTHER }), false);
assert.equal(pinsServedContract(decl, { inputDigest: D_OTHER, outputDigest: D_EARLIER }), false, "the input stays exact");
assert.equal(pinsServedContract(decl, { inputDigest: D_EARLIER, outputDigest: D_OUT }), false);
assert.equal(pinsServedContract(decl, { inputDigest: D_IN }), false);
assert.equal(pinsServedContract({ inputDigest: D_IN, outputDigest: D_OUT }, { inputDigest: D_IN, outputDigest: D_EARLIER }), false);

// The responder's proof: it serves only what it lists and can prove.
const served = compileContract({ root: SERVED }), earlier = compileContract({ root: EARLIER });
const proven = earlierOutputContracts("read", served, [earlier], [D_EARLIER]);
assert.deepEqual([...proven.keys()], [D_EARLIER]);
assert.deepEqual([...(proven.get(D_EARLIER)?.delta.drop ?? [])], ["extra"]);
assert.equal(earlierOutputContracts("read", served, undefined, undefined).size, 0);
assert.throws(() => earlierOutputContracts("read", served, [], [D_EARLIER]), /supplies no compiled contract/);
assert.throws(() => earlierOutputContracts("read", served, [earlier], []), /does not list/);
assert.throws(() => earlierOutputContracts("read", served, [earlier, earlier], [D_EARLIER]), /twice/);
const unrelated = compileContract({ root: closed({ other: { type: "string" } }) });
assert.throws(() => earlierOutputContracts("read", served, [unrelated], [unrelated.closureDigest]), /not an earlier output/);
// A multi-member output is served exactly as before; only a tolerance list asks for the one-document proof.
const member = { type: "string", minLength: 1 }, memberDigest = contractDigest(member);
const multi = compileContract({ root: closed({ name: { $ref: `cotal:${memberDigest}` } }), members: { [memberDigest]: member } });
assert.equal(earlierOutputContracts("multi", multi, undefined, undefined).size, 0, "an exact-only multi-member output needs no proof");
assert.throws(() => earlierOutputContracts("multi", multi, [earlier], [D_EARLIER]), /single-document closure/);
// A validator whose writable schema copy was altered is not trusted as the served root.
const forged = compileContract({ root: SERVED });
(forged.validate.schema as { properties: Record<string, unknown> }).properties.forged = { type: "string" };
assert.throws(() => earlierOutputContracts("read", forged, [earlier], [D_EARLIER]), /single-document closure/);

// Cluster documents: the builder proves what it writes, the parser checks the grammar.
const doc = buildClusterDocument("ai.example.tolerant", 2, [
  { name: "read", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs: [EARLIER] },
  { name: "plain", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: EARLIER },
]);
assert.deepEqual(doc.commands[0]!.toleratedOutputDigests, [D_EARLIER]);
assert.equal(Object.hasOwn(doc.commands[1]!, "toleratedOutputDigests"), false);
assert.deepEqual(parseClusterDocument(JSON.parse(JSON.stringify(doc))).commands[0]!.toleratedOutputDigests, [D_EARLIER]);
const build = (toleratedOutputs: unknown[]) => () => buildClusterDocument("ai.example.tolerant", 2,
  [{ name: "read", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs }]);
assert.throws(build([SERVED]), /identical/);
assert.throws(build([{ $ref: "https://example.com/schema" }]), "an earlier root the profile refuses is refused");
const second = closed({ name: { type: "string" }, inner: closed({ kept: { type: "integer" } }), extra: { type: "string" } }, { required: ["name"] });
const sortedDoc = buildClusterDocument("ai.example.tolerant", 2, [{ name: "read", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs: [EARLIER, second] }]);
assert.deepEqual(sortedDoc.commands[0]!.toleratedOutputDigests, [D_EARLIER, digestOf(second)].sort(), "the list is written sorted");
assert.throws(build([EARLIER, EARLIER]), /twice/);
assert.throws(build([closed({ other: { type: "string" } })]), /not an earlier output/);
const many = Array.from({ length: 17 }, (_, i) => closed({ name: { type: "string" }, [`p${i}`]: { type: "string" } }));
const wide = closed({ name: { type: "string" }, ...Object.fromEntries(many.map((_, i) => [`p${i}`, { type: "string" }])) });
assert.throws(() => buildClusterDocument("ai.example.tolerant", 2, [{ name: "read", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: wide, toleratedOutputs: many }]), /at most 16/);
const parseWith = (patch: Record<string, unknown>) => () => parseClusterDocument({ ...JSON.parse(JSON.stringify(doc)), commands: [{ ...JSON.parse(JSON.stringify(doc.commands[0])), ...patch }] });
assert.throws(parseWith({ class: "journal" }), /only an ephemeral reply/);
assert.throws(parseWith({ toleratedOutputDigests: [] }), /1 to 16/);
assert.throws(parseWith({ toleratedOutputDigests: Array.from({ length: 17 }, (_, i) => digestOf({ i })) }), /1 to 16/);
assert.throws(parseWith({ toleratedOutputDigests: "sha256:x" }), /1 to 16/);
assert.throws(parseWith({ toleratedOutputDigests: ["sha256:short"] }), /not a sha256 closure digest/);
assert.throws(parseWith({ toleratedOutputDigests: [D_OUT] }), /own outputDigest/);
assert.throws(parseWith({ toleratedOutputDigests: [D_EARLIER, D_EARLIER] }), /twice/);

// The service table compiles earlier outputs lazily and leaves the registration artifacts alone.
const table = serviceContractTable([{ name: "read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs: [EARLIER] }]);
const pair = table.contracts.read!;
assert.deepEqual(pair.toleratedOutputs?.map((c) => c.closureDigest), [D_EARLIER]);
assert.ok(Object.isFrozen(pair.toleratedOutputs));
assert.equal(table.artifactValues().some((v) => JSON.stringify(v) === JSON.stringify(EARLIER)), false, "an earlier root is not a registration artifact");
assert.throws(() => serviceContractTable([{ name: "read", input: VOID_SCHEMA, output: wide, toleratedOutputs: many }]), /at most 16/, "the table bounds the count before compiling");

// The browser generator proves a listed earlier output it holds, and skips one it does not.
const source = (roots: unknown[]) => ({ label: "fixture", clusterDigest: digestOf(doc), document: doc, roots });
assert.doesNotThrow(() => generateBrowserContracts([source([VOID_SCHEMA, SERVED, EARLIER])]));
const readOnly = buildClusterDocument("ai.example.tolerant", 2, [
  { name: "read", targeted: false, capability: "example.read", input: VOID_SCHEMA, output: SERVED, toleratedOutputs: [EARLIER] },
]);
assert.doesNotThrow(() => generateBrowserContracts([{ label: "fixture", clusterDigest: digestOf(readOnly), document: readOnly, roots: [VOID_SCHEMA, SERVED] }]),
  "an unheld earlier root is not this host's to read");
const lying = { ...doc, commands: [{ ...doc.commands[0]!, toleratedOutputDigests: [unrelated.closureDigest] }, doc.commands[1]!] };
const withList = (toleratedOutputDigests: unknown, cls = "ephemeral") => {
  const d = { ...readOnly, commands: [{ ...readOnly.commands[0]!, class: cls, toleratedOutputDigests: toleratedOutputDigests as string[] }] };
  return () => generateBrowserContracts([{ label: "authored", clusterDigest: digestOf(d), document: d, roots: [VOID_SCHEMA, SERVED] }]);
};
assert.doesNotThrow(withList([digestOf({ unheld: true })]), "a well-formed digest the generator does not hold is skipped");
assert.throws(withList([]), /1 to 16/);
assert.throws(withList(["sha256:short"]), /not a sha256 closure digest/, "a malformed digest is refused even unheld");
assert.throws(withList([digestOf({ unheld: true }), digestOf({ unheld: true })]), /twice/);
assert.throws(withList([D_OUT]), /own outputDigest/);
assert.throws(withList([digestOf({ unheld: true })], "journal"), /only an ephemeral reply/);
const lyingSource = { label: "lying", clusterDigest: digestOf(lying), document: lying, roots: [VOID_SCHEMA, SERVED, EARLIER] };
const otherDoc = { urn: "ai.example.other", revision: 9, commands: [{ name: "x", class: "ephemeral", targeted: false, capability: "example.read", inputDigest: D_IN, outputDigest: unrelated.closureDigest }] };
const otherSource = { label: "other", clusterDigest: digestOf(otherDoc), document: otherDoc, roots: [VOID_SCHEMA, closed({ other: { type: "string" } })] };
assert.throws(() => generateBrowserContracts([lyingSource, otherSource]), /not an earlier output/, "the failing root comes from a later source");
assert.throws(() => generateBrowserContracts([otherSource, lyingSource]), /not an earlier output/, "the failing root comes from an earlier source");

// A describe answer validates with and without urn and revision, and refuses malformed ones.
const describeOutput = describeContracts().output.validate;
const answerWith = (cluster: Record<string, unknown>) => ({ public: true, descriptor: { endpoint: "orders", owner: "local", protocol: { v: 1 },
  clusters: [{ digest: D_OUT, commands: ["read"], ...cluster }] } });
assert.equal(describeOutput(answerWith({})), true, "an answer from a responder that predates urn and revision");
assert.equal(describeOutput(answerWith({ urn: "ai.example.tolerant", revision: 2 })), true);
for (const bad of [{ urn: "" }, { urn: 7 }, { revision: -1 }, { revision: 1.5 }, { revision: "2" }])
  assert.equal(describeOutput(answerWith(bad)), false, `a malformed ${Object.keys(bad)[0]} is refused`);

// A browser host's fallback to the highest earlier held revision of the described URN (rule 4).
const URN = "ai.example.tolerant";
const rev = (revision: number, commands: Array<{ name: string; out: unknown }>) => ({
  urn: URN, revision, commands: commands.map(({ name, out }) => ({ name, class: "ephemeral", targeted: false, capability: "example.read", inputDigest: D_IN, outputDigest: digestOf(out) })),
});
const rev1 = rev(1, [{ name: "read", out: EARLIER }]), rev3 = rev(3, [{ name: "read", out: EARLIER }, { name: "plain", out: EARLIER }]);
const setOf = (...docs: ReturnType<typeof rev>[]): BrowserContractSet => ({
  validators: Object.fromEntries([VOID_SCHEMA, EARLIER].map((root) => [digestOf(root), prepareContractValidator({ root })])),
  clusters: Object.fromEntries(docs.map((d) => [digestOf(d), d])),
});
const described = (over: Record<string, unknown> = {}) => ({
  protocol: { v: 1 } as { v?: unknown }, clusters: [{ digest: digestOf({ served: 4 }), urn: URN, revision: 4, commands: ["read", "plain", "absent"], ...over }],
});
const refused = (fn: () => unknown, why?: RegExp) => assert.throws(fn, (e: unknown) =>
  e instanceof EpEnvelopeError && e.code === "unsupported-version" && e.outcome === "not-executed" && (!why || why.test(e.message)));

const exact = browserServiceSurface({ protocol: { v: 1 }, clusters: [{ digest: digestOf(rev1), urn: URN, revision: 1, commands: ["read"] }] }, setOf(rev1));
assert.equal(exact.get("read")?.fallback, undefined, "a held digest is exact, not a fallback");
const fallback = browserServiceSurface(described(), setOf(rev1, rev3));
assert.deepEqual([...fallback.keys()].sort(), ["plain", "read"], "the highest lower revision, without a command it lacks");
assert.ok([...fallback.values()].every((c) => c.fallback === true));
assert.equal(fallback.get("read")?.contract.output.closureDigest, D_EARLIER, "the caller pins its held output");
assert.deepEqual([...browserServiceSurface(described(), setOf(rev1)).keys()], ["read"]);
refused(() => browserServiceSurface(described(), setOf(rev(5, [{ name: "read", out: EARLIER }]))), /nor an earlier revision/);
refused(() => browserServiceSurface(described(), setOf(rev(4, [{ name: "read", out: EARLIER }]), rev1)), /revision number was reused/);
const twin = { ...rev3, commands: [...rev3.commands].reverse() };
refused(() => browserServiceSurface(described(), setOf(rev3, twin)), /2 documents/);
const rev1b = { ...rev1, commands: [...rev1.commands, { ...rev1.commands[0]!, name: "plain" }] };
assert.deepEqual([...browserServiceSurface(described(), setOf(rev1, rev1b, rev3)).keys()].sort(), ["plain", "read"],
  "two held documents at a revision below the chosen one do not refuse");
for (const protocol of [undefined, {}, { v: 2 }, { v: "1" }])
  refused(() => browserServiceSurface({ ...described(), protocol: protocol as { v?: unknown } }, setOf(rev1)));
for (const over of [{ urn: undefined }, { urn: 7 }, { revision: undefined }, { revision: 1.5 }, { revision: -1 }, { revision: "4" },
  { revision: 2 ** 53 }, { digest: "sha256:short" }, { digest: 42 }, { commands: "read" }, { commands: [1] }, { commands: undefined }])
  refused(() => browserServiceSurface(described(over), setOf(rev1)));

console.log(`contract tolerance: ${counted.cells()} cells passed`);
emitSentinel({ passed: counted.cells(), failed: 0 });
