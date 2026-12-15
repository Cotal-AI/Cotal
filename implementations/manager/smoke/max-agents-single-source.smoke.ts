import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { DEFAULT_MANAGER_MAX_AGENTS, MAX_MANAGER_MAX_AGENTS, validManagerMaxAgents } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { normalizeManagerMaxAgents } from "../src/manager-config.js";
import { NamesCapacity, type Occupancy } from "../src/names-capacity.js";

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
check("the Manager and flag share a bounded ceiling", normalizeManagerMaxAgents(MAX_MANAGER_MAX_AGENTS) === MAX_MANAGER_MAX_AGENTS
  && !validManagerMaxAgents(MAX_MANAGER_MAX_AGENTS + 1) && !validManagerMaxAgents("unlimited"));
const capacity = (used: number): Occupancy => ({ managed: used, reserved: 0, cooling: 0, launching: 0, used });
const configured = { config: { maxAgents: 51 } };
check("new-spawn admission reads the configured ceiling", !NamesCapacity.prototype.exceedsCapacity.call(configured, capacity(50))
  && NamesCapacity.prototype.exceedsCapacity.call(configured, capacity(51)));
console.log(`\nMAX-AGENTS SINGLE-SOURCE SMOKE ${failed() === 0 ? "OK" : "FAILED"} (${passed()} passed, ${failed()} failed)`);
finish();
