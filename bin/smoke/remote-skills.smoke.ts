import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EpEnvelopeError, invokeCommand, mintLifecycleUid } from "@cotal-ai/core";
import { packageChecksum } from "@cotal-ai/core/skill-package";
import { addPackage, agentLifecycleSecretFilePaths, libraryPackages, skillsConsentPath, storedPackageDir, userCotalDir } from "@cotal-ai/workspace";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { installFixtureSeat } from "./_fixture-seat.mjs";
import { until } from "../../extensions/connector-opencode/smoke/_skill-model.js";
import { privateSkillsHome, skillsFixture, successful, refused, readSelection, workerTarget, type SkillsView, type SkillTarget } from "./_remote-skills.js";

if (process.platform !== "linux") skipSuite("remote-skills: Linux fixture");

const home = privateSkillsHome();
const clockFile = join(home.root, "clock.mjs");
const clockSignal = join(home.root, "advance-uploads");
writeFileSync(clockFile, `import { watchFile, unwatchFile } from "node:fs";
import timers from "node:timers";
import { syncBuiltinESMExports } from "node:module";
const path = ${JSON.stringify(clockSignal)};
const set = timers.setTimeout;
const pending = new Map();
timers.setTimeout = (fn, ms, ...args) => {
  if (ms !== 600000 || !Error().stack?.includes('manager-skill-upload')) return set(fn, ms, ...args);
  const timer = set(() => { pending.delete(timer); fn(...args); }, ms).unref();
  pending.set(timer, () => fn(...args));
  return timer;
};
const clear = timers.clearTimeout;
timers.clearTimeout = (timer) => { pending.delete(timer); clear(timer); };
syncBuiltinESMExports();
watchFile(path, { interval: 20, persistent: false }, (now) => {
  if (!now.mtimeMs) return;
  unwatchFile(path);
  for (const [timer, task] of pending) { clear(timer); task(); }
  pending.clear();
  console.log("upload clock: ten minutes elapsed");
});
`);
const buildPackage = (name: string, marker = "first", extensions?: unknown) => {
  const version = "1.0.0";
  const files = new Map(Object.entries({
    "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name, version, description: marker, extensions }),
    [`skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: "An example skill."\n---\n\nWork through the example.\n`,
    [`skills/${name}/notes.txt`]: "A reference for the example.\n",
  }).map(([path, text]) => [path, Buffer.from(text)]));
  return {
    name, version, checksum: packageChecksum(files), total: files.size,
    files: [...files].map(([path, data]) => ({ path, data: data.toString("base64") })),
  };
};

async function uploadCases(id: string) {
  const { files, ...pkg } = buildPackage("wire-example");
  let view = await fixture.view("skills", id);
  const send = (part = files) => view.ask("add-skill-package", { ...pkg, files: part });
  assert.deepEqual(successful(await send([files[0]!])), { state: "partial", have: 1 });
  assert.deepEqual(successful(await send([files[0]!])), { state: "partial", have: 1 });
  refused(await send([{ ...files[0]!, data: "d3Jvbmc=" }]), "bad-request");
  refused(await send([{ path: "../private-file", data: "d3Jvbmc=" }]), "bad-request");
  const large = Buffer.alloc(100 * 1024, "x").toString("base64");
  refused(await send([{ path: "skills/wire-example/one.txt", data: large }, { path: "skills/wire-example/two.txt", data: large }]), "bad-request");
  assert.deepEqual(successful(await send([files[1]!])), { state: "partial", have: 2 });
  assert.deepEqual(successful(await send([files[2]!])), { state: "stored", have: 3 });
  assert.deepEqual(successful(await send([files[0]!])), { state: "stored", have: 3 });
  await view.nc.close();
  view = await fixture.view("skills", id);
  refused(await view.ask("add-skill-package", buildPackage("wire-example", "changed")), "already-exists");
  const invalid = buildPackage("invalid");
  invalid.files[1]!.data = Buffer.from(`---\nname: invalid\ndescription: demo\nallowed-tools: Bash\n---\n`).toString("base64");
  const rejection = refused(await view.ask("add-skill-package", invalid), "bad-request");
  assert.deepEqual(rejection.details, [{ kind: "ai.cotal.manager.skill-package-refused", problems: [
    { path: "skills/invalid/SKILL.md", problem: "This file does not meet the skill package format." },
  ] }]);
  assert.doesNotMatch(JSON.stringify(rejection), /allowed-tools|Bash/);
  for (const [i, extensions] of [[{}], "metadata", 1].entries()) {
    const invalidManifest = buildPackage(`invalid-manifest-${i}`, "Example", extensions);
    assert.deepEqual(refused(await view.ask("add-skill-package", invalidManifest), "bad-request").details, [
      { kind: "ai.cotal.manager.skill-package-refused", problems: [{ path: "plugin.json", problem: "This file does not meet the skill package format." }] },
    ]);
  }
  await view.nc.close();
  view = await fixture.view("skills", id);
  for (const [i, name] of ["unfinished-one", "unfinished-two", "unfinished-three"].entries()) {
    const pending = buildPackage(name);
    pending.files.splice(1);
    const reply = await view.ask("add-skill-package", pending);
    if (i < 2) assert.equal(successful(reply).state, "partial");
    else refused(reply, "resource-exhausted");
  }
  assert.equal(readFileSync(join(storedPackageDir({ package: pkg.name, version: pkg.version, checksum: pkg.checksum }), "plugin.json"), "utf8"), Buffer.from(files[0]!.data, "base64").toString());
  console.log("uploads: three parts, same and changed repeats, bad paths, unsafe fields, version conflict and unfinished limit");
}

async function releasedUploadSlot(id: string, outcome: "stored" | "already-exists") {
  const pkg = buildPackage(`finished-${outcome}`);
  let view = await fixture.view("skills", id);
  const send = (upload: ReturnType<typeof buildPackage>, files = upload.files.slice(0, 1)) =>
    view.ask("add-skill-package", { ...upload, files });
  assert.deepEqual(successful(await send(pkg)), { state: "partial", have: 1 });
  await view.nc.close();
  const stage = join(home.root, "import");
  const local = outcome === "stored" ? pkg : buildPackage(pkg.name, "different content");
  for (const { path, data } of local.files) {
    const file = join(stage, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(data, "base64"));
  }
  try { addPackage(stage); }
  finally { rmSync(stage, { recursive: true }); }
  view = await fixture.view("skills", id);
  const answer = await send(pkg, pkg.files.slice(1));
  if (outcome === "stored") assert.deepEqual(successful(answer), { state: "stored", have: 3 });
  else refused(answer, "already-exists");
  const first = buildPackage(`next-one-${outcome}`), second = buildPackage(`next-two-${outcome}`);
  for (const next of [first, second]) assert.deepEqual(successful(await send(next)), { state: "partial", have: 1 });
  for (const next of [first, second]) assert.deepEqual(successful(await send(next, next.files.slice(1))), { state: "stored", have: 3 });
}

/** A part that names a stored package under another package's checksum is refused and leaves that other upload alone. */
async function keptUpload(view: SkillsView) {
  const stored = buildPackage("already-stored"), mine = buildPackage("still-uploading");
  assert.equal(successful(await view.ask("add-skill-package", stored)).state, "stored");
  assert.deepEqual(successful(await view.ask("add-skill-package", { ...mine, files: mine.files.slice(0, 1) })), { state: "partial", have: 1 });
  refused(await view.ask("add-skill-package", { ...mine, name: stored.name, version: stored.version, files: mine.files.slice(0, 1) }), "already-exists");
  assert.deepEqual(successful(await view.ask("add-skill-package", { ...mine, files: mine.files.slice(1) })), { state: "stored", have: 3 });
}

async function pageCases(askSkills: SkillsView["ask"], id: string) {
  const stage = join(home.root, "import");
  for (let i = 0; i < 50; i++) {
    const pkg = buildPackage(`page-${i}`);
    for (const { path, data } of pkg.files) {
      const file = join(stage, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(data, "base64"));
    }
    addPackage(stage);
    rmSync(stage, { recursive: true });
  }
  const first = successful(await askSkills("skill-packages"));
  assert.equal(first.packages.length, 50);
  assert.equal(typeof first.nextCursor, "string");
  const second = successful(await askSkills("skill-packages", { cursor: first.nextCursor }));
  assert.equal(second.nextCursor, undefined);
  assert.deepEqual([...first.packages, ...second.packages].map(({ name, version }: { name: string; version: string }) => `${name}@${version}`).sort(),
    libraryPackages().map(({ package: { name, version } }) => `${name}@${version}`).sort());
  const another = await fixture.view("other_client", id);
  refused(await another.ask("skill-packages", { cursor: first.nextCursor }), "bad-request");
  console.log("catalog: pages are complete and the cursor is bound to the caller");
}

/** A row whose whole scope is `agent-skills` reaches the skill commands of one Manager and nothing else. */
async function skillsOnlyCases(askSkills: SkillsView["ask"], id: string, target: SkillTarget) {
  fixture.grant("wider", [...scopes, "spawn"]);
  const wider = await fixture.view("wider", id);
  const rows = successful(await wider.ask("ps", null)).items ?? [];
  assert.ok(Array.isArray(rows));
  successful(await wider.ask("inspect", { name: target.actor }));
  for (const [command, args, seat] of [
    ["ps", null, undefined], ["inspect", { name: target.actor }, undefined], ["status", null, undefined], ["models", {}, undefined],
    ["despawn", {}, target], ["sleep", {}, target], ["interrupt", null, target],
  ] as const) refused(await askSkills(command, args, seat), "permission-denied");
  const signIn = async (actor: string) => {
    const response = await fetch(`${fixture.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor, idpToken: await fixture.idpToken() }) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await signIn("wider")).status, 200);
  const plain = await signIn("skills");
  assert.equal(plain.status, 401);
  assert.match(plain.body.error, /whole scope is "agent-skills"/);
  assert.equal(plain.body.token, undefined);
  fixture.grant("leaving", scopes);
  const leaving = await fixture.view("leaving", id);
  successful(await leaving.ask("skill-packages"));
  fixture.revoke("leaving");
  refused(await leaving.ask("skill-packages"), "permission-denied");
  console.log("skills-only row: no other Manager command, no other sign-in, refused at the next request after its removal");
}

const fixture = await skillsFixture(home);
const { space } = fixture;
const scopes = ["agent-skills"];
try {
  const manager = await fixture.supervise(["--import", clockFile]);
  const id = manager.id;
  // Keep the 25-second caller out of CLI work and other steps between requests.
  const askSkills: SkillsView["ask"] = async (...args) => {
    const view = await fixture.view("skills", id);
    try { return await view.ask(...args); }
    finally { await view.nc.close(); }
  };
  fixture.grant("skills", scopes);
  fixture.grant("administrator", ["admin", "spawn", "run"]);
  fixture.grant("member", scopes, true);
  fixture.grant("cli", ["supervise", "spawn"], true);
  const seat = await installFixtureSeat({ root: home.root, runtime: new URL("..", import.meta.url).pathname, node: process.execPath,
    env: home.env, cwd: fixture.participant, space, managerInstanceId: id, echo: false, seatBearerUrl: undefined });
  await seat.spawn();
  const target = await workerTarget(fixture, id);
  await skillsOnlyCases(askSkills, id, target);
  const { actorToken } = agentLifecycleSecretFilePaths(fixture.participant, space, target.actor, target.lifecycleUid);
  const agent = await fixture.view(target.actor, id, false, { owner: fixture.owner, actorToken: readFileSync(actorToken, "utf8").trim() });
  const before = readSelection(fixture, target);
  const pkg = buildPackage("authority-check");
  const operations = (seatTarget: SkillTarget) => [
    ["skill-packages", {}, undefined], ["add-skill-package", pkg, undefined],
    ["agent-skills", {}, seatTarget], ["change-agent-skills", { from: 0, change: { limits: [{ text: "proof" }] } }, seatTarget],
  ] as const;
  for (const [op, args, t] of operations(target)) {
    const admin = await fixture.view("administrator", id);
    refused(await admin.ask(op, args, t), "permission-denied");
    await admin.nc.close();
    refused(await agent.ask(op, args, t), "permission-denied");
  }
  const memberRoot = join(home.root, "member-workspace");
  mkdirSync(memberRoot, { mode: 0o700 });
  const member = await fixture.nativeManager(true, memberRoot);
  assert.equal((await fixture.exchange("member", id, true)).status, 401);
  assert.equal((await fixture.exchange("skills", member.state.instanceId)).status, 401);
  const memberOwn = await fixture.view("member", member.state.instanceId, true);
  assert.equal(successful(await memberOwn.ask("skill-packages")).changes, "on");
  for (const [command, args, t] of operations(target)) {
    const owner = await fixture.view("skills", id);
    for (const [view, other] of [[owner, memberOwn], [memberOwn, owner]] as const) {
      const foreign = { ...view.service, pinnedInstanceId: other.service.responder.instanceId, responder: other.service.responder };
      const error = await invokeCommand(view.nc, space, foreign, command, args, { target: t && { ...t, owner: view.caller.owner }, deadlineMs: 5_000 })
        .then(({ reply }) => reply.error, (error: unknown) => error instanceof EpEnvelopeError ? error.toEpError() : undefined);
      assert.equal(error?.code, "permission-denied", JSON.stringify(error));
      assert.equal(error?.outcome, "not-executed", JSON.stringify(error));
    }
    await owner.nc.close();
  }
  for (const [op, args, t] of operations(target)) {
    const revoked = await fixture.view("skills", id);
    const pause = fixture.pauseIdp(1);
    const answer = revoked.ask(op, args, t);
    try { await Promise.race([pause.arrived, answer.then((reply) => { throw new Error(JSON.stringify(reply)); })]); fixture.changeScope("skills", []); }
    finally { pause.release(); }
    refused(await answer, "permission-denied");
    fixture.changeScope("skills", scopes);
  }
  assert.equal(readSelection(fixture, target), before);
  console.log("authority: owner and second owner on their own Manager; agent, administrator, wrong owner and live scope revocation refused");
  const catalog = successful(await askSkills("skill-packages"));
  assert.ok(catalog.packages.some(({ name }: { name: string }) => name === "general-skills"));
  assert.ok(catalog.packages.some(({ name }: { name: string }) => name === "coding-skills"));
  const change = (from: number, patch: Record<string, unknown>, t = target) => askSkills("change-agent-skills", { from, change: patch }, t);
  assert.equal(successful(await askSkills("agent-skills", {}, target)).selection.revision, 0);
  const uploaded = buildPackage("consent-check");
  const submit = (items: typeof uploaded.files) => askSkills("add-skill-package", { ...uploaded, files: items });
  assert.equal(successful(await submit(uploaded.files.slice(0, 1))).state, "partial");
  await fixture.command(["host", "skills", "deny"]);
  refused(await submit(uploaded.files.slice(1)), "failed-precondition", "switched-off");
  refused(await change(0, { limits: [{ text: "Blocked" }] }), "failed-precondition", "switched-off");
  writeFileSync(skillsConsentPath(), "broken");
  assert.equal(successful(await askSkills("skill-packages")).changes, "off");
  await fixture.command(["host", "skills", "allow"]);
  const personal = join(userCotalDir(), "daemon");
  assert.notEqual(join(personal, "skills-from-cloud.json"), skillsConsentPath());
  mkdirSync(personal, { recursive: true, mode: 0o700 });
  for (const saved of [`${JSON.stringify({ v: 1, allow: false })}\n`, "broken"]) {
    writeFileSync(join(personal, "skills-from-cloud.json"), saved, { mode: 0o600 });
    refused(await submit(uploaded.files.slice(1)), "failed-precondition", "switched-off");
    assert.match((await fixture.command(["host", "skills", "allow", "--plain"])).stdout, /without COTAL_HOME/);
  }
  rmSync(personal, { recursive: true });
  assert.equal(successful(await submit(uploaded.files.slice(1))).state, "stored");
  const packageRace = buildPackage("package-race");
  // Signing in also calls the IdP, so arm each gate only after its caller is ready.
  const packageWriter = await fixture.view("skills", id);
  const packageGate = fixture.pauseIdp(2);
  const pendingWrite = packageWriter.ask("add-skill-package", packageRace);
  try { await Promise.race([packageGate.arrived, pendingWrite.then((reply) => { throw new Error(JSON.stringify(reply)); })]); await fixture.command(["host", "skills", "deny"]); }
  finally { packageGate.release(); }
  refused(await pendingWrite, "failed-precondition", "switched-off");
  await packageWriter.nc.close();
  assert.ok(!libraryPackages().some(({ package: { name } }) => name === packageRace.name));
  await fixture.command(["host", "skills", "allow"]);
  const pin = { package: uploaded.name, version: uploaded.version, checksum: uploaded.checksum };
  const selectionWriter = await fixture.view("skills", id);
  const pause = fixture.pauseIdp(3);
  const waiting = selectionWriter.ask("change-agent-skills", { from: 0, change: { add: [pin] } }, target);
  try { await Promise.race([pause.arrived, waiting.then((reply) => { throw new Error(JSON.stringify(reply)); })]); await fixture.command(["host", "skills", "deny"]); }
  finally { pause.release(); }
  refused(await waiting, "failed-precondition", "switched-off");
  await selectionWriter.nc.close();
  assert.equal(readSelection(fixture, target), before);
  await fixture.command(["host", "skills", "allow"]);
  assert.equal(successful(await change(0, { add: [pin] })).selection.revision, 1);
  const replyCaller = await fixture.view("skills", id);
  const replyGate = fixture.pauseIdp(4);
  const written = replyCaller.ask("change-agent-skills", { from: 1, change: { limits: [{ text: "Keep it short" }] } }, target);
  try { await Promise.race([replyGate.arrived, written.then((reply) => { throw new Error(JSON.stringify(reply)); })]); fixture.changeScope("skills", []); }
  finally { replyGate.release(); }
  const withheld = refused(await written, "permission-denied", undefined, "executed");
  assert.equal(withheld.details, undefined);
  fixture.changeScope("skills", scopes);
  await replyCaller.nc.close();
  assert.equal(successful(await askSkills("agent-skills", {}, target)).selection.revision, 2);
  assert.equal(refused(await change(1, { add: [pin] }), "failed-precondition", "revision").details?.[0]?.revision, 2);
  refused(await change(3, { remove: [{ package: pin.package }] }), "failed-precondition", "revision");
  refused(await change(2, { add: [{ ...pin, checksum: `sha256:${"a".repeat(64)}` }] }), "failed-precondition", "package");
  await fixture.command(["host", "skills", "deny"]);
  assert.equal(successful(await change(1, { remove: [{ package: pin.package }] })).selection.revision, 3);
  assert.equal(successful(await change(3, { remove: [{ package: pin.package }] })).selection.revision, 3);
  console.log("consent and revision: between parts, immediately before write, damaged setting, denied addition and stale subtraction");
  const dir = fixture.dir(target.lifecycleUid);
  writeFileSync(join(dir, "report.json"), JSON.stringify({ format: "cotal-skill-report/v1", revision: 3, applied: 3, state: "failed",
    reason: "PRIVATE_HARNESS", harness: "PRIVATE_HARNESS", checkedAt: Date.now(), skills: [
      { name: pin.package, from: "other", path: "/PRIVATE_FILE" }, { name: "unknown-private", from: "unknown" },
    ] }), { mode: 0o600 });
  const report = successful(await askSkills("agent-skills", {}, target)).report;
  assert.deepEqual(report.skills, [{ name: pin.package, from: "other" }]);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|format|unknown-private/);
  const saved = readSelection(fixture, target);
  writeFileSync(join(dir, "selection.json"), "broken");
  refused(await askSkills("agent-skills", {}, target), "internal");
  refused(await change(3, { remove: [{ package: pin.package }] }), "internal");
  assert.equal(readSelection(fixture, target), "broken");
  writeFileSync(join(dir, "selection.json"), saved);
  const stale = { ...target, lifecycleUid: mintLifecycleUid() };
  refused(await askSkills("agent-skills", {}, stale), "expired");
  await seat.stop();
  refused(await askSkills("agent-skills", {}, target), "expired");
  await until(() => /upgrade_fixture:.*(?:retirement completed|lifecycle .* retired)/.test(manager.log()) ? true : undefined, "retirement completed");
  await seat.spawn();
  const successor = await workerTarget(fixture, id);
  assert.notEqual(successor.lifecycleUid, target.lifecycleUid);
  refused(await change(3, { remove: [{ package: pin.package }] }, target), "expired");
  assert.equal(successful(await askSkills("agent-skills", {}, successor)).selection.revision, 0);
  await seat.stop();
  console.log("selection: damaged list, closed report, retired lifecycle and same-name replacement");
  await fixture.command(["host", "skills", "allow"]);
  await releasedUploadSlot(id, "stored");
  await releasedUploadSlot(id, "already-exists");
  await keptUpload(await fixture.view("skills", id));
  console.log("uploads: stored and already-exists both free the caller's slot");
  await uploadCases(id);
  writeFileSync(clockSignal, "elapsed");
  await until(() => manager.log().includes("upload clock: ten minutes elapsed") ? true : undefined, "ten-minute upload expiry");
  const expiredUpload = buildPackage("unfinished-one");
  assert.deepEqual(successful(await askSkills("add-skill-package", { ...expiredUpload, files: expiredUpload.files.slice(1) })), { state: "partial", have: 2 });
  console.log("uploads: old parts expired after ten minutes");
  fixture.grant("other_client", scopes);
  await pageCases(askSkills, id);
  assert.ok(!libraryPackages().some(({ package: { name } }) => name === pkg.name));
  console.log("remote-skills: passed");
} finally {
  await fixture.cleanup();
}
