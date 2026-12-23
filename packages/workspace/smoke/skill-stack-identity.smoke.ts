import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { verifySkillStackBundle } from "../src/skill-stack-bundle.js";
import { resolveSkillStacks } from "../src/skill-stacks.js";

const EXPECTED_CHECKS = 9;
const { check, finish, passed, failed } = createSuite();
const source = join(import.meta.dirname, "..", "stacks", "coding");
const root = mkdtempSync(join(tmpdir(), "cotal-stack-identity-"));

function fixture(name: string): string {
  const dir = join(root, name);
  cpSync(source, dir, { recursive: true });
  return dir;
}

function reason(dir: string): string {
  try { verifySkillStackBundle("fixture", "coding", dir); return "accepted"; }
  catch (error) { return (error as Error).message; }
}

const fixed = (text: string) => `the fixture connector cannot load the "coding" skill stack for this launch: ${text}`;

try {
  const first = resolveSkillStacks("fixture", ["coding"])![0]!;
  check("the stock coding bundle resolves its declared identity",
    first.version === "0.1.5" && /^sha256:[0-9a-f]{64}$/.test(first.digest), first);
  const plugin = JSON.parse(readFileSync(join(source, ".claude-plugin", "plugin.json"), "utf8")) as { version?: string };
  check("the stack version equals its Claude plugin version", first.version === plugin.version, { stack: first.version, plugin: plugin.version });
  const second = resolveSkillStacks("fixture", ["coding"])![0]!;
  check("the stock coding bundle resolves to the same identity twice",
    first.version === second.version && first.digest === second.digest, { first, second });

  const missing = fixture("missing-manifest");
  unlinkSync(join(missing, "stack.json"));
  check("a bundle without stack.json refuses as missing manifest", reason(missing) === fixed("bundle manifest is missing"), reason(missing));

  const malformed = fixture("malformed-version");
  const manifest = JSON.parse(readFileSync(join(malformed, "stack.json"), "utf8")) as Record<string, unknown>;
  manifest.version = "v1";
  writeFileSync(join(malformed, "stack.json"), `${JSON.stringify(manifest)}\n`);
  check("a malformed manifest version refuses", reason(malformed) === fixed("bundle manifest version is malformed"), reason(malformed));

  const duplicate = fixture("duplicate-skill");
  const names = readdirSync(join(duplicate, "skills")).sort();
  const firstBody = readFileSync(join(duplicate, "skills", names[0]!, "SKILL.md"), "utf8");
  const secondBody = join(duplicate, "skills", names[1]!, "SKILL.md");
  writeFileSync(secondBody, readFileSync(secondBody, "utf8").replace(/^name:[ \t]*.+$/m, /^name:[ \t]*(.+)$/m.exec(firstBody)![0]!));
  check("two skill folders declaring one name refuse as a duplicate skill", reason(duplicate) === fixed("bundle contains a duplicate skill"), reason(duplicate));

  const noBody = fixture("missing-body");
  unlinkSync(join(noBody, "skills", readdirSync(join(noBody, "skills"))[0]!, "SKILL.md"));
  check("a skill folder without SKILL.md refuses as a missing skill body", reason(noBody) === fixed("bundle has a skill without SKILL.md"), reason(noBody));

  const linked = fixture("symbolic-link");
  symlinkSync("stack.json", join(linked, "linked-entry"));
  check("a symbolic link refuses as a non-regular bundle entry", reason(linked) === fixed("bundle contains a non-regular entry"), reason(linked));

  const altered = fixture("altered-byte");
  const alteredBody = join(altered, "skills", readdirSync(join(altered, "skills"))[0]!, "SKILL.md");
  writeFileSync(alteredBody, Buffer.concat([readFileSync(alteredBody), Buffer.from("\n")]));
  check("one changed skill byte refuses as a digest mismatch", reason(altered) === fixed("bundle digest does not match its manifest"), reason(altered));

  if (passed() + failed() !== EXPECTED_CHECKS) throw new Error(`skill-stack-identity expected ${EXPECTED_CHECKS} checks, got ${passed() + failed()}`);
  finish();
} finally {
  rmSync(root, { recursive: true, force: true });
}
