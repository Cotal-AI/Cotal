/** Real broker, stock approval client, fixture HTTPS issuer and stock Auth exchange. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, conversationSelection, epRequestGrantRows, epRequestSubject, eventChannel,
  type ConversationSelection,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { runAgentBearerEntry } from "../../../implementations/auth/src/agent-bearer.js";
import { findManagedActor, revokeManagedActor } from "../../../implementations/auth/src/ledger.js";
import { provisionUserApp } from "../../../implementations/cli/src/lib/app-user-identity.js";
import { chatGateway, restrictedBearers, startChatLabelFixture } from "./_display-label-chat-fixture.js";

if (process.argv[2] === "agent-bearer") {
  assert.ok(await runAgentBearerEntry(process.argv.slice(3)));
  process.exit(0);
}

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--integrated"), "only --integrated is supported");
const counts = { PASS: 0, "EXPECTED-FAIL": 0, SKIP: 0, FAIL: 0 };
const expected = args.length === 0 ? { PASS: 7, "EXPECTED-FAIL": 2, SKIP: 1, FAIL: 0 }
  : { PASS: 10, "EXPECTED-FAIL": 0, SKIP: 0, FAIL: 0 };
type Outcome = Exclude<keyof typeof counts, "FAIL">;
type Fixture = Awaited<ReturnType<typeof startChatLabelFixture>>;
type Gateway = Awaited<ReturnType<typeof chatGateway>>;
const stops: Array<() => Promise<unknown>> = [];
const channelFor = (name: string) => `labels.${name}`;
const channels = ["edit", "omit", "ceiling", "cutoff", "withdrawal", "old", "restricted", "peer"].map(channelFor);
const tag = "status:approved";
const refuse = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const uniform = refuse("label-add: permission-denied (outcome not-executed): You are not authorized to use display labels on that channel.");
const brokerRefusal = (subject: string) => `the call for auth.label-add was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${subject}". The responder may be perfectly healthy. The current credential did not authorize this route, command or target, and the broker does not say which; either no grant covers it, or it was granted after this connection authenticated, which still has its earlier permissions: reconnect and retry (SPEC 13.2)`;
const selection = (channel: string, tags: boolean) => conversationSelection({ channels: [{ channel, access: "read" }],
  ...(tags ? { capabilities: ["tags"] } : {}) });
let fx: Fixture;
let gateway: Gateway;

async function cell(name: string, run: () => Promise<Outcome | void>) {
  try {
    const result = await run() ?? "PASS";
    counts[result]++;
    console.log(`${result} ${name}`);
  } catch (error) {
    counts.FAIL++;
    console.error(`FAIL ${name}:`, error);
  }
}

async function pending(name: string, proposed: ConversationSelection) {
  const { channels, capabilities } = proposed;
  const input = { name, channels, ...(capabilities.length > 0 ? { capabilities } : {}) };
  const before = fx.authority.counts.issues;
  const answer = await gateway.connect(input);
  const [row] = fx.authority.pending(name);
  assert.ok(row, `no approval was requested for ${name}`);
  assert.equal(row.actor, undefined);
  assert.equal(fx.authority.counts.issues, before);
  const { approval, requestId } = row;
  const text = `Permission approval required. This conversation is not connected.\n` +
    `This connection would join space ${JSON.stringify(fx.space)}.\n` +
    `The person must open ${approval.url}, review or edit the permissions, and choose Approve or Deny.\n` +
    `Expires: ${approval.expiresAt}. Only the person's decision in Cotal counts; do not open the decision page or approve on their behalf.\n` +
    `After they approve, retry cotal_connect with name ${JSON.stringify(name)} and approval_id ${JSON.stringify(approval.id)} and the same requested permissions. Do not poll or start another request while waiting.`;
  const body = { v: 1, status: "pending", name, requestId, approval, proposed, message: text, space: fx.space };
  assert.deepEqual(answer, { content: [{ type: "text", text }, { type: "text", text: JSON.stringify(body) }], structuredContent: body });
  assert.deepEqual(row.proposed, proposed);
  return { row, repeat: () => gateway.connect({ ...input, approval_id: approval.id }) };
}

async function issued(name: string, channel: string, tags: boolean) {
  const approved = selection(channel, tags);
  const { row, repeat } = await pending(name, approved);
  fx.decide(row, fx.cli, approved);
  const before = fx.authority.counts.issues;
  const answer = await repeat();
  const seat = gateway.opened.get(name);
  const { actor, lifecycleUid } = row;
  assert.ok(seat && actor && lifecycleUid, JSON.stringify(answer));
  assert.match(actor, /^pa_[a-z2-7]{26}$/);
  assert.equal(row.state, "issued");
  assert.equal(fx.authority.counts.issues, before + 1);
  const grant = { scope: tags ? ["tags"] : [], role: null, allowSubscribe: [channel],
    allowPublish: [eventChannel({ owner: fx.owner, actor })], subscribe: [], endpoints: [] };
  assert.deepEqual(row.material?.grant, grant);
  assert.equal(row.material?.requestId, row.requestId);
  assert.equal(row.material?.space, fx.space);
  assert.deepEqual(row.material?.approval, { id: row.approval.id, decidedAt: row.decidedAt, approved });
  const ledger = findManagedActor(fx.stateDir, fx.owner, actor);
  assert.ok(ledger);
  assert.deepEqual({ owner: ledger.owner, actor: ledger.actor, lifecycleUid: ledger.lifecycleUid, parent: ledger.parent,
    scope: ledger.scope, read: ledger.allowSubscribe, post: ledger.allowPublish, custody: ledger.custody, tokenHash: ledger.tokenHash },
  { owner: fx.owner, actor, lifecycleUid, parent: `${fx.owner}.cli`, scope: grant.scope, read: grant.allowSubscribe,
    post: grant.allowPublish, custody: { kind: "foreground" }, tokenHash: row.tokenHash });
  const caller = await seat.agent.ep.listingCaller();
  assert.ok(caller);
  assert.deepEqual({ owner: caller.owner, actor: caller.actor, uid: caller.uid }, { owner: fx.owner, actor, uid: lifecycleUid });
  assert.equal(answer.isError, undefined);
  assert.ok(Array.isArray(answer.content) && answer.content.length === 1 && answer.content[0]?.type === "text");
  assert.match(String(answer.content[0].text), new RegExp(`^Connected as ${name}\\.\\nconnection_id: ${name}\\n`));
  assert.equal(await fx.audit(channel), undefined);
  return { seat, caller, grant, row, answer, repeat };
}

async function positive(chat: Awaited<ReturnType<typeof issued>>, channel: string): Promise<Outcome> {
  const { seat, caller } = chat;
  const reply = await seat.tags(channel, tag);
  if (isDeepStrictEqual(reply, uniform)) {
    assert.equal(findManagedActor(fx.stateDir, fx.owner, caller.actor)?.originalDelegation, undefined);
    assert.equal(await fx.audit(channel), undefined);
    return "EXPECTED-FAIL";
  }
  const data = { channel, labelVersion: 1, status: "stored" };
  const text = JSON.stringify(data);
  assert.deepEqual(reply, { content: [{ type: "text", text }, { type: "text", text }], structuredContent: data });
  assert.deepEqual(await fx.audit(channel), { kind: "channel-display-labels", v: 1, space: fx.space, channel, version: 1, labels: [tag],
    audit: { operation: "add", tag, principal: { kind: "agent", ...caller } } });
  return "PASS";
}

async function noTags(chat: Awaited<ReturnType<typeof issued>>, channel: string) {
  const { seat, caller } = chat;
  const reply = await seat.invoke(channel, tag);
  const text = Array.isArray(reply.content) ? reply.content[0]?.text : undefined;
  assert.ok(typeof text === "string");
  const subject = /publishing to "([^"]+)"/.exec(text)?.[1];
  assert.ok(subject, text);
  assert.equal(subject, epRequestSubject(fx.space, { route: { mode: "one" }, endpoint: AUTH_ENDPOINT, caller, command: "label-add", nonce: subject.split(".").at(-1)! }));
  assert.deepEqual(reply, refuse(`Couldn't invoke auth.label-add: permission-denied (outcome not-executed): ${brokerRefusal(subject)}`));
  assert.equal(await fx.audit(channel), undefined);
}

async function blockedIssue(name: string, channel: string, missing: "tags" | "read", withdrawAfterDecision = false) {
  const approved = selection(channel, true);
  const { row, repeat } = await pending(name, approved);
  const scope = missing === "tags" ? [] : ["tags"];
  const read = missing === "read" ? channels.filter(item => item !== channel) : channels;
  const setCeiling = () => fx.grant("cli", scope, read, fx.cli.lifecycleUid);
  try {
    fx.decide(row, withdrawAfterDecision ? fx.cli : setCeiling(), approved);
    if (withdrawAfterDecision) setCeiling();
    const before = fx.authority.counts.issues;
    const expectedItem = missing === "tags" ? 'capability "tags"' : `channel ${JSON.stringify(channel)} (read)`;
    assert.deepEqual(await repeat(), refuse(`cotal_connect failed for ${JSON.stringify(name)}: the selection exceeds your own access: ${expectedItem}; no identity was issued`));
    assert.equal(fx.authority.counts.issues, before);
    const attempt = fx.attempts.get(row.requestId);
    assert.ok(attempt);
    assert.equal(findManagedActor(fx.stateDir, fx.owner, attempt.actor), undefined);
    assert.equal(gateway.opened.has(name), false);
    assert.equal(await fx.audit(channel), undefined);
  } finally { fx.grant("cli", ["tags"], channels, fx.cli.lifecycleUid); }
}

async function withdrawal(chat: Awaited<ReturnType<typeof issued>>, channel: string, outcome: Outcome): Promise<Outcome> {
  const { seat, caller } = chat;
  const original = seat.agent.ep.nativeConnections();
  assert.equal(original.length, 1);
  const record = await fx.audit(channel);
  const phases = [
    ["parent-removed", () => fx.grant("cli", [], channels, fx.cli.lifecycleUid)],
    ["parent-regranted", () => fx.grant("cli", ["tags"], channels, fx.cli.lifecycleUid)],
    ["leaf-removed", () => assert.equal(revokeManagedActor(fx.stateDir, fx.owner, caller.actor), true)],
  ] as const;
  for (const [phase, change] of phases) {
    change();
    assert.deepEqual(await seat.tags(channel, `status:${phase}`), uniform);
    assert.deepEqual(await fx.audit(channel), record);
    assert.deepEqual(seat.agent.ep.nativeConnections(), original);
  }
  return outcome === "PASS" ? "PASS" : "SKIP";
}

async function oldRetry() {
  const channel = channelFor("old");
  const chat = await issued("old", channel, false);
  const { caller, grant, row, seat } = chat;
  const before = fx.authority.counts.issues;
  const beforeResumes = fx.authority.counts.resumeProbes;
  const original = findManagedActor(fx.stateDir, fx.owner, caller.actor);
  const repeated = await chat.repeat();
  const withoutSnapshotTime = (reply: typeof repeated) => ({ ...reply,
    content: (reply.content as Array<{ type: string; text: string }>).map(part => ({ ...part,
      text: part.text.replace(/snapshot @ \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/, "snapshot @ {time}"),
    })) });
  assert.deepEqual(withoutSnapshotTime(repeated), withoutSnapshotTime(chat.answer));
  assert.equal(gateway.opened.get("old"), seat);
  assert.equal(fx.authority.counts.issues, before);
  assert.equal(fx.authority.counts.resumeProbes, beforeResumes + 1);
  assert.deepEqual(row.material?.grant, grant);
  assert.deepEqual(await fx.postRequest(fx.space, { v: 1, requestId: row.requestId, tokenHash: row.tokenHash, label: row.label, selection: row.proposed }),
    { status: 200, body: row.material });
  assert.deepEqual(await fx.postRequest(fx.space, { v: 1, requestId: row.requestId, tokenHash: row.tokenHash,
    label: row.label, selection: selection(channel, true) }), { status: 409, body: { error: "requestId reused with a different request" } });
  const proof = { owner: fx.owner, actor: caller.actor, actorToken: gateway.credentials.get("old") };
  assert.ok(proof.actorToken);
  await assert.rejects(provisionUserApp(fx.target, "old", "fixture-old", true, selection(channel, true)), {
    name: "ConversationRefusal", message: "The name is in use, and the earlier conversation still holds it.",
  });
  assert.equal(fx.authority.counts.issues, before);
  for (const scope of [[], ["tags"]]) {
    const asked = { ...proof, conversationResume: { v: 1, lifecycleUid: caller.uid, grant: { ...grant, scope } } };
    assert.deepEqual(await fx.callAuth("/exchange", asked, { "cotal-conversation-resume": "1" }), {
      status: scope.length ? 401 : 200, body: { v: 1, lifecycleUid: caller.uid, status: scope.length ? "refused" : "resumed" },
    });
  }
  assert.deepEqual(findManagedActor(fx.stateDir, fx.owner, caller.actor), original);
  await noTags(chat, channel);
}

async function olderPeer() {
  const channel = channelFor("peer");
  const old = await chatGateway(fx, stops, false);
  const required = selection(channel, true);
  const schema = (await old.client.listTools()).tools.find(tool => tool.name === "cotal_connect")?.inputSchema.properties?.capabilities;
  assert.deepEqual((schema as { items?: { enum?: string[] } })?.items?.enum, ["spawn", "run", "artifacts"]);
  const before = { ...fx.authority.counts };
  const denied = await old.connect({ name: "old_gateway", channels: required.channels, capabilities: ["tags"] });
  assert.equal(denied.isError, true);
  assert.equal(old.opened.size, 0);
  assert.deepEqual(fx.authority.counts, before);
  await assert.rejects(provisionUserApp(fx.oldTarget, "peer", "older-issuer", true, required), {
    message: "the selected mesh does not advertise display labels for conversation approval; no identity was requested",
  });
  assert.deepEqual(fx.authority.counts, before);
  const request = { v: 1, requestId: randomBytes(24).toString("base64url"), tokenHash: randomBytes(32).toString("hex"), label: "peer", selection: required };
  assert.deepEqual(await fx.postRequest(fx.oldTarget.space, request), { status: 400, body: { error: "unsupported capability" } });
  assert.equal(fx.authority.requests.has(request.requestId), false);
  assert.equal(fx.authority.counts.issues, before.issues);
  assert.equal(await fx.audit(channel), undefined);
}

async function labelReach(chat: Awaited<ReturnType<typeof issued>>, control: Awaited<ReturnType<typeof issued>>, channel: string) {
  const { caller } = chat;
  const before = await fx.audit(channel);
  const issued = (await fx.evidence(caller)).permissions;
  const baseline = (await fx.evidence(control.caller)).permissions;
  const normalize = (subject: string, principal: typeof caller) =>
    subject.replaceAll(principal.actor, "{actor}").replaceAll(principal.uid, "{uid}").replaceAll(principal.generation, "{generation}");
  const requests = (permissions: typeof issued, principal: typeof caller) => {
    const allow = permissions.publish.allow;
    assert.equal(allow.mode, "patterns");
    return allow.patterns.filter(subject => subject.startsWith(`cotal.${fx.space}.ep.`))
      .map(subject => normalize(subject, principal));
  };
  const existing = new Set(requests(baseline, control.caller));
  const allowed = requests(issued, caller).filter(subject => !existing.has(subject)).sort();
  const labels = ["describe", ...Object.values(DISPLAY_LABEL_COMMANDS)].flatMap(command =>
    epRequestGrantRows(fx.space, { endpoint: AUTH_ENDPOINT, command }, caller))
    .map(subject => normalize(subject, caller)).sort();
  assert.deepEqual(allowed, labels);
  const taggedRequests = new Set(requests(issued, caller));
  assert.ok([...existing].every(subject => taggedRequests.has(subject)));
  const pub = issued.publish.allow;
  assert.equal(pub.mode, "patterns");
  for (const subject of pub.patterns) {
    assert.ok(!subject.startsWith("$SYS.") && !subject.startsWith(`cotal.${fx.space}.epj.`) && subject !== ">", subject);
  }
  assert.deepEqual(chat.grant.endpoints, []);
  assert.deepEqual(chat.grant.scope, ["tags"]);
  assert.deepEqual(issued.subscribe.allow.mode, baseline.subscribe.allow.mode);
  assert.deepEqual(issued.publish.deny, baseline.publish.deny);
  assert.deepEqual(await fx.audit(channel), before);
}

try {
  fx = await startChatLabelFixture(channels, stops);
  gateway = await chatGateway(fx, stops, true);
  const edit = await issued("edit", channelFor("edit"), true);
  await cell("1 approved conversation edits through its own connector and owns the audit", () => positive(edit, channelFor("edit")));
  const omit = await issued("omit", channelFor("omit"), false);
  await cell("2 omission defaults off and cannot edit", async () => {
    await noTags(omit, channelFor("omit"));
    const name = "human_denied";
    const { row, repeat } = await pending(name, selection(channelFor("omit"), true));
    fx.decide(row, fx.cli, "deny");
    const before = fx.authority.counts.issues;
    assert.deepEqual(await repeat(), refuse(`cotal_connect failed for ${JSON.stringify(name)}: the person denied this connection; no identity was issued`));
    assert.equal(fx.authority.counts.issues, before);
    assert.equal(fx.attempts.has(row.requestId), false);
    assert.equal(await fx.audit(channelFor("omit")), undefined);
  });
  await cell("3 no tags or no selected read on the CLI ceiling refuses issuance", async () => {
    await blockedIssue("no_tags", channelFor("ceiling"), "tags");
    await blockedIssue("no_read", channelFor("ceiling"), "read");
  });
  await cell("4 tags withdrawn after approval prevent issuance", () => blockedIssue("cutoff", channelFor("cutoff"), "tags", true));
  const retained = await issued("withdrawal", channelFor("withdrawal"), true);
  let preChange: Outcome = "SKIP";
  await cell("5a retained conversation can edit before any withdrawal", async () => preChange = await positive(retained, channelFor("withdrawal")));
  await cell("5b parent removal/regrant and own withdrawal prevent further edits", () => withdrawal(retained, channelFor("withdrawal"), preChange));
  await cell("6 old approval, retry and exact resume never gain tags", oldRetry);
  await cell("7 bare chat and dashboard view cannot publish label requests", async () => {
    await restrictedBearers(fx, channelFor("restricted"));
    assert.equal(await fx.audit(channelFor("restricted")), undefined);
  });
  await cell("8 older gateway does not offer tags; older issuer refuses it without a grant", olderPeer);
  await cell("9 tags adds only label requests and scoped discovery", () => labelReach(edit, omit, channelFor("edit")));
} finally {
  for (const stop of stops.reverse()) await stop().catch(error => { counts.FAIL++; console.error("FAIL cleanup:", error.message); });
}

console.log(`CONNECTED CHAT DISPLAY LABELS: ${JSON.stringify(counts)}`);
emitSentinel({ passed: counts.PASS, failed: counts.FAIL });
assert.deepEqual(counts, expected);
