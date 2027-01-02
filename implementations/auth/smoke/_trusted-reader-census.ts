import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";

const names = ["readAcl", "readAclForAlias", "aclForOwner", "aclForAlias", "withoutRules", "exactReadAcl"];
const expected: Record<string, number[]> = {
  "core/acls.ts": [2, 1, 0, 0, 0, 0],
  "core/endpoint-delivery-plane.ts": [0, 0, 1, 8, 3, 1],
  "core/endpoint-durable-backstop.ts": [3, 2, 1, 1, 2, 1],
  "core/endpoint-durable.ts": [0, 0, 0, 0, 0, 1],
  "core/endpoint.ts": [0, 0, 2, 2, 0, 0],
  "core/read-rules.ts": [0, 0, 0, 0, 1, 0],
  "delivery/artifact-grant.ts": [0, 0, 0, 1, 0, 0],
  "delivery/artifact-verbs.ts": [0, 0, 0, 4, 0, 0],
  "delivery/artifacts-endpoint.ts": [0, 0, 0, 4, 1, 0],
  "delivery/delivery.ts": [0, 0, 1, 0, 0, 0],
  "delivery/served-endpoints.ts": [0, 0, 0, 1, 0, 0],
};

export function readerCensus() {
  const found: typeof expected = {};
  const walk = (dir: URL, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir), path);
      else if (entry.name.endsWith(".ts")) {
        const source = ts.createSourceFile(path, readFileSync(new URL(entry.name, dir), "utf8"), ts.ScriptTarget.Latest, true);
        const counts = names.map(() => 0);
        const visit = (node: ts.Node) => {
          if (ts.isIdentifier(node) || ts.isStringLiteral(node)) {
            const index = names.indexOf(node.text);
            if (index >= 0) counts[index] = (counts[index] ?? 0) + 1;
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
        if (counts.some(Boolean)) found[path] = counts;
      }
    }
  };
  walk(new URL("../../../packages/core/src/", import.meta.url), "core");
  walk(new URL("../../delivery/src/", import.meta.url), "delivery");
  assert.deepEqual(found, expected);
}
