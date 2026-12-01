import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { DEFAULT_MANAGER_MAX_AGENTS, legacyManagerResumeRefusal } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { normalizeManagerMaxAgents } from "../src/manager-config.js";

const { check, finish, passed, failed } = createSuite();
const src = join(import.meta.dirname, "../src");
const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
const fixed: string[] = [];
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(join(src, file), "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "MAX_AGENTS") fixed.push(file);
    ts.forEachChild(node, visit);
  };
  visit(source);
}
check("the Manager source census reached production files", files.length >= 20, files.length);
check("the Manager does not declare a fixed MAX_AGENTS ceiling", fixed.length === 0, fixed);
check("the Manager reads the shared default", DEFAULT_MANAGER_MAX_AGENTS === 50 && normalizeManagerMaxAgents() === DEFAULT_MANAGER_MAX_AGENTS);
check("the Manager accepts both an explicit ceiling and unlimited", normalizeManagerMaxAgents(80) === 80 && normalizeManagerMaxAgents("unlimited") === "unlimited");
check("legacy resume compatibility remains independent of the admission setting", legacyManagerResumeRefusal(50) === undefined && legacyManagerResumeRefusal(51) !== undefined);
console.log(`\nMAX-AGENTS SINGLE-SOURCE SMOKE ${failed() === 0 ? "OK" : "FAILED"} (${passed()} passed, ${failed()} failed)`);
finish();
