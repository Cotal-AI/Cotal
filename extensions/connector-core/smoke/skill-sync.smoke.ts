import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_VIEW_FORMAT, type SkillReport, type SkillView } from "@cotal-ai/core/agent-selection";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { launchSkillLinks, linkSkills, readSkillLinks, seatSkillLinks } from "../src/skill-links.js";
import { managedSkillPath, SkillSync, SkillsNeedRestart } from "../src/skill-sync.js";

const root = mkdtempSync(join(tmpdir(), "cotal-skill-sync-"));
const dir = join(root, "agent");
const store = join(root, "store");
const links = seatSkillLinks(dir);
const personal = join(root, "personal");
const skill = (name: string, version: string) => {
  const path = join(store, version, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), version);
  return { name, version, path, package: "example", checksum: version, description: `Help with ${name}` };
};
const view = (revision: number, skills: SkillView["skills"] = []): SkillView => ({ format: SKILL_VIEW_FORMAT, revision, store, skills });
const request = (wanted: SkillView) => writeFileSync(join(dir, "view.json"), JSON.stringify(wanted));
const report = (): SkillReport => JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
const one = skill("chosen", "1.0.0"), two = skill("chosen", "2.0.0"), other = skill("other", "1.0.0");
let idle = true, applies = 0;
let fail: Error | undefined;
let list: "links" | "old" | "unknown" | "absent" | "throws" = "links";
const sync = new SkillSync(dir, {
  harness: "Scripted application 1.0", idle: () => idle,
  async apply(wanted) { applies++; if (fail) throw fail; linkSkills("scripted", links, wanted); },
  async list() {
    if (list === "throws") throw new Error("list failed");
    if (list === "absent") return undefined;
    if (list === "unknown") return [{ name: "chosen" }];
    if (list === "old") return [{ name: "chosen", path: join(one.path, "SKILL.md") }];
    return [...readdirSync(links).map((name) => ({ name, path: join(links, name, "SKILL.md") })), { name: "chosen", path: personal }];
  },
}, 0, 60_000);

try {
  mkdirSync(personal);
  assert.equal(launchSkillLinks("scripted", { view: view(0) }), undefined);
  assert.equal(launchSkillLinks("scripted", { dir, view: view(0) }), links);
  assert.deepEqual(readdirSync(links), []);
  request(view(0));
  sync.start();
  await sync.settle();
  assert.equal(report().state, "listed");
  assert.equal(report().skills[0]?.from, "other");

  const restarted = new SkillSync(dir, { harness: "Scripted application 1.0", idle: () => false, async apply() {}, async list() { return []; } }, 0, 60_000);
  restarted.start();
  await restarted.settle();
  restarted.stop();
  assert(!existsSync(join(dir, "report.json")), "a new process keeps nothing an earlier one reported");

  // A process that settles before it starts keeps the answer it wrote.
  const early = new SkillSync(dir, { harness: "Scripted application 1.0", idle: () => true, async apply() { throw new SkillsNeedRestart("needs a restart"); }, async list() { return []; } }, 7, 60_000);
  await early.settle();
  early.start();
  await early.settle();
  early.stop();
  assert.equal(report().state, "needs-restart");

  // A skill the launch gave is known as ours, also when the list changed before the first look.
  const given = new SkillSync(dir, { harness: "Scripted application 1.0", idle: () => true, async apply() {}, async list() { return [{ name: "launched" }, { name: "built-in" }]; } }, 7, 60_000, ["launched"]);
  await given.settle();
  assert.equal(report().state, "unconfirmed");
  assert.equal(report().reason, "still listed: launched");

  // A skill that was taken off again before the harness could take it was never ours. One of that name is the harness's own.
  let free = false;
  const untaken = new SkillSync(dir, { harness: "Scripted application 1.0", idle: () => free, async apply() {}, async list() { return [{ name: "chosen" }]; } }, 0, 60_000);
  request(view(8, [one]));
  await untaken.settle();
  assert.equal(report().state, "waiting");
  free = true;
  request(view(9));
  await untaken.settle();
  assert.deepEqual([report().state, report().reason], ["listed", undefined]);
  request(view(0));

  // A link that is gone is still ours by its place, also below a folder that is reached through a link.
  const alias = join(root, "alias");
  symlinkSync(root, alias, "junction");
  const gone = (...at: string[]) => join(alias, ...at, "gone", "SKILL.md");
  assert(managedSkillPath(gone("agent", "links"), store, join(alias, "agent")));
  assert(managedSkillPath(gone("home", "skills"), store, dir, join(root, "home", "skills")));
  assert(!managedSkillPath(gone("home", "skills"), store, dir));
  mkdirSync(join(root, "home", "skills", "own"), { recursive: true });
  assert(!managedSkillPath(join(root, "home", "skills", "own"), store, dir, join(root, "home", "skills")));
  assert.deepEqual(readSkillLinks(join(root, "absent"), store).skills, []);

  idle = false;
  request(view(1, [one]));
  await sync.settle();
  assert.equal(report().state, "waiting");
  assert.equal(applies, 0);
  idle = true;
  await sync.settle();
  assert.equal(report().state, "listed");
  assert.equal(realpathSync(join(links, "chosen")), realpathSync(one.path));

  request(view(2, [two]));
  list = "old";
  await sync.settle();
  assert.equal(report().state, "unconfirmed");
  assert.match(report().reason!, /still listed: chosen/);
  list = "links";
  await sync.settle();
  assert.equal(report().state, "listed");
  assert.equal(realpathSync(join(links, "chosen")), realpathSync(two.path));

  const foreign = join(links, "other");
  symlinkSync(personal, foreign, "junction");
  assert.throws(() => linkSkills("scripted", links, view(3, [other])), /already there.*left alone/);
  assert.equal(realpathSync(join(links, "chosen")), realpathSync(two.path));
  rmSync(foreign);
  fail = new SkillsNeedRestart("The application needs a restart");
  request(view(3));
  await sync.settle();
  assert.equal(report().state, "needs-restart");
  assert.equal(report().applied, 2);
  assert(existsSync(join(links, "chosen")));
  await sync.settle();
  assert.equal(applies, 3);

  fail = new Error("refused by the application");
  list = "old";
  request(view(4));
  await sync.settle();
  assert.equal(report().state, "failed");
  // What was read after the failure stays the newest answer while the next change waits.
  const afterFailure = report().skills;
  assert.equal(afterFailure[0]?.path, join(one.path, "SKILL.md"));
  idle = false;
  request(view(5));
  await sync.settle();
  assert.equal(report().state, "waiting");
  assert.deepEqual(report().skills, afterFailure);
  idle = true;
  fail = undefined;
  request(view(5));
  list = "throws";
  await sync.settle();
  assert.match(report().reason!, /list failed/);
  list = "absent";
  await sync.settle();
  assert.equal(report().state, "unconfirmed");
  list = "unknown";
  await sync.settle();
  assert.equal(report().state, "unconfirmed");
  list = "links";
  await sync.settle();
  assert.equal(report().state, "listed");
  assert.deepEqual(report().skills, [{ name: "chosen", from: "other", path: realpathSync(personal) }]);
  assert.deepEqual(readdirSync(links), []);
  console.log("skill sync smoke: waits, verifies versions and removals, and preserves personal copies");
  emitSentinel({ passed: 10, failed: 0 });
} finally {
  sync.stop();
  rmSync(root, { force: true, recursive: true });
}
