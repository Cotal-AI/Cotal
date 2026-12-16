/**
 * Where a run admission and its provenance are written. The take-back rule asks a run's admission whether an operator wrote it
 * (a run started with --local), so the rule holds only while no shipped site other than that start writes an operator provenance.
 * These cells read the shipped source with the TypeScript parser, as the mint census does, and pin the sites they find. A site that
 * is added or removed fails a cell and prints its file, so the person making the change has to look at this rule.
 * The rule skips only an operator provenance, and a provenance of any other kind cannot appear unnoticed, because G2 pins every
 * provenance property by its kind, so whoever adds a kind must decide in the same change whether a boot take-back takes its runs.
 *
 *  - G1 the object literals that carry kind "operator" with a by and a reason, or a kind that is not a literal with both.
 *  - G2 every property named provenance in an object literal, by the kind it carries.
 *  - G3 every call of createRunAdmission, by the admission it passes.
 *  - G4 every create, put or update of a key built by admissionKey.
 *
 * What a scan cannot see: a provenance assembled by a computed property name, by a spread, or by hand as JSON text, and a write
 * to the admission bucket through a path that never names admissionKey. G4 narrows the last of these and none of the others is
 * closed here. All four cells are expected to pass today: they are guards on the rule and not red cells.
 *
 * No broker and no build. Run: tsx bin/smoke/run-admission-writers.smoke.ts
 */
import { join } from "node:path";
import ts from "typescript";
import { argumentsAt, binSources, listDiff, shippedSources, squash, type Parsed } from "./_mint-source-census.js";

const REPO = join(import.meta.dirname, "..", "..");
let passed = 0, failed = 0;
const check = (label: string, found: readonly string[], pinned: readonly string[]): void => {
  const { added, removed } = listDiff(found, pinned);
  if (added.length === 0 && removed.length === 0) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++;
  console.log(`  ✗ FAIL: ${label} [added ${added.length}, removed ${removed.length}]`);
  for (const a of added) console.log(`      added: ${a}`);
  for (const r of removed) console.log(`      removed: ${r}`);
};

const sources: Parsed[] = [...shippedSources(REPO), ...binSources(REPO)];

function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}
const keyOf = (name: ts.PropertyName): string | undefined => ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
const literal = (e: ts.Expression | undefined): string | undefined => e !== undefined && ts.isStringLiteralLike(e) ? e.text : undefined;

/** The property of an object literal by name: its initializer, or the identifier of a shorthand. */
function property(o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && keyOf(p.name) === name) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name;
  }
  return undefined;
}
const hasKey = (o: ts.ObjectLiteralExpression, name: string): boolean => property(o, name) !== undefined;

const operatorLiterals: string[] = [];
const provenanceProperties: string[] = [];
const admissionKeyWrites: string[] = [];
for (const p of sources)
  each(p.sf, (n) => {
    if (ts.isObjectLiteralExpression(n)) {
      const kind = property(n, "kind");
      if (kind !== undefined && hasKey(n, "by") && hasKey(n, "reason")) {
        const text = literal(kind);
        if (text === "operator" || text === undefined) operatorLiterals.push(`${p.file} :: kind ${text ?? "not a literal"}`);
      }
      for (const prop of n.properties) {
        if (ts.isPropertyAssignment(prop) && keyOf(prop.name) === "provenance") {
          const init = prop.initializer;
          const inner = ts.isObjectLiteralExpression(init) ? literal(property(init, "kind")) : undefined;
          provenanceProperties.push(`${p.file} :: ${ts.isObjectLiteralExpression(init) ? `kind ${inner ?? "not a literal"}` : `value ${squash(init, p.sf).slice(0, 60)}`}`);
        } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "provenance") {
          provenanceProperties.push(`${p.file} :: shorthand`);
        } else if (prop.name !== undefined && !ts.isShorthandPropertyAssignment(prop) && ts.isComputedPropertyName(prop.name)) {
          const key = squash(prop.name, p.sf);
          if (/provenance/.test(key)) provenanceProperties.push(`${p.file} :: computed ${key.slice(0, 40)}`);
        }
      }
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ["create", "put", "update"].includes(n.expression.name.text)) {
      const first = n.arguments[0];
      if (first !== undefined && /^admissionKey\(/.test(squash(first, p.sf))) admissionKeyWrites.push(`${p.file} :: ${n.expression.name.text}`);
    }
  });

console.log("G1. the sites that build an operator provenance");
check("only the --local start builds one, and the admission reader copies one", operatorLiterals.sort(), [
  "implementations/runtime/src/run-command.ts :: kind operator",
  "packages/core/src/run-admission.ts :: kind operator",
]);

console.log("G2. every provenance property of an object literal");
check("the hosted writers carry kind issued, the --local start kind operator, the reader passes its own through", provenanceProperties.sort(), [
  "implementations/auth/src/manager-authority.ts :: kind issued",
  "implementations/auth/src/manager-authority.ts :: kind issued",
  "implementations/manager/src/run-hosting.ts :: kind issued",
  "implementations/manager/src/run-hosting.ts :: kind issued",
  "implementations/runtime/src/run-command.ts :: kind operator",
  "packages/core/src/run-admission.ts :: shorthand",
]);

console.log("G3. every call of createRunAdmission");
check("three shipped callers pass an admission they built", argumentsAt(sources, "createRunAdmission", 1).sort(), [
  "implementations/auth/src/manager-authority.ts :: admission",
  "implementations/manager/src/run-hosting.ts :: admission",
  "implementations/runtime/src/run-command.ts :: admission",
]);

console.log("G4. every write of a key built by admissionKey");
check("the create-only writer and the keyed submission's put are the only writes", admissionKeyWrites.sort(), [
  "packages/core/src/run-admission.ts :: create",
  "packages/core/src/run-submission.ts :: put",
]);

console.log(`run-admission-writers: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
