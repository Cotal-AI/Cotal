import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { materializeStackSkills } from "../src/stacks.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-stack-links-"));
const bundle = join(root, "bundle", "stacks", "coding");
const source = join(bundle, "skills", "cstack-fix-bug");
const home = join(root, "home", "skills");
const stack = { name: "coding", root: bundle };

try {
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "fixture\n");
  check("materialization links a resolved stack skill", materializeStackSkills("jcode", home, [stack]).length === 1 &&
    readlinkSync(join(home, "cstack-fix-bug")) === source);

  const older = join(root, "older", "stacks", "coding", "skills", "cstack-fix-bug");
  mkdirSync(older, { recursive: true });
  rmSync(join(home, "cstack-fix-bug"));
  symlinkSync(older, join(home, "cstack-fix-bug"), "dir");
  materializeStackSkills("jcode", home, [stack]);
  check("a relaunch re-points an older link", readlinkSync(join(home, "cstack-fix-bug")) === source);

  const own = join(root, "own");
  mkdirSync(own);
  rmSync(join(home, "cstack-fix-bug"));
  symlinkSync(own, join(home, "cstack-fix-bug"), "dir");
  check("a foreign entry refuses and remains in place", (() => {
    try { materializeStackSkills("jcode", home, [stack]); return false; }
    catch (error) { return /jcode connector cannot load the "coding" skill stack/.test((error as Error).message); }
  })() && readlinkSync(join(home, "cstack-fix-bug")) === own);
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
