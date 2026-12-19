import nodeAssert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { mintLifecycleUid, presenceBucket, subjectsOverlap } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import ts from "typescript";
import { authAdminListenerGrants } from "../src/auth-admin.js";
import { shippedSources } from "./prototypes/issued-profile-census.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const root = fileURLToPath(new URL("../../../", import.meta.url));

// Review new serving paths here even when they use raw NATS instead of CotalEndpoint.
const serving: Record<string, number> = {
  "bin/daemon/service.ts": 1,
  "implementations/auth/src/auth-admin.ts": 1,
  "implementations/cli/src/exec-endpoint/serve.ts": 1,
  "implementations/delivery/src/endpoint-bind.ts": 1,
  "implementations/linear/src/serve.ts": 1,
  "implementations/linear/src/user-auth-serve.ts": 1,
  "implementations/manager/src/serve-plane.ts": 1,
  "implementations/registry/src/host.ts": 1,
  "implementations/registry/src/serve.ts": 1,
};

// Static and public-JWT sites (initial mint and renewal), plus the native callout signer.
const mints: Record<string, number> = {
  "implementations/auth/src/native-service-callout.ts": 1,
  "implementations/auth/src/registry-host.ts": 1,
  "implementations/auth/src/service-manager-issuance.ts": 2,
  "implementations/cli/src/exec-endpoint/registration.ts": 2,
  "implementations/linear/src/serve.ts": 2,
  "implementations/manager/src/credential-renewal.ts": 1,
  "implementations/manager/src/serve-plane.ts": 2,
  "packages/workspace/src/daemon-endpoint-registration.ts": 1,
};

// These hosts use CotalEndpoint on the serving or backing connection. The manager's reserved
// service instead uses a separate connection from its supervisor card (manager/src/boot.ts).
const withoutPresence: Record<string, number> = {
  "bin/daemon/service.ts": 1,
  "implementations/auth/src/registry-host.ts": 2, // Includes its separate registry reader.
  "implementations/delivery/src/delivery.ts": 1,
  "implementations/linear/src/serve.ts": 1, // The caller provisioner, separate from the raw serving connection.
  "implementations/linear/src/user-auth-serve.ts": 1,
};

function nameOf(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

function disablesPresence(node: ts.NewExpression): boolean {
  const options = node.arguments?.[0];
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  // A later spread or computed property may override an earlier false.
  for (const prop of [...options.properties].reverse()) {
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) return false;
    if ((ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === "registerPresence")
      return ts.isPropertyAssignment(prop) && prop.initializer.kind === ts.SyntaxKind.FalseKeyword;
  }
  return false;
}

const observedServing: Record<string, number> = {}, observedMints: Record<string, number> = {};
const checked: Record<string, number> = {};
for (const path of shippedSources(root).sort()) {
  const file = relative(root, path).replaceAll("\\", "/");
  const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const constructors: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName &&
        ["CotalEndpoint", "serveEndpoint", "mintCreds", "mintPublicUserJwt", "mintServiceCalloutJwt"].includes(node.propertyName.text))
      assert.fail(`${file}: classify the renamed presence-census entry point ${node.propertyName.text}`);
    if (ts.isNewExpression(node) && nameOf(node.expression) === "CotalEndpoint") constructors.push(node);
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression), profile = node.arguments[2];
      if (name === "serveEndpoint") observedServing[file] = (observedServing[file] ?? 0) + 1;
      if (name === "mintServiceCalloutJwt" || ((name === "mintCreds" || name === "mintPublicUserJwt") &&
          profile && ts.isStringLiteralLike(profile) && profile.text === "endpoint-serve"))
        observedMints[file] = (observedMints[file] ?? 0) + 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (Object.hasOwn(serving, file) || Object.hasOwn(withoutPresence, file)) {
    assert.equal(constructors.length, withoutPresence[file] ?? 0, `review the CotalEndpoint connections in ${file}`);
  }
  if (Object.hasOwn(withoutPresence, file)) {
    checked[file] = constructors.length;
    for (const node of constructors) assert.ok(disablesPresence(node), `RB23: ${file} explicitly disables presence`);
  }
}
assert.deepEqual(observedServing, serving, "review every registered serving site for its connection and constructor");
assert.deepEqual(observedMints, mints, "review every serving mint against the signed-grant census");
assert.deepEqual(checked, withoutPresence, "review every CotalEndpoint constructor in the serving hosts");

const space = "presence-census";
const listener = authAdminListenerGrants(space, "listener", { instanceId: mintLifecycleUid(), epoch: 1 });
assert.ok(listener.publish.length > 0);
assert.ok(listener.publish.every((row) => !subjectsOverlap(row, `$KV.${presenceBucket(space)}.>`)),
  "RB23: the separate auth listener's publish rows do not reach the presence bucket");
emitSentinel({ passed: counted.cells(), failed: 0 });
