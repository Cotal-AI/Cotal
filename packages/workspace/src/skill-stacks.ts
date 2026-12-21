import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaunchSkillStack } from "@cotal-ai/core";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Bundled skill stacks, keyed by the name a persona writes. */
const STACK_BUNDLES: Readonly<Record<string, string | undefined>> = { coding: "coding" };

/** The stack names this build ships, in declaration order. */
export const SKILL_STACK_NAMES: readonly string[] = Object.keys(STACK_BUNDLES);

/** The shared refusal for a stack name this composition root does not ship. */
export function unknownSkillStackRefusal(harness: string, stack: string): string {
  return `the ${harness} connector cannot load the ${JSON.stringify(stack)} skill stack for this launch: this build ships ${SKILL_STACK_NAMES.map((name) => JSON.stringify(name)).join(", ")}`;
}

/** Resolve persona stack names to the absolute bundle roots connectors receive. */
export function resolveSkillStacks(harness: string, names: readonly string[] | undefined): LaunchSkillStack[] | undefined {
  if (!names?.length) return undefined;
  const resolved: LaunchSkillStack[] = [];
  for (const name of names) {
    const dir = Object.hasOwn(STACK_BUNDLES, name) ? STACK_BUNDLES[name] : undefined;
    if (dir === undefined) throw new Error(unknownSkillStackRefusal(harness, name));
    const root = resolve(PACKAGE_ROOT, "stacks", dir);
    if (!existsSync(resolve(root, "skills")))
      throw new Error(`the ${harness} connector cannot load the ${JSON.stringify(name)} skill stack for this launch: ${root} carries no skills folder`);
    resolved.push({ name, root });
  }
  return resolved;
}
