import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { materializeStackSkills } from "../src/stacks.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-stack-links-"));
const bundle = join(root, "bundle", "stacks", "coding");
const source = join(bundle, "skills", "cstack-fix-bug");
const home = join(root, "home", "skills");
const stack = { name: "coding", version: "0.1.5", digest: `sha256:${"0".repeat(64)}`, root: bundle };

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

  // A launch that names no stack: the link this code made goes, anything else stays, and a home
  // that never held a stack gets no folder.
  rmSync(join(home, "cstack-fix-bug"));
  materializeStackSkills("jcode", home, [stack]);
  symlinkSync(own, join(home, "mine"), "dir");
  check("a launch with no stack removes the link an earlier launch made",
    materializeStackSkills("jcode", home, []).length === 0 && !readdirSync(home).includes("cstack-fix-bug"), readdirSync(home));
  check("and leaves an entry this code did not make", readlinkSync(join(home, "mine")) === own);
  const never = join(root, "never", "skills");
  check("a launch with no stack makes no folder in a home that never held one",
    materializeStackSkills("jcode", never, []).length === 0 && !existsSync(never));
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
