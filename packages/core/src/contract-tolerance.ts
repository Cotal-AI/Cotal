/**
 * Tolerated outputs (SPEC 13.7 "Tolerated output"). A command may keep answering callers that pinned
 * an earlier output schema when its served schema only adds optional properties at addition sites.
 * This module holds the comparison that decides it, the delta that comparison yields, and the removal
 * that answers a request pinned to the earlier schema in that schema's terms.
 *
 * The comparison runs where a responder can prove what it lists: when a cluster document is built,
 * when a host generates browser contracts, and when a serve table is constructed. It never runs per
 * request and never fetches an earlier schema. It is Node-only through `schema-profile`, so the browser
 * entry does not import it.
 */
import { canonicalJson, isContractDigest } from "./canonical-json.js";
import {
  assertCompiledContract, ContractInvalidError, MAX_TOLERATED_OUTPUTS, schemaHasReference, singleDocumentClosure,
  type CompiledContract, type ContractValidator,
} from "./schema-profile.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);

/** Keywords that assert over a whole value or choose among subschemas. A schema carrying one is
 *  compared whole and never descended into, so no addition can sit under it: removing a property
 *  below such a keyword could change its verdict. */
const WHOLE_VALUE = ["const", "enum", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "patternProperties", "propertyNames",
  "dependentSchemas", "dependencies", "unevaluatedProperties", "unevaluatedItems", "prefixItems", "additionalItems", "contains", "$ref", "$dynamicRef"];

/** The additions from an earlier output schema to the served one, and the path to each: `drop` names
 *  the properties the served schema adds at this node, `properties` and `items` lead to nodes below
 *  that hold more. */
export interface OutputDelta {
  readonly drop?: ReadonlySet<string>;
  readonly properties?: ReadonlyMap<string, OutputDelta>;
  readonly items?: OutputDelta;
}

/** An earlier output a served command still answers in: its compiled validator and the delta that
 *  turns a served reply into one of its shape. */
export interface EarlierOutput {
  readonly validate: ContractValidator;
  readonly delta: OutputDelta;
}

const plain = (s: unknown): s is Rec => isRec(s) && !WHOLE_VALUE.some((k) => Object.hasOwn(s, k)) && s.uniqueItems !== true;
const objectTyped = (t: unknown) => t === "object" || (Array.isArray(t) && t.includes("object"));
/** An addition site: a plain closed object schema where removing an optional property cannot change
 *  any assertion but `additionalProperties`, which the removal satisfies. */
const additionSite = (s: Rec) => objectTyped(s.type) && s.additionalProperties === false
  && !Object.hasOwn(s, "minProperties") && !Object.hasOwn(s, "dependentRequired");
const pointer = (at: string, key: string) => `${at}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;

function differ(label: string, why: string): never {
  throw new ContractInvalidError(`${label} is not an earlier output of the served schema: ${why} (SPEC 13.7 "Tolerated output")`);
}

/** Compare the served output schema with an earlier one and return the delta between them. Throws
 *  `ContractInvalidError` naming the first difference unless the earlier schema is an earlier output
 *  of the served one: both free of references, and the served one equal to it once some optional
 *  properties at addition sites are removed. Both roots must already have passed the profile, which
 *  bounds their size and depth. */
export function earlierOutputDelta(served: unknown, earlier: unknown, label: string): OutputDelta {
  if (schemaHasReference(served)) differ(label, "the served schema carries a reference, which could alias a changed node");
  if (schemaHasReference(earlier)) differ(label, "the earlier schema carries a reference, which could alias a changed node");
  const delta = compareNode(served, earlier, "", label);
  if (delta === undefined) differ(label, "the two schemas are identical, so its digest is the served one");
  return delta;
}

function compareNode(s: unknown, e: unknown, at: string, label: string): OutputDelta | undefined {
  if (!plain(s) || !plain(e)) {
    if (canonicalJson(s) !== canonicalJson(e)) differ(label, `${at || "/"} differs`);
    return undefined;
  }
  let properties: Map<string, OutputDelta> | undefined;
  let drop: string[] | undefined;
  let items: OutputDelta | undefined;
  for (const k of new Set([...Object.keys(s), ...Object.keys(e)])) {
    if (!Object.hasOwn(s, k) || !Object.hasOwn(e, k)) differ(label, `${pointer(at, k)} is in one schema only`);
    if (k === "properties" && isRec(s[k]) && isRec(e[k])) ({ drop, properties } = compareProperties(s, e, at, label));
    else if (k === "items" && isRec(s[k]) && isRec(e[k])) items = compareNode(s[k], e[k], pointer(at, k), label);
    else if (canonicalJson(s[k]) !== canonicalJson(e[k])) differ(label, `${pointer(at, k)} differs`);
  }
  if (!drop && !properties && !items) return undefined;
  return Object.freeze({ ...(drop ? { drop: new Set(drop) } : {}), ...(properties ? { properties } : {}), ...(items ? { items } : {}) });
}

function compareProperties(s: Rec, e: Rec, at: string, label: string): { drop?: string[]; properties?: Map<string, OutputDelta> } {
  const sp = s.properties as Rec, ep = e.properties as Rec, here = pointer(at, "properties");
  for (const name of Object.keys(ep))
    if (!Object.hasOwn(sp, name)) differ(label, `${pointer(here, name)} is removed`);
  const drop: string[] = [];
  const below = new Map<string, OutputDelta>();
  for (const name of Object.keys(sp)) {
    if (Object.hasOwn(ep, name)) {
      const d = compareNode(sp[name], ep[name], pointer(here, name), label);
      if (d) below.set(name, d);
      continue;
    }
    if (!additionSite(s))
      differ(label, `${pointer(here, name)} is added where no property may be added: an addition site is an object schema with additionalProperties false and no minProperties or dependentRequired`);
    if (Array.isArray(s.required) && s.required.includes(name)) differ(label, `${pointer(here, name)} is added as required`);
    drop.push(name);
  }
  return { ...(drop.length ? { drop } : {}), ...(below.size ? { properties: below } : {}) };
}

const plainObject = (v: unknown): v is Rec => {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Remove exactly the additions a delta names from a served reply. Every other key is kept, and a
 *  value that is not a plain object or array is returned as it is. Keys are matched as own keys, and
 *  the result is built with `Object.fromEntries`, so a key such as `__proto__` stays data. */
export function applyOutputDelta(value: unknown, delta: OutputDelta): unknown {
  if (Array.isArray(value)) return delta.items ? value.map((v) => applyOutputDelta(v, delta.items!)) : value;
  if (!plainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([k, v]): [string, unknown][] => {
    if (delta.drop?.has(k)) return [];
    const below = delta.properties?.get(k);
    return [[k, below ? applyOutputDelta(v, below) : v]];
  }));
}

/** A command's `toleratedOutputDigests` grammar: on an ephemeral command only, 1 to
 *  {@link MAX_TOLERATED_OUTPUTS} distinct closure digests, none its own output digest. Whether a digest
 *  is an earlier output is proven only where its schema is held. Throws `ContractInvalidError`. */
export function toleratedOutputGrammar(name: string, cmd: Readonly<Record<string, unknown>>): string[] {
  const invalid = (why: string): never => { throw new ContractInvalidError(`command "${name}" ${why}`); };
  const list = cmd.toleratedOutputDigests;
  if (cmd.class !== "ephemeral")
    invalid(`is ${JSON.stringify(cmd.class)}-class and lists toleratedOutputDigests; only an ephemeral reply is answered in an earlier output, a journaled result is read as written (SPEC 13.7)`);
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TOLERATED_OUTPUTS)
    invalid(`toleratedOutputDigests must be an array of 1 to ${MAX_TOLERATED_OUTPUTS} closure digests`);
  const seen = new Set<string>();
  for (const d of list as unknown[]) {
    if (!isContractDigest(d)) invalid(`toleratedOutputDigests holds ${JSON.stringify(d)}, not a sha256 closure digest`);
    if (d === cmd.outputDigest) invalid("lists its own outputDigest as tolerated");
    if (seen.has(d as string)) invalid(`lists tolerated output ${d as string} twice`);
    seen.add(d as string);
  }
  return [...seen];
}

/** True iff a request's `op` pins a command's served contract: the input digest exactly, and the
 *  output digest either exactly or as one the command lists in `toleratedOutputDigests` (SPEC 13.7).
 *  Every seam that decides whether a responder would serve a request asks this one question. */
export function pinsServedContract(
  declaration: { readonly inputDigest: string; readonly outputDigest: string; readonly toleratedOutputDigests?: readonly string[] },
  op: { readonly inputDigest?: string; readonly outputDigest?: string },
): boolean {
  if (op.inputDigest !== declaration.inputDigest || op.outputDigest === undefined) return false;
  return op.outputDigest === declaration.outputDigest || (declaration.toleratedOutputDigests ?? []).includes(op.outputDigest);
}

/** A compiled single-document contract's root, snapshotted from its validator and proven against the
 *  branded closure digest: the validator's `schema` is a writable copy, so it is never trusted as is. */
function provenRoot(contract: CompiledContract, what: string): unknown {
  const root = structuredClone(contract.validate.schema);
  if (singleDocumentClosure(root).closureDigest !== contract.closureDigest)
    throw new ContractInvalidError(`${what} is not a single-document closure whose root is its validator's schema; a tolerated output is proven only over one document (SPEC 13.7)`);
  return root;
}

/** The earlier outputs a served command answers in, keyed by closure digest. The compiled contracts a
 *  def supplies must be exactly the digests its registered declaration lists, and each must be an
 *  earlier output of the served one, so a responder never serves a digest it cannot prove. */
export function earlierOutputContracts(
  command: string,
  served: CompiledContract,
  supplied: readonly CompiledContract[] | undefined,
  listed: readonly string[] | undefined,
): ReadonlyMap<string, EarlierOutput> {
  const out = new Map<string, EarlierOutput>();
  if (!supplied?.length && !listed?.length) return out;
  const servedRoot = provenRoot(served, `command "${command}" output contract`);
  for (const given of supplied ?? []) {
    const compiled = assertCompiledContract(given, `command "${command}" earlier output contract`);
    const digest = compiled.closureDigest;
    if (!(listed ?? []).includes(digest))
      throw new ContractInvalidError(`command "${command}" supplies earlier output ${digest}, which its registered declaration does not list (SPEC 13.7)`);
    if (out.has(digest)) throw new ContractInvalidError(`command "${command}" supplies earlier output ${digest} twice`);
    const root = provenRoot(compiled, `command "${command}" earlier output ${digest}`);
    out.set(digest, Object.freeze({ validate: compiled.validate, delta: earlierOutputDelta(servedRoot, root, `command "${command}" earlier output ${digest}`) }));
  }
  for (const digest of listed ?? [])
    if (!out.has(digest))
      throw new ContractInvalidError(`command "${command}" lists earlier output ${digest} but supplies no compiled contract for it; a responder serves only what it can prove (SPEC 13.7)`);
  return out;
}
