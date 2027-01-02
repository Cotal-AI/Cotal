/** Conversation identity suggestions v1 over real HTTPS discovery and provider authentication. The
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
const { canonicalJson, eventChannel, mintLifecycleUid, conversationSelection, CONVERSATION_BASELINE, CONVERSATION_SUGGESTED, checkConversationSuggested } = await import("@cotal-ai/core");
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
type Selection = { v: 1 | 2; channels: { channel: string; access: string }[]; role: string | null; capabilities: string[]; endpoints: [] };
type Entry = { id: string; expiresAt: string; proposed: unknown; approved?: Selection; decidedAt?: string; material?: Record<string, any> };
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const selectionWith = (capabilities: string[]): Selection => ({ v: 1, channels: [], role: null, capabilities, endpoints: [] });
let selectionV2 = false;
let base = "", suggestions: "v1" | "absent" | "old" = "v1", authenticated = 0, exchanges = 0;
const posts: Record<string, any>[] = [];
const methods: string[] = [];
const requests = new Map<string, Entry>();
const token = (n: number) => Array.from(randomBytes(n), (byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("");
// Written out from the frozen contract rather than computed by the client's own helper.
const contractGrant = (actor: string, s: Selection) => ({ scope: [...s.capabilities], role: s.role, allowSubscribe: s.channels.map((c) => c.channel),
  allowPublish: [eventChannel({ owner, actor }), ...s.channels.filter((c) => c.access === "read-post").map((c) => c.channel)], subscribe: [], endpoints: [] });
const bundle = () => ({ space: SPACE, server: "nats://127.0.0.1:1", tlsRequired: false,
  userAuth: { provider: "cotal", idp: { url: `${base}/idp`, issuer: `${base}/idp`, audience: "cotal-cli" }, endpoints: { url: `${base}/s/${SPACE}` } },
  policy: { events: "required" as const }, sentinelCreds: "fixture-sentinel",
  cloudCapabilities: { conversationIdentity: { version: 1, url: `${base}/api/spaces/${SPACE}/conversation-identities` }, connectionApproval: { version: 1 },
    conversationIdentitySelection: { version: 1 }, ...(selectionV2 ? { conversationIdentitySelectionV2: { version: 2 } } : {}), conversationResume: { version: 1 },
    ...(suggestions === "absent" ? {} : { conversationIdentitySuggestions: { version: suggestions === "old" ? 2 : 1 } }) } });
const approve = (requestId: string, approved: Selection) => Object.assign(requests.get(requestId)!, { approved, decidedAt: new Date().toISOString() });
/** Every request, discovery included. */
let arrived = 0;
const server = createServer({ key, cert: ca }, async (req, res) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  arrived++;
  if (req.url === `/s/${SPACE}/.well-known/cotal-mesh`) return send(200, bundle());
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.url === `/s/${SPACE}/exchange`) {
    exchanges++;
    const { conversationResume } = JSON.parse(raw);
    return send(200, { v: 1, lifecycleUid: conversationResume.lifecycleUid, status: "resumed" });
  }
  authenticated++;
  methods.push(req.method!);
  assert.equal(req.headers.authorization, "Bearer isolated-fixture-human-session");
  const body = JSON.parse(raw);
  posts.push(body);
  assert(Object.keys(body).every((k) => ["v", "requestId", "tokenHash", "label", "selection", "suggested", "selectionVersions"].includes(k)));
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
  const plain = await connect("plain", "session-plain", selectionWith([]), false);
  await check("an advertised authority gets no suggested field from a host that did not opt in", () => {
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
  });
  const asked = await first("sugg", "session-sugg", true);
  assert("pending" in asked, "a new request waits for the person");
  const { pending } = asked;
  await check("a new request from an opted-in host sends exactly run and spawn beside no selection", () => {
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
  const TEAM: Selection = { v: 1, channels: [{ channel: "team", access: "read" }], role: null, capabilities: [], endpoints: [] };
  const TEAM_FILES: Selection = { ...TEAM, v: 2, capabilities: ["artifacts-read"] };
  const ask = (name: string, session: string, selection?: Selection, suggest = false) => provisionUserApp(target, name, session, true, selection as never, false, suggest);
  await check("without selection v2 in discovery a request with a channel stays exactly version 1", async () => {
    assert("pending" in await ask("v1_team", "session-v1-team", TEAM));
    assert.deepEqual(posts.at(-1)!.selection, TEAM);
    assert(!("selectionVersions" in posts.at(-1)!));
  });
  await check("a version 1 request refuses an approval in version 2", async () => {
    approve(posts.at(-1)!.requestId, TEAM_FILES);
    await assert.rejects(ask("v1_team", "session-v1-team", TEAM), /approved in selection version 2, which this request did not ask for/);
  });
  const old = await ask("held", "session-held", TEAM);
  assert("pending" in old);
  const oldPost = posts.at(-1)!;
  selectionV2 = true;
  await check("a request that was pending before the authority took version 2 is replayed unchanged", async () => {
    const again = await ask("held", "session-held", TEAM);
    assert("pending" in again && again.pending.requestId === old.pending.requestId);
    assert.deepEqual(posts.at(-1), oldPost);
  });
  await check("a chat approved in version 1 reconnects on its own grant, with no new approval", async () => {
    approve(old.pending.requestId, TEAM);
    assert(!("pending" in await ask("held", "session-held", TEAM)));
    const before = posts.length;
    assert(!("pending" in await ask("held", "session-held", TEAM)));
    assert(posts.slice(before).every((post) => post.requestId === old.pending.requestId));
    assert.deepEqual(savedFor("session-held")[0]!.remote.material.grant.scope, []);
  });
  await check("a new request carries the caller's own selection as it is, and says that it reads version 2", async () => {
    assert("pending" in await ask("files", "session-files", TEAM));
    assert.deepEqual(posts.at(-1)!.selection, TEAM);
    assert.deepEqual(posts.at(-1)!.selectionVersions, [1, 2]);
  });
  await check("a person who approves only opening files gives exactly that, and the same request resumes it without another approval", async () => {
    approve(posts.at(-1)!.requestId, TEAM_FILES);
    assert(!("pending" in await ask("files", "session-files", TEAM)));
    assert.deepEqual(savedFor("session-files")[0]!.remote.material.grant.scope, ["artifacts-read"]);
    assert(!("pending" in await ask("files", "session-files", TEAM)), "the caller's own selection still matches");
  });
  await check("the page's own default, sending and opening files, is taken in version 1 too, and stays on a reconnect", async () => {
    assert("pending" in await ask("both", "session-both", TEAM));
    approve(posts.at(-1)!.requestId, { ...TEAM, capabilities: ["artifacts"] });
    assert(!("pending" in await ask("both", "session-both", TEAM)));
    assert(!("pending" in await ask("both", "session-both", TEAM)));
    assert.deepEqual(savedFor("session-both")[0]!.remote.material.grant.scope, ["artifacts"]);
  });
  await check("a person who takes opening files out gets exactly that, and it stays out on a reconnect", async () => {
    assert("pending" in await ask("without", "session-without", TEAM));
    approve(posts.at(-1)!.requestId, { ...TEAM, v: 2 });
    assert(!("pending" in await ask("without", "session-without", TEAM)));
    assert(!("pending" in await ask("without", "session-without", TEAM)));
    assert.deepEqual(savedFor("session-without")[0]!.remote.material.grant.scope, []);
  });
  const wide: Selection = { ...TEAM, capabilities: ["run", "spawn"] }, narrow: Selection = { ...TEAM, capabilities: ["spawn"] };
  await check("a later connect that names no selection resumes an approval in version 2 with exactly the approved grant", async () => {
    assert("pending" in await ask("other", "session-other", wide));
    approve(posts.at(-1)!.requestId, { ...TEAM, v: 2, capabilities: ["artifacts-read", "spawn"] });
    assert(!("pending" in await ask("other", "session-other", wide)));
    const sent = posts.length, issued = structuredClone(savedFor("session-other")[0]!.remote.material.grant);
    assert.deepEqual([issued.scope, issued.allowSubscribe], [["artifacts-read", "spawn"], ["team"]]);
    for (const suggest of [false, true]) {
      const again = await ask("other", "session-other", undefined, suggest);
      assert(!("pending" in again));
      assert.equal(again.env.COTAL_CAPABILITIES, "artifacts-read,spawn");
      assert.deepEqual(savedFor("session-other").map((r) => r.remote.material.grant), [issued]);
    }
    assert.equal(posts.length, sent, "nothing was asked again");
  });
  await check("a later selection that is neither the saved request nor the approval needs its own approval, also when only `artifacts-read` differs", async () => {
    const first = savedFor("session-other")[0]!.requestId;
    const later = await ask("other", "session-other", narrow);
    assert("pending" in later && later.pending.requestId !== first, "it did not resume an approval that also opens files");
    assert.deepEqual(posts.at(-1)!.selection, narrow);
    assert(savedFor("session-other").some((r) => r.requestId === first && r.remote.material), "the saved approval was retained");
  });
  await check("control: a later selection equal to an approval in version 2 without `artifacts-read` resumes it", async () => {
    assert("pending" in await ask("equal", "session-equal", { ...TEAM, capabilities: ["run", "spawn"] }));
    approve(posts.at(-1)!.requestId, { ...TEAM, v: 2, capabilities: ["spawn"] });
    assert(!("pending" in await ask("equal", "session-equal", { ...TEAM, capabilities: ["run", "spawn"] })));
    const sent = posts.length;
    assert(!("pending" in await ask("equal", "session-equal", { ...TEAM, capabilities: ["spawn"] })));
    assert.equal(posts.length, sent, "nothing was asked again");
  });
  await check("an approval in version 2 narrowed to nothing connects with nothing", async () => {
    assert("pending" in await ask("nothing", "session-nothing", TEAM));
    approve(posts.at(-1)!.requestId, { ...selectionWith([]), v: 2 });
    assert(!("pending" in await ask("nothing", "session-nothing", TEAM)));
    assert.deepEqual(savedFor("session-nothing")[0]!.remote.material.grant.allowSubscribe, []);
  });
  await check("a selection with the full permission and one without a channel stay as they are too", async () => {
    assert("pending" in await ask("full", "session-full", { ...TEAM, capabilities: ["artifacts"] }));
    assert.deepEqual(posts.at(-1)!.selection, { ...TEAM, capabilities: ["artifacts"] });
    assert("pending" in await ask("runner", "session-runner", selectionWith(["run"])));
    assert.deepEqual(posts.at(-1)!.selection, selectionWith(["run"]));
  });
  await check("a plain connect only says that it reads version 2, and takes the channel and files the person picks", async () => {
    assert("pending" in await ask("page", "session-page", undefined, true));
    assert(!("selection" in posts.at(-1)!));
    assert.deepEqual(posts.at(-1)!.selectionVersions, [1, 2]);
    approve(posts.at(-1)!.requestId, TEAM_FILES);
    assert(!("pending" in await ask("page", "session-page", undefined, true)));
    assert.deepEqual(savedFor("session-page")[0]!.remote.material.grant.scope, ["artifacts-read"]);
  });
  await check("a caller that asked for nothing at all does not say that it reads version 2", async () => {
    await baselineRun("bare", "session-bare");
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
  });
  for (const taken of [false, true])
    await check(`a caller's own selection in version 2 is refused before any request, version 2 ${taken ? "" : "not "}advertised`, async () => {
      selectionV2 = taken;
      const before = arrived;
      const direct = await run({ name: `direct_${taken}`, space: SPACE, session: `session-direct-${taken}`, events: true, selection: JSON.stringify(TEAM_FILES) }).catch((e: Error) => ({ ok: false, error: e.message }));
      assert.equal(arrived - before, 0, `the command sent ${arrived - before} request(s)`);
      assert.match(String(direct.error), /version 1/);
      await assert.rejects(ask(`inner_${taken}`, `session-inner-${taken}`, TEAM_FILES), /version 1/);
      assert.equal(arrived - before, 0, `the function sent ${arrived - before} request(s)`);
      // Choosing another space gives up this session's undecided request. A refused selection must not.
      const session = `session-moves-${taken}`;
      assert("pending" in await ask("moves", session, TEAM));
      const saved = savedFor(session), waiting = arrived;
      await assert.rejects(provisionUserApp({ ...target, space: "suggest_other" }, "moves", session, true, TEAM_FILES as never), /version 1/);
      assert.equal(arrived - waiting, 0, `${arrived - waiting} request(s) for the session's request on this space`);
      assert.deepEqual(savedFor(session), saved, "the undecided request stays");
    });
  await check("a saved selection in version 2 is refused and kept, because the saved one is always the caller's", async () => {
    assert("pending" in await ask("stored", "session-stored", TEAM));
    const dir = readdirSync(join(home, "app-identities")).map((entry) => join(home, "app-identities", entry)).find((at) => { try { return savedOf(at).session === "session-stored"; } catch { return false; } })!;
    const good = readFileSync(join(dir, "identity.json"), "utf8"), record = { ...JSON.parse(good), selection: TEAM_FILES };
    delete record.selectionVersions;
    writeFileSync(join(dir, "identity.json"), JSON.stringify(record));
    const before = authenticated;
    await assert.rejects(ask("stored", "session-stored", TEAM), /saved selection/);
    assert.equal(authenticated - before, 0);
    assert.deepEqual(savedOf(dir), record, "the record is kept as it was");
    writeFileSync(join(dir, "identity.json"), good);
    assert("pending" in await ask("stored", "session-stored", TEAM), "control: with the caller's own it goes on");
  });
  await check("the person can approve more than the request named, and the conversation gets exactly that", async () => {
    const more = { v: 2 as const, channels: [{ channel: "other", access: "read" }, { channel: "team", access: "read-post" }], role: null, capabilities: ["artifacts", "spawn"], endpoints: [] as [] };
    const asked = await ask("more", "session-more", TEAM);
    assert("pending" in asked);
    approve(asked.pending.requestId, more);
    const got = await ask("more", "session-more", TEAM);
    assert(!("pending" in got));
    const { grant } = savedFor("session-more")[0]!.remote.material;
    assert.deepEqual(grant, contractGrant(savedFor("session-more")[0]!.remote.material.actor, more));
  });
  await check("a plain connect reads version 2 also where the authority takes no suggestions, and a later bare request says nothing", async () => {
    suggestions = "absent";
    assert("pending" in await ask("nosugg", "session-nosugg", undefined, true));
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), ["label", "requestId", "selectionVersions", "tokenHash", "v"]);
    await baselineRun("nosugg", "session-nosugg-bare");
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
    suggestions = "v1";
  });
  suggestions = "absent";
  await check("a bare request in the session of a pending plain connect is a new request that says nothing", async () => {
    const plainPending = await ask("same", "session-same", undefined, true);
    assert("pending" in plainPending);
    const sent = posts.at(-1)!;
    const again = await ask("same", "session-same", undefined, true);
    assert("pending" in again && again.pending.requestId === plainPending.pending.requestId, "an identical request is replayed");
    assert.deepEqual(posts.at(-1), sent);
    const before = posts.length, calls = methods.length;
    await baselineRun("same", "session-same");
    assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS);
    const made = posts.slice(before);
    assert.deepEqual(made[0], sent, "the pending request is asked for once more, as it was");
    assert.equal(made.length, 2);
    assert.notEqual(made[1]!.requestId, plainPending.pending.requestId);
    assert.deepEqual(methods.slice(calls), ["POST", "POST"], "nothing is withdrawn on the authority: the first approval stays there until it expires");
  });
  await check("a bare request never claims a plain connect that was approved and that nobody claimed", async () => {
    const watched = await provisionUserApp(target, "watched", "session-watched", true, undefined, true, true);
    assert("pending" in watched);
    approve(watched.pending.requestId, TEAM_FILES);
    await provisionUserApp(target, "watched", "session-watched", true, undefined, true, true);
    assert.equal(savedFor("session-watched")[0]!.remote.material.grant.scope[0], "artifacts-read", "the watcher saved the approval");
    const before = posts.length;
    const bare = await baselineRun("watched", "session-watched").catch((e: Error) => ({ ok: false, error: e.message }));
    assert.equal(bare.ok, false, JSON.stringify(bare).slice(0, 300));
    assert.match(String(bare.error), /has a saved approval that it would not resume/);
    assert.equal(posts.length, before, "nothing was requested");
  });
  await check("a replacement that a plain connect asked for is not a bare request's either, pending or approved, and stays the plain connect's own", async () => {
    let checked = 0;
    for (const approved of [false, true]) {
      const session = `session-replaced-${approved}`;
      await connect("before", session, TEAM_FILES, true);
      const plain = await provisionUserApp(target, "after", session, true, undefined, true, true);
      assert("pending" in plain);
      const sent = posts.at(-1)!;
      assert(sent.selectionVersions, "the replacement says that it reads version 2");
      const saved = () => savedFor(session).find((r) => r.requestId === plain.pending.requestId);
      assert(saved()?.replaces, "the request replaces the saved approval");
      if (!approved) {
        const bare = await first("after", session, false);
        assert("pending" in bare && bare.pending.requestId !== plain.pending.requestId, "a bare request is a new one");
        assert.deepEqual(Object.keys(posts.at(-1)!).sort(), BODY_KEYS, "and says nothing");
      } else {
        approve(plain.pending.requestId, TEAM_FILES);
        await provisionUserApp(target, "after", session, true, undefined, true, true);
        assert(saved()?.remote.material, "the watcher saved the approval");
        const before = posts.length;
        await assert.rejects(first("after", session, false), /saved identity with a different suggestion/);
        assert.equal(posts.length, before, "nothing was sent");
        assert.equal(saved()!.state, "creating", "the approved identity was not claimed");
        const claimed = await first("after", session, true);
        assert(!("pending" in claimed) && claimed.env.COTAL_CAPABILITIES === "artifacts-read", "the plain connect claims its own");
        assert.equal(saved()!.state, "ready");
      }
      checked++;
    }
    assert.equal(checked, 2);
  });
  suggestions = "v1";
  assert.equal(assertions, 43);
  console.log(`conversation-suggest-live: ${assertions} checks passed; isolated HTTPS fixture authority and fixture human decision, not hosted acceptance`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
}
