/** Conversation identity suggestions v1, and the separate role suggestion v1 key, over real HTTPS discovery and provider authentication. The
 * authority and the person who decides are isolated fixtures that answer the frozen contract, so
 * this does not claim hosted acceptance.
 *
 * Run: pnpm smoke:conversation-suggest-live
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates, setDefaultCACertificates } from "node:tls";
import type { AddressInfo } from "node:net";

const home = mkdtempSync(join(tmpdir(), "cotal-conversation-suggest-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;
process.env.HOME = home;
const { canonicalJson, eventChannel, mintLifecycleUid, conversationSelection, CONVERSATION_BASELINE, CONVERSATION_SUGGESTED, checkConversationSuggested, conversationSuggestedFor } = await import("@cotal-ai/core");
const { recordMesh, resolveTargetOrThrow } = await import("@cotal-ai/workspace");
await import("@cotal-ai/auth");
const { saveIdpSession } = await import("../../auth/src/login.js");
const { provisionUserApp } = await import("../src/lib/app-user-identity.js");
const { appIdentity } = await import("../src/commands/app-identity.js");
const { matchesResumeBinding, resumeToken } = await import("../src/lib/conversation-resume.js");

execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
  "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(home, "server.key"), "-out", join(home, "server.crt")], { stdio: "ignore" });
const ca = readFileSync(join(home, "server.crt"), "utf8");
setDefaultCACertificates([...rootCertificates, ca]);
const key = readFileSync(join(home, "server.key"));
const SPACE = "suggest_fixture", owner = "u_suggest_fixture";
type Selection = { v: 1; channels: { channel: string; access: string }[]; role: string | null; capabilities: string[]; endpoints: [] };
type Entry = { id: string; expiresAt: string; proposed: unknown; approved?: Selection; decidedAt?: string; material?: Record<string, any> };
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const selectionWith = (capabilities: string[]): Selection => ({ v: 1, channels: [], role: null, capabilities, endpoints: [] });
const selectionWithRole = (): Selection => ({ v: 1, channels: [], role: "default", capabilities: ["role:default", "run", "spawn"], endpoints: [] });
let base = "", suggestions: "v1" | "absent" | "old" = "v1", roleSuggestion: "v1" | "absent" | "old" = "v1", authenticated = 0, exchanges = 0;
const posts: Record<string, any>[] = [];
const requests = new Map<string, Entry>();
const token = (n: number) => Array.from(randomBytes(n), (byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("");
// Written out from the frozen contract rather than computed by the client's own helper.
const contractGrant = (actor: string, s: Selection) => ({ scope: [...s.capabilities], role: s.role, allowSubscribe: s.channels.map((c) => c.channel),
  allowPublish: [eventChannel({ owner, actor }), ...s.channels.filter((c) => c.access === "read-post").map((c) => c.channel)], subscribe: [], endpoints: [] });
const bundle = () => ({ space: SPACE, server: "nats://127.0.0.1:1", tlsRequired: false,
  userAuth: { provider: "cotal", idp: { url: `${base}/idp`, issuer: `${base}/idp`, audience: "cotal-cli" }, endpoints: { url: `${base}/s/${SPACE}` } },
  policy: { events: "required" as const }, sentinelCreds: "fixture-sentinel",
  cloudCapabilities: { conversationIdentity: { version: 1, url: `${base}/api/spaces/${SPACE}/conversation-identities` }, connectionApproval: { version: 1 },
    conversationIdentitySelection: { version: 1 }, conversationResume: { version: 1 },
    ...(suggestions === "absent" ? {} : { conversationIdentitySuggestions: { version: suggestions === "old" ? 2 : 1 } }),
    ...(roleSuggestion === "absent" ? {} : { conversationIdentityRoleSuggestion: { version: roleSuggestion === "old" ? 2 : 1 } }) } });
const approve = (requestId: string, approved: Selection) => Object.assign(requests.get(requestId)!, { approved, decidedAt: new Date().toISOString() });
const server = createServer({ key, cert: ca }, async (req, res) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === `/s/${SPACE}/.well-known/cotal-mesh`) return send(200, bundle());
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.url === `/s/${SPACE}/exchange`) {
    exchanges++;
    const { conversationResume } = JSON.parse(raw);
    return send(200, { v: 1, lifecycleUid: conversationResume.lifecycleUid, status: "resumed" });
  }
  authenticated++;
  assert.equal(req.headers.authorization, "Bearer isolated-fixture-human-session");
  const body = JSON.parse(raw);
  posts.push(body);
  assert(Object.keys(body).every((k) => ["v", "requestId", "tokenHash", "label", "selection", "suggested"].includes(k)));
  let entry = requests.get(body.requestId);
  if (!entry) requests.set(body.requestId, entry = { id: token(26), expiresAt: new Date(Date.now() + 600_000).toISOString(), proposed: body.selection ?? null });
  if (!entry.approved) return send(202, { v: 1, requestId: body.requestId, status: "pending",
    approval: { id: entry.id, url: `${base}/approve/${entry.id}`, expiresAt: entry.expiresAt }, proposed: entry.proposed });
  if (!entry.material) {
    const actor = `pa_${token(26)}`, lifecycleUid = mintLifecycleUid();
    entry.material = { v: 1, requestId: body.requestId, space: SPACE, owner, actor, lifecycleUid, grant: contractGrant(actor, entry.approved),
      policy: { events: "required" }, sentinelCreds: "fixture-sentinel", exchangeUrl: `${base}/s/${SPACE}`,
      retire: { url: `${base}/api/spaces/${SPACE}/conversation-identities/${actor}?lifecycleUid=${lifecycleUid}` },
      approval: { id: entry.id, decidedAt: entry.decidedAt, approved: entry.approved } };
  }
  send(200, entry.material);
});
let assertions = 0;
const check = (name: string, test: () => unknown | Promise<unknown>) => Promise.resolve().then(test).then(() => { assertions++; console.log(`  ✓ ${name}`); });
const savedOf = (dir: string) => JSON.parse(readFileSync(join(dir, "identity.json"), "utf8"));
const savedFor = (session: string): Record<string, any>[] => readdirSync(join(home, "app-identities")).flatMap((entry) => {
  try { const record = savedOf(join(home, "app-identities", entry)); return record.session === session ? [record] : []; } catch { return []; }
});
const run = async (values: Record<string, unknown>) => {
  const chunks: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => (chunks.push(String(chunk)), true)) as typeof process.stdout.write;
  try { await appIdentity({ positionals: ["provision"], values, raw: [] } as never); }
  finally { process.stdout.write = write; }
  process.exitCode = 0;
  return JSON.parse(chunks.join(""));
};
const BODY_KEYS = ["label", "requestId", "tokenHash", "v"];
const baselineRun = (name: string, session: string) => run({ name, space: SPACE, session, events: true, selection: JSON.stringify(CONVERSATION_BASELINE) });
try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const registration = bundle();
  recordMesh({ space: SPACE, server: registration.server, root: join(home, "workspace"), mode: "user", origin: "manual", ts: new Date().toISOString(),
    userAuth: registration.userAuth, policy: registration.policy });
  recordMesh({ space: "open_fixture", server: "nats://127.0.0.1:1", root: join(home, "open"), mode: "open", origin: "manual", ts: new Date().toISOString() });
  saveIdpSession(home, `${base}/idp`, { token: "isolated-fixture-human-session", sub: "isolated-human", expiresAt: Math.floor(Date.now() / 1000) + 600 });
  const target = await resolveTargetOrThrow({ space: SPACE });
  const first = (name: string, session: string, suggest: boolean) => provisionUserApp(target, name, session, true, undefined, false, suggest);
  const connect = async (name: string, session: string, approved: Selection, suggest: boolean) => {
    let r = await first(name, session, suggest);
    if ("pending" in r) {
      approve(r.pending.requestId, approved);
      r = await first(name, session, suggest);
    }
    assert(!("pending" in r), "an approved request connects");
    return r;
  };

  for (const mode of ["absent", "old"] as const) {
    suggestions = mode;
    await check(`${mode} suggestions discovery sends the v1 body with no suggested field`, async () => {
      await connect(`none_${mode}`, `session-${mode}`, selectionWith([]), true);
      assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
    });
  }
  suggestions = "v1";
  roleSuggestion = "absent";
  const plain = await connect("plain", "session-plain", selectionWith([]), false);
  await check("an advertised authority gets no suggested field from a host that did not opt in", () => {
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
  });
  const asked = await first("sugg", "session-sugg", true);
  assert("pending" in asked, "a new request waits for the person");
  const { pending } = asked;
  await check("a new request from an opted-in host at an authority with no role key sends exactly run and spawn beside no selection", () => {
    assert.deepEqual(posts.at(-1)!.suggested, ["run", "spawn"]);
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), ["label", "requestId", "suggested", "tokenHash", "v"]);
    assert.equal(pending.proposed, null);
  });
  approve(pending.requestId, selectionWith(["spawn"]));
  const sugg = await first("sugg", "session-sugg", true);
  assert(!("pending" in sugg));
  await check("the grant is exactly what the person approved when they unticked one", () => {
    assert.equal(sugg.env.COTAL_CAPABILITIES, "spawn");
    assert.deepEqual(sugg.grant.scope, ["spawn"]);
  });
  const sent = posts.length;
  const again = await first("sugg", "session-sugg", true);
  await check("a resume of the saved approval sends no request at all", () => {
    assert(!("pending" in again));
    assert.equal(posts.length, sent);
    assert.equal(exchanges, 1);
    assert.equal(again.env.COTAL_CONVERSATION_APPROVAL, "resumed");
  });
  const saved = savedOf(sugg.retire.dir), savedPlain = savedOf(plain.retire.dir);
  const commit = (r: any, ...rest: unknown[]) => sha(canonicalJson([r.trust, r.session, r.label, r.requestId, null, ...rest]));
  await check("the commitment binds suggested when present and is unchanged when absent", () => {
    assert.equal(savedPlain.suggested, undefined);
    assert.equal(savedPlain.proof.binding, commit(savedPlain));
    assert.deepEqual(saved.suggested, ["run", "spawn"]);
    assert.equal(saved.proof.binding, commit(saved, ["run", "spawn"]));
    assert.notEqual(saved.proof.binding, commit(saved));
  });
  await check("a record whose suggested differs from the commitment is refused before anything is sent", () => {
    assert.equal(matchesResumeBinding(saved, saved.proof), true);
    assert.equal(typeof resumeToken(saved), "string");
    const { suggested: _dropped, ...without } = saved;
    assert.equal(matchesResumeBinding(without, saved.proof), false);
    assert.equal(resumeToken(without), undefined);
    assert.equal(matchesResumeBinding({ ...savedPlain, suggested: ["run", "spawn"] }, savedPlain.proof), false);
  });
  await check("a request that replaces a saved approval carries no suggested field", async () => {
    const replacement = await first("sugg_other", "session-sugg", true);
    assert("pending" in replacement);
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
  });
  await check("suggested travels beside a selection and never enters it", async () => {
    const proposal = conversationSelection({ channels: [{ channel: "team.alpha", access: "read" }] });
    const changed = await provisionUserApp(target, "sel", "session-sel", true, proposal, false, true);
    assert("pending" in changed);
    assert.deepEqual(posts.at(-1)!.selection, proposal);
    assert.deepEqual(posts.at(-1)!.suggested, ["run", "spawn"]);
    assert.deepEqual(changed.pending.proposed, proposal);
  });
  await check("an open mesh answers a suggesting host exactly as it answers any other", async () => {
    const before = authenticated;
    const plainReply = await run({ name: "open_app", space: "open_fixture" });
    assert.deepEqual(await run({ name: "open_app", space: "open_fixture", suggest: true }), plainReply);
    assert.match(plainReply.error, /needs its native session identity before connecting/);
    assert.equal(authenticated, before);
  });
  await check("an empty capabilities request on a signed-in mesh opens a baseline request: no selection, no suggested", async () => {
    const reply = await run({ name: "base", space: SPACE, session: "session-base", events: true, selection: JSON.stringify(CONVERSATION_BASELINE) });
    assert.equal(reply.pending, true);
    assert.equal(reply.proposed, null);
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
    assert.equal(savedFor("session-base").length, 1, "one pending request is saved for the fresh session");
  });
  await check("the same request on an open mesh is refused and sends nothing, whether or not it suggests", async () => {
    const before = authenticated;
    for (const suggest of [false, true]) {
      const reply = await run({ name: "open_base", space: "open_fixture", session: "session-open-base", events: true, selection: JSON.stringify(CONVERSATION_BASELINE), suggest });
      assert.equal(reply.ok, false);
      assert.match(reply.error, /only on a signed-in mesh; on "open_fixture" leave capabilities out or name what you need/);
      assert.doesNotMatch(reply.error, /selects nothing/);
    }
    assert.equal(authenticated, before);
  });
  const REFUSAL = /an explicit empty selection selects no permissions, and this conversation has a saved approval/;
  await check("a baseline request on a session with two saved approvals is refused and issues nothing", async () => {
    await connect("two", "session-two", selectionWith([]), false);
    const second = await first("two_b", "session-two", false);
    assert("pending" in second);
    approve(second.pending.requestId, selectionWith(["spawn"]));
    assert(!("pending" in await first("two_b", "session-two", false)));
    const [sent, saved] = [posts.length, savedFor("session-two").length];
    assert.equal(saved, 2);
    const reply = await baselineRun("two_b", "session-two");
    assert.equal(reply.ok, false);
    assert.match(reply.error, REFUSAL);
    assert.equal(posts.length, sent, "nothing was sent");
    assert.equal(savedFor("session-two").length, saved, "no record was added, replaced or claimed");
  });
  await check("a baseline request on a session whose saved approval has no resume proof is refused", async () => {
    const held = await connect("less", "session-less", selectionWith(["spawn"]), false);
    const record = savedOf(held.retire.dir);
    delete record.proof;
    record.tokenHashOnly = true;
    writeFileSync(join(held.retire.dir, "identity.json"), JSON.stringify(record));
    const sent = posts.length;
    const reply = await baselineRun("less", "session-less");
    assert.equal(reply.ok, false);
    assert.match(reply.error, REFUSAL);
    assert.equal(posts.length, sent);
    assert.equal(savedFor("session-less").length, 1);
    assert.equal(savedFor("session-less")[0].proof, undefined);
  });
  await check("a baseline request on one saved approval is refused by the CLI itself, whatever the host's hint saw", async () => {
    const held = await connect("one", "session-one", selectionWith(["spawn"]), false);
    const [sent, exchanged] = [posts.length, exchanges];
    const reply = await baselineRun("one", "session-one");
    assert.equal(reply.ok, false);
    assert.match(reply.error, REFUSAL);
    assert.equal(posts.length, sent);
    assert.equal(exchanges, exchanged, "the saved approval was not resumed");
    assert.equal(savedOf(held.retire.dir).state, "ready");
    assert.equal(savedFor("session-one").length, 1);
  });
  await check("a baseline request claims the approval its own request saved, and is refused over it once issued", async () => {
    const asked = await baselineRun("own", "session-own");
    assert.equal(asked.pending, true);
    approve(asked.requestId, selectionWith([]));
    const watched = await provisionUserApp(target, "own", "session-own", true, undefined, true);
    assert(!("pending" in watched) && savedOf(watched.retire.dir).remote.material, "the watcher saved the approved identity");
    const claimed = await baselineRun("own", "session-own");
    assert.equal(claimed.ok, true);
    assert.equal(savedFor("session-own").length, 1);
    const sent = posts.length;
    const again = await baselineRun("own", "session-own");
    assert.equal(again.ok, false);
    assert.match(again.error, REFUSAL);
    assert.equal(posts.length, sent);
  });
  await check("an approved request a watcher saved is not claimed by a call whose suggestion differs, in either direction", async () => {
    let checked = 0;
    for (const [session, made, later] of [["session-keep-a", true, false], ["session-keep-b", false, true]] as const) {
      const asked = await first("keep", session, made);
      assert("pending" in asked);
      approve(asked.pending.requestId, selectionWith(["spawn"]));
      const watched = await provisionUserApp(target, "keep", session, true, undefined, true, made);
      assert(!("pending" in watched));
      assert.equal(savedOf(watched.retire.dir).state, "creating");
      assert(savedOf(watched.retire.dir).remote.material, "the watcher saved the approved identity");
      const sent = posts.length;
      await assert.rejects(first("keep", session, later), /saved identity with a different suggestion/);
      assert.equal(posts.length, sent, "nothing was sent");
      assert.equal(savedFor(session).length, 1);
      assert.equal(savedOf(watched.retire.dir).state, "creating", "the approved identity was not claimed");
      const claimed = await first("keep", session, made);
      assert(!("pending" in claimed));
      assert.equal(claimed.env.COTAL_CAPABILITIES, "spawn");
      assert.equal(savedOf(watched.retire.dir).state, "ready");
      checked++;
    }
    assert.equal(checked, 2);
  });
  await check("a pending request whose suggestion changes is retired and replaced by a new request, both ways", async () => {
    const suggested = await first("flip", "session-flip", true);
    assert("pending" in suggested);
    const withSuggestion = posts.at(-1)!;
    assert.deepEqual(withSuggestion.suggested, ["run", "spawn"]);
    const plainNow = await first("flip", "session-flip", false);
    assert("pending" in plainNow);
    assert.notEqual(plainNow.pending.requestId, suggested.pending.requestId, "a new request was opened");
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS, "the new request carries no old suggestion");
    const suggestedAgain = await first("flip", "session-flip", true);
    assert("pending" in suggestedAgain);
    assert.notEqual(suggestedAgain.pending.requestId, plainNow.pending.requestId);
    assert.deepEqual(posts.at(-1)!.suggested, ["run", "spawn"]);
    const unchanged = await first("flip", "session-flip", true);
    assert("pending" in unchanged && unchanged.pending.requestId === suggestedAgain.pending.requestId, "an unchanged request is replayed, not replaced");
  });
  await check("suggested is one grammar: a non-empty ascending subset of run and spawn", () => {
    for (const ok of [["run"], ["spawn"], ["run", "spawn"]]) assert.deepEqual(checkConversationSuggested(ok), ok);
    assert.deepEqual(checkConversationSuggested([...CONVERSATION_SUGGESTED]), ["run", "spawn"]);
    for (const bad of [[], ["spawn", "run"], ["run", "run"], ["artifacts"], ["run", "spawn", "spawn"], "run", null, {}, [1]])
      assert.throws(() => checkConversationSuggested(bad), /suggested/);
  });
  const ROLE = ["role:default", "run", "spawn"];
  roleSuggestion = "v1";
  await check("CSL-role-plain: a plain request at an authority advertising the role key sends role:default, run and spawn beside no selection", async () => {
    const asked = await first("role_plain", "session-role-plain", true);
    assert("pending" in asked);
    assert.deepEqual(posts.at(-1)!.suggested, ROLE);
    assert.equal(posts.at(-1)!.selection, undefined);
    assert.equal(asked.pending.proposed, null);
    assert.equal(posts.filter((p) => p.suggested?.includes("role:default")).length, 1, "exactly one request named the role");
  });
  await check("CSL-role-grant: the grant is what the person approved, with or without the role ticked", async () => {
    const ticked = await connect("role_on", "session-role-on", selectionWithRole(), true);
    assert.equal(ticked.env.COTAL_ROLE, "default");
    assert.equal(ticked.env.COTAL_CAPABILITIES, "role:default,run,spawn");
    const unticked = await connect("role_off", "session-role-off", selectionWith(["run", "spawn"]), true);
    assert.equal(unticked.env.COTAL_ROLE, undefined);
    assert.equal(unticked.env.COTAL_CAPABILITIES, "run,spawn");
  });
  await check("CSL-role-channels-only: channels alone still suggest the role beside the selection", async () => {
    const proposal = conversationSelection({ channels: [{ channel: "team.beta", access: "read" }] });
    const asked = await provisionUserApp(target, "role_chan", "session-role-chan", true, proposal, false, true);
    assert("pending" in asked);
    assert.deepEqual(posts.at(-1)!.selection, proposal);
    assert.deepEqual(posts.at(-1)!.suggested, ROLE);
  });
  await check("CSL-role-named: a call that named a role sends run and spawn only", async () => {
    const proposal = conversationSelection({ role: "worker" });
    const asked = await provisionUserApp(target, "role_named", "session-role-named", true, proposal, false, true);
    assert("pending" in asked);
    assert.deepEqual(posts.at(-1)!.selection, proposal);
    assert.deepEqual(posts.at(-1)!.suggested, ["run", "spawn"]);
  });
  await check("CSL-role-absent-key (condition 5a): at an authority without the role key the same client sends run and spawn, no role, no error", async () => {
    for (const mode of ["absent", "old"] as const) {
      roleSuggestion = mode;
      const asked = await first(`no_role_${mode}`, `session-no-role-${mode}`, true);
      assert("pending" in asked);
      assert.deepEqual(posts.at(-1)!.suggested, ["run", "spawn"]);
    }
    roleSuggestion = "v1";
  });
  await check("CSL-role-v1-authority: an authority without the base suggestions key gets no suggested field even with the role key", async () => {
    suggestions = "absent";
    const asked = await first("no_base", "session-no-base", true);
    assert("pending" in asked);
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
    suggestions = "v1";
  });
  await check("CSL-old-style (condition 5b): a request made the old way is approved with no role and never grants role:default", async () => {
    roleSuggestion = "absent";
    const held = await connect("old_style", "session-old-style", selectionWith(["run", "spawn"]), true);
    assert.deepEqual(savedOf(held.retire.dir).suggested, ["run", "spawn"]);
    assert.equal(held.env.COTAL_ROLE, undefined);
    assert(!held.grant.scope.includes("role:default"));
    roleSuggestion = "v1";
  });
  await check("CSL-resume-no-post: a saved run-and-spawn record resumes without a request or a role, once the authority offers the role key", async () => {
    const before = posts.length;
    const resumed = await first("sugg", "session-sugg", true);
    assert(!("pending" in resumed));
    assert.equal(posts.length, before, "nothing was sent");
    assert.equal(resumed.env.COTAL_ROLE, undefined);
    assert.deepEqual(savedOf(resumed.retire.dir).suggested, ["run", "spawn"]);
  });
  await check("CSL-replacement-no-suggest: a request that replaces a saved approval carries no suggested field at an authority with the role key", async () => {
    const replacement = await first("sugg_other_2", "session-sugg", true);
    assert("pending" in replacement);
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
  });
  await check("CSL-baseline-no-role: the baseline request sends no selection and no suggested field at an authority with the role key", async () => {
    const reply = await baselineRun("base_role", "session-base-role");
    assert.equal(reply.pending, true);
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
  });
  await check("CSL-open-ignores-suggest: a local mesh answers a suggesting host as it answers any other, role key or not", async () => {
    const before = authenticated;
    const plainReply = await run({ name: "open_role", space: "open_fixture" });
    assert.deepEqual(await run({ name: "open_role", space: "open_fixture", suggest: true }), plainReply);
    assert.equal(authenticated, before);
  });
  await check("CSL-resume-saved-v1: a saved record written before the role key still reads and resumes after it", async () => {
    const record = savedOf(sugg.retire.dir);
    assert.deepEqual(record.suggested, ["run", "spawn"]);
    assert.equal(matchesResumeBinding(record, record.proof), true);
  });
  await check("CSL-grammar: suggested is one grammar: a non-empty ascending subset of role:default, run and spawn", () => {
    for (const ok of [["role:default"], ["run"], ["spawn"], ["role:default", "run"], ["role:default", "spawn"], ["run", "spawn"], ["role:default", "run", "spawn"]])
      assert.deepEqual(checkConversationSuggested(ok), ok);
    for (const bad of [[], ["run", "role:default"], ["spawn", "run"], ["default"], ["role:reviewer"], ["role:default", "role:default"], ["artifacts"], "role:default", null, {}, [1]])
      assert.throws(() => checkConversationSuggested(bad), /suggested/);
  });
  await check("CSL-grammar-no-key: an authority without the role key refuses role:default, and a saved record is read without that option", () => {
    assert.deepEqual(checkConversationSuggested(["run", "spawn"], { roleSuggestion: false }), ["run", "spawn"]);
    assert.throws(() => checkConversationSuggested(["role:default", "run", "spawn"], { roleSuggestion: false }), /not run or spawn/);
    assert.deepEqual(checkConversationSuggested(["role:default", "run"], { roleSuggestion: true }), ["role:default", "run"]);
    assert.deepEqual(checkConversationSuggested(["role:default", "run"]), ["role:default", "run"]);
  });
  await check("CSL-suggested-for: the list names the role only with the key and no named role", () => {
    const named = conversationSelection({ role: "worker" });
    assert.deepEqual(conversationSuggestedFor(undefined, true), ROLE);
    assert.deepEqual(conversationSuggestedFor(undefined, false), ["run", "spawn"]);
    assert.deepEqual(conversationSuggestedFor(named, true), ["run", "spawn"]);
    assert.deepEqual(conversationSuggestedFor(conversationSelection({ channels: [{ channel: "a", access: "read" }] }), true), ROLE);
  });
  assert.equal(assertions, 35);
  console.log(`conversation-suggest-live: ${assertions} checks passed; isolated HTTPS fixture authority and fixture human decision, not hosted acceptance`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
}
