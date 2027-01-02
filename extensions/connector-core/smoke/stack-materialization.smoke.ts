import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { linkSkills, readSkillLinks, replacesSkillLinks } from "../src/skill-links.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-stack-links-"));
const store = join(root, "store");
const name = "fix-a-bug";
const source = join(store, "coding-skills", "1.0.0", "skills", name);
const home = join(root, "home", "skills");
const view = { store, skills: [{ name, path: source }] };
const link = join(home, name);

try {
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "fixture\n");
  check("materialization links a chosen skill", linkSkills("test", home, view) === home && readlinkSync(link) === source);

  const newer = join(store, "coding-skills", "2.0.0", "skills", name);
  mkdirSync(newer, { recursive: true });
  const next = { store, skills: [{ name, path: newer }] };
  check("a new version counts as a replacement", replacesSkillLinks(home, next) && !replacesSkillLinks(home, view));
  linkSkills("test", home, next);
  check("a new version moves the link", readlinkSync(link) === newer);
  linkSkills("test", home, view);

  const older = join(root, "older", "stacks", "coding", "skills", name);
  mkdirSync(older, { recursive: true });
  rmSync(link);
  symlinkSync(older, link, "dir");
  linkSkills("test", home, view);
  check("a relaunch re-points an older link", readlinkSync(link) === source);

  const own = join(root, "own");
  mkdirSync(own);
  rmSync(link);
  symlinkSync(own, link, "dir");
  check("a foreign entry refuses and remains in place", (() => {
    try { linkSkills("test", home, view); return false; }
    catch (error) { return /did not put it there/.test((error as Error).message); }
  })() && readlinkSync(link) === own);

  // A launch that names no stack: the link this code made goes, anything else stays, and a home
  // that never held a stack gets no folder.
  rmSync(link);
  linkSkills("test", home, view);
  symlinkSync(own, join(home, "mine"), "dir");
  const snapshot = readSkillLinks(home, store);
  const empty = { store, skills: [] };
  linkSkills("test", home, empty);
  check("an empty choice removes the managed link and leaves a person's link", !readdirSync(home).includes(name) && readlinkSync(join(home, "mine")) === own);
  linkSkills("test", home, snapshot);
  check("the snapshot restores only the managed link", snapshot.skills.length === 1 && readlinkSync(link) === source);
  const linked = join(root, "linked");
  symlinkSync(home, linked, "dir");
  check("a skill folder that is itself a link is refused", (() => {
    try { linkSkills("test", linked, view); return false; }
    catch (error) { return /is a symbolic link/.test((error as Error).message); }
  })());
  const never = join(root, "never", "skills");
  check("an empty choice makes no folder in a home that never held one", linkSkills("test", never, empty) === never && !existsSync(never));
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
