import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { cpSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
// USER_HOME_CALLER_SELECTED: this writes sessions only into the home its caller passes, and its caller chooses the HOME of each child it starts.
import { loadIdpSession, saveIdpSession } from "../src/login.js";
import type { ApprovalAuthority } from "./_approval-authority.js";

type Native = "claude" | "codex";
type Shutdown = NodeJS.Signals | "stdin";
type Reply = { text: string; error: boolean };
type Gateway = { child: ChildProcess; call(name: string, args: Record<string, unknown>): Promise<Reply> };
interface Observation {
  home: string;
  space: string;
  foreign: string;
  openSpace: string;
  deviceHome: string;
  sessions: Map<string, string>;
  gateway(names: string[], userHome: string, native: Native, cli?: string[]): Promise<Gateway>;
  withCorruptRecord(enabled: boolean): void;
  withChangedPins(enabled: boolean): void;
  revoke(actor: string): void;
  stopped(child: ChildProcess, signal?: Shutdown): Promise<void>;
  record(session: string): { state: string; requestId: string; proof?: unknown; remote: { material?: { actor: string; lifecycleUid: string } } } | undefined;
  granted(actor: string): Promise<boolean>;
  pendingOf(text: string): { requestId: string } | undefined;
  authority: ApprovalAuthority;
  idpUrl: string;
  signOut(local?: boolean): Promise<string>;
  renewal?: {
    owner: string;
    mode: string;
    spawn(owner: string, parent: string, uid: string): Promise<void>;
    status(): { connected: boolean; connectionIssue?: string } | undefined;
    until(test: () => boolean | Promise<boolean>, message: string, ms?: number): Promise<void>;
  };
}

const channels = [{ channel: "team.>", access: "read-post" }];
const permissions = { channels, role: "default", capabilities: ["spawn", "run"] };
const cases = [
  { label: "identical after kill", signal: "SIGKILL", next: permissions, resumes: true },
  { label: "identical after clean exit", next: permissions, resumes: true },
  { label: "role omitted", next: { channels, capabilities: permissions.capabilities } },
  { label: "fewer permissions", next: { channels, role: permissions.role, capabilities: ["run"] } },
  { label: "more permissions", next: { ...permissions, channels: [...channels, { channel: "other", access: "read" }] } },
  { label: "changed name", next: permissions, rename: true },
  { label: "changed space", next: {}, move: true, newRequest: true },
  { label: "no permissions passed", next: {}, resumes: true },
  { label: "person approved less than was proposed", next: {}, approvedLess: true, resumes: true },
  { label: "exact approved selection instead of original proposal", next: { capabilities: ["run"] }, approvedLess: true, resumes: true },
  { label: "explicit empty selection", next: { channels: [], capabilities: [] } },
  { label: "expired sign-in", expired: true, next: permissions },
  { label: "cached sign-in expiry passed before the request", staleExpiry: true, next: permissions, resumes: true },
  { label: "sign-in arrives while the request is pending", lateSignIn: true, next: permissions, resumes: true },
  { label: "sign-in arrives after the person approved", lateSignIn: true, approvedFirst: true, next: permissions },
  { label: "different native session", fork: true, next: permissions },
  { label: "local mesh when saved space loses resume", unavailable: "resume", open: true, next: {} },
  { label: "local mesh with expired sign-in and corrupt unrelated record", unavailable: "discovery", open: true, expired: true, corrupt: true, next: {} },
  { label: "another signed-in space when saved space loses resume", unavailable: "resume", move: true, newRequest: true, next: {} },
  { label: "another signed-in space when saved authority is unreachable", unavailable: "discovery", move: true, newRequest: true, next: {} },
  { label: "saved space changed its event policy", unavailable: "policy", replace: true, next: { capabilities: ["run"] } },
  { label: "another signed-in space after saved policy changed", unavailable: "policy", move: true, newRequest: true, next: {} },
  { label: "another signed-in space after saved pins changed", unavailable: "pins", move: true, newRequest: true, next: {} },
  { label: "changed request on the saved space after policy changed", unavailable: "policy", replace: true, next: { capabilities: ["run"] } },
  { label: "changed request on the saved space after resume was withdrawn", unavailable: "resume", replace: true, next: { capabilities: ["run"] } },
  { label: "exact request while the resume exchange is unavailable", unavailable: "exchange", next: {} },
  { label: "changed request while the resume exchange keeps failing", unavailable: "exchange", replace: true, next: { capabilities: ["run"] } },
  { label: "move after revocation of the saved approval", move: true, revoked: true, next: {} },
] as const;
const connectionId = (reply: Reply) => /^connection_id: (\S+)$/m.exec(reply.text)?.[1];
const modelReply = (reply: Reply) => reply.text.split("\n").filter((line) => !line.startsWith('{"v":1,"status":"pending"')).slice(0, 8);
const build = [process.execPath, fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url))];

interface RestartCase {
  label: string; signal?: NodeJS.Signals; next: object; expired?: boolean; fork?: boolean;
  rename?: boolean; move?: boolean; approvedLess?: boolean; resumes?: boolean; open?: boolean;
  unavailable?: "resume" | "discovery" | "policy" | "pins" | "exchange"; corrupt?: boolean; newRequest?: boolean; proofless?: boolean;
  replace?: boolean; revoked?: boolean; staleExpiry?: boolean; lateSignIn?: boolean; approvedFirst?: boolean;
}

function bindFixtureSession(o: Observation, id: string): void {
  const path = join(o.home, `${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "user", uuid: `before-${id}`, message: { role: "user", content: "before approval" }, timestamp: new Date().toISOString() }) + "\n");
  o.sessions.set(id, path);
}

async function observeRenewal(o: Observation, native: Native, signal: Shutdown, release?: string): Promise<number> {
  const child = o.renewal!, name = "renewal_parent", session = `renewal-${native}`;
  const { authority, space } = o;
  const { childRenewals, counts } = authority;
  const req = { name, space, ...permissions };
  const cli = release ? [release] : build;
  const sweep = release ? observeReleaseSweep(o.home, release) : undefined;
  bindFixtureSession(o, session);
  const first = await o.gateway([session], o.deviceHome, native, sweep?.argv ?? cli);
  const asked = o.pendingOf((await first.call("cotal_connect", req)).text);
  assert(asked);
  authority.decide(asked.requestId, { approve: authority.requests.get(asked.requestId)!.proposed! });
  const opened = await first.call("cotal_connect", req);
  const granted = o.record(session)?.remote.material;
  const oldId = connectionId(opened);
  assert(granted && oldId, opened.text);
  const proofBeforeExit = !!o.record(session)?.proof;
  if (!process.env.NATIVE_RESTART_CLAUDE_PLUGIN) await sweep?.finished();
  await child.spawn(child.owner, granted.actor, granted.lifecycleUid);
  await child.until(() => !!child.status()?.connected && childRenewals.issued >= 1, "the Manager child did not connect");
  const replacement = child.mode === "mismatch";
  const revoked = child.mode === "revoke";
  const fixed = !release || process.env.NATIVE_RESTART_EXPECT_FIXED === "1";
  if (sweep && process.env.NATIVE_RESTART_UPGRADE_CLI) sweep.upgrade(process.env.NATIVE_RESTART_UPGRADE_CLI);
  const installed = process.env.NATIVE_RESTART_CLAUDE_PLUGIN, newPlugin = process.env.NATIVE_RESTART_UPGRADE_PLUGIN;
  if (installed && newPlugin) {
    cpSync(dirname(newPlugin), dirname(installed), { recursive: true });
    assert(!(await first.call("cotal_connection_status", { connection_id: oldId })).error, "replacing files must not disconnect the running plugin");
    assert(await o.granted(granted.actor));
  }
  await o.stopped(first.child, signal);
  const savedOnExit = o.record(session)?.requestId === asked.requestId;
  const grantOnExit = await o.granted(granted.actor);
  const deletesOnExit = counts.deletes;
  const before = childRenewals.issued;
  await child.until(() => childRenewals.issued > before || !!childRenewals.refused, "no child renewal while the conversation was away");
  const whileAway = childRenewals.refused ?? "issued";
  if (child.mode === "logout") {
    assert(!proofBeforeExit && savedOnExit && grantOnExit && whileAway === "issued", "the proofless approval and child must survive before sign-out");
    const result = await o.signOut();
    assert(!result.includes("unconfirmedConversations"), result);
    assert(!await o.granted(granted.actor), "sign-out must remove the original proofless grant");
    assert(!o.record(session), "confirmed sign-out must remove the saved record");
    await child.until(() => !!childRenewals.refused, "the exchange did not refuse the child's next renewal after sign-out");
    console.log(JSON.stringify({ native, proofBeforeExit, retiredOnSignOut: true, childRenewalRefused: true }));
    return 1;
  }
  const second = await o.gateway([session], o.deviceHome, native,
    process.env.NATIVE_RESTART_COMPARISON_CLI ? [process.env.NATIVE_RESTART_COMPARISON_CLI] : sweep?.argv ?? cli);
  if (fixed && replacement) {
    const probes = counts.resumeProbes, requests = authority.requests.size;
    authority.availability.resumeReply = { status: 503 };
    try {
      const failedResume = await second.call("cotal_connect", { name, space });
      assert(failedResume.error && failedResume.text.includes("HTTP 503"), failedResume.text);
      assert.equal(counts.resumeProbes, probes + 1);
      assert.equal(authority.requests.size, requests);
      assert.equal(counts.deletes, deletesOnExit);
      assert.equal(o.record(session)?.requestId, asked.requestId);
      assert(await o.granted(granted.actor));
      const before = childRenewals.issued;
      await child.until(() => childRenewals.issued > before && !!child.status()?.connected && !childRenewals.refused,
        "the child did not renew during the resume exchange outage");
    } finally { delete authority.availability.resumeReply; }
  }
  const probes = counts.resumeProbes;
  const reply = await second.call("cotal_connect", replacement ? { name, space, channels, capabilities: permissions.capabilities } : req);
  const id = connectionId(reply);
  const result = id ? "connected" : o.pendingOf(reply.text) ? "pending" : "refused";
  console.log(JSON.stringify({ native, signal, proofBeforeExit, savedOnExit, grantOnExit, deletesOnExit,
    whileAway, reconnect: result, reply: modelReply(reply).slice(0, 3), probes: counts.resumeProbes - probes,
    originalGrantAfterReconnect: await o.granted(granted.actor) }));
  if (fixed && replacement) {
    assert(reply.error && !o.pendingOf(reply.text) && !id && reply.text.includes("The name is in use, and the earlier conversation still holds it."), reply.text);
    assert.equal(counts.deletes, deletesOnExit);
    assert(await o.granted(granted.actor));
    const resumed = await second.call("cotal_connect", { name, space });
    assert(connectionId(resumed), resumed.text);
    assert.equal(o.record(session)?.remote.material?.lifecycleUid, granted.lifecycleUid);
    const renewed = childRenewals.issued;
    await child.until(() => childRenewals.issued > renewed && !!child.status()?.connected && !childRenewals.refused,
      "the child did not renew after the held-name refusal and proof resume");
    return 1;
  }
  if (fixed && !proofBeforeExit) {
    assert(reply.error && !id && !o.pendingOf(reply.text) && reply.text.includes("has no resume proof. Connect with another name"), reply.text);
    assert(savedOnExit && grantOnExit && whileAway === "issued" && await o.granted(granted.actor));
    const login = loadIdpSession(o.home, o.idpUrl)!;
    await o.signOut(true);
    assert(!loadIdpSession(o.home, o.idpUrl) && await o.granted(granted.actor) && !!o.record(session),
      "sign-out with --local leaves saved conversations at their space authorities");
    saveIdpSession(o.home, o.idpUrl, login);
    await o.signOut();
    assert(!await o.granted(granted.actor));
  }
  if (id) {
    assert.notEqual(id, oldId);
    assert.equal(o.record(session)?.remote.material?.lifecycleUid, granted.lifecycleUid);
    const before = childRenewals.issued;
    await child.until(() => childRenewals.issued > before && !!child.status()?.connected, "the same child did not renew after reconnect");
    if (revoked) o.revoke(granted.actor);
    else {
      const departed = await second.call("cotal_disconnect", { connection_id: id });
      assert(!departed.error, departed.text);
    }
  }
  assert(!await o.granted(granted.actor), "retirement/revoke must remove the original grant");
  await child.until(() => !!childRenewals.refused, "the exchange did not refuse the child's next renewal");
  await child.until(() => fixed ? /spawner .*is no longer granted/.test(child.status()?.connectionIssue ?? "") : !!child.status()?.connectionIssue,
    "the child did not report the outage in its own state", 45_000);
  console.log(JSON.stringify({ childExchangeRefusal: childRenewals.refused, child: child.status() }));
  if (fixed && proofBeforeExit) {
    assert(savedOnExit && grantOnExit && whileAway === "issued" && id, reply.text);
    assert.match(child.status()?.connectionIssue ?? "", /spawner .*is no longer granted/);
  }
  return 1;
}

function observeReleaseSweep(home: string, cli: string) {
  const marker = join(home, "reap-finished"), wrapper = join(home, "observe-reap.sh"), target = join(home, "active-cli");
  // Preserve the CLI's parent for provision. Only the background reap needs its completion marked.
  writeFileSync(target, `${cli}\n`);
  writeFileSync(wrapper, `marker=$1\nread -r cli < "$2"\nshift 2\nif [ "$1 $2" = "app-identity reap" ]; then\n  "$cli" "$@"\n  result=$?\n  touch "$marker"\n  exit "$result"\nfi\nexec "$cli" "$@"\n`);
  return { argv: ["sh", wrapper, marker, target], upgrade(next: string) {
    writeFileSync(`${target}.next`, `${next}\n`);
    renameSync(`${target}.next`, target);
  }, async finished() {
    const deadline = Date.now() + 60_000;
    while (!existsSync(marker) && Date.now() < deadline) await wait(50);
    assert(existsSync(marker), "the released CLI's background orphan sweep finished before restart");
  } };
}

async function checkChangeAccess(g: Gateway, name: string, space: string, o: Observation, target = space): Promise<void> {
  const resumed = await g.call("cotal_connect", { name, space });
  const id = connectionId(resumed);
  assert(id, resumed.text);
  const departed = await g.call("cotal_disconnect", { connection_id: id });
  assert(!departed.error, departed.text);
  const changed = await g.call("cotal_connect", { name: target === space ? `${name}_new` : name, space: target, ...(target === space ? { capabilities: ["run"] } : {}) });
  const pending = o.pendingOf(changed.text);
  assert(pending && o.authority.requests.get(pending.requestId)?.space === target, changed.text);
}

async function checkRevokedMove(g: Gateway, name: string, o: Observation): Promise<void> {
  const retry = await g.call("cotal_connect", { name, space: o.space });
  assert(o.pendingOf(retry.text) && retry.text.includes("authority did not accept the saved approval"), retry.text);
  const moved = await g.call("cotal_connect", { name, space: o.foreign });
  const request = o.pendingOf(moved.text);
  assert(request && o.authority.requests.get(request.requestId)?.space === o.foreign, moved.text);
}

function checkRestartReply(o: Observation, test: RestartCase, reply: Reply, id: string | undefined, oldId: string, live: boolean): void {
  if (test.open) {
    assert(id && id !== oldId && live && reply.text.includes(o.openSpace), reply.text);
  } else if (test.resumes) {
    assert(id && id !== oldId && live, reply.text);
    if (test.approvedLess) {
      assert.match(reply.text, /may join none/);
      assert.doesNotMatch(reply.text, /#team\.>/);
      assert.match(reply.text, /• capabilities: run$/m);
      assert.doesNotMatch(reply.text, /• display: .*\/default$/m);
    }
  } else {
    assert(reply.error && !o.pendingOf(reply.text), reply.text);
    const reason = test.expired ? "Sign in again" : test.unavailable === "policy" ? "changed its event policy"
      : test.unavailable === "exchange" ? "HTTP 503"
      : test.label === "explicit empty selection" ? "an explicit empty selection selects no permissions" : "This request differs from the saved approval.";
    assert(reply.text.includes(reason), reply.text);
    if (test.unavailable === "exchange") assert(reply.text.includes("use a new conversation") && !reply.text.includes("call `cotal_disconnect`"), reply.text);
    if (test.rename) assert(reply.text.includes("call `cotal_disconnect` with the returned connection ID"), reply.text);
  }
}

async function observe(o: Observation, native: Native, test: RestartCase, index: number, previousCli = build, release?: string): Promise<void> {
  const { authority, space } = o;
  const session = `restart-${native}-${index}`;
  const name = `restart_${native}_${index}`;
  const fork = test.fork ? `${session}-fork` : session;
  for (const id of new Set([session, fork])) bindFixtureSession(o, id);
  const request = { name, space, ...permissions };
  const originalLogin = loadIdpSession(o.home, o.idpUrl)!;
  if (test.proofless || test.lateSignIn) saveIdpSession(o.home, o.idpUrl, { token: originalLogin.token, expiresAt: originalLogin.expiresAt });
  if (test.staleExpiry) saveIdpSession(o.home, o.idpUrl, { ...originalLogin, expiresAt: 1 });
  const sweep = release ? observeReleaseSweep(o.home, previousCli[0]!) : undefined;
  const first = await o.gateway([session], o.deviceHome, native, sweep?.argv ?? previousCli);
  const asked = await first.call("cotal_connect", request);
  let pending = o.pendingOf(asked.text);
  assert(pending && !asked.error, asked.text);
  if (test.lateSignIn && test.approvedFirst) {
    // The person's decision stands: a request they already approved is never replaced.
    saveIdpSession(o.home, o.idpUrl, originalLogin);
    authority.decide(pending.requestId, { approve: authority.requests.get(pending.requestId)!.proposed! });
    const kept = await first.call("cotal_connect", request);
    const id = connectionId(kept), saved = o.record(session);
    assert(id && saved?.requestId === pending.requestId && !saved.proof && !o.pendingOf(kept.text), kept.text);
    assert(!(await first.call("cotal_disconnect", { connection_id: id })).error);
    await o.stopped(first.child);
    return;
  }
  if (test.lateSignIn) {
    assert(asked.text.includes("will not survive a restart") && /Sign in .*on this computer again/.test(asked.text) && !o.record(session)?.proof, asked.text);
    saveIdpSession(o.home, o.idpUrl, originalLogin);
    const again = await first.call("cotal_connect", request);
    const replaced = o.pendingOf(again.text);
    assert(replaced && replaced.requestId !== pending.requestId && !again.error, again.text);
    assert(again.text.includes("the pending request was replaced") && !again.text.includes("will not survive a restart") && !!o.record(session)?.proof, again.text);
    pending = replaced;
  } else if (!release && !test.proofless) assert(!asked.text.includes("will not survive a restart"), asked.text);
  const proposal = authority.requests.get(pending.requestId)?.proposed;
  assert(proposal);
  authority.decide(pending.requestId, { approve: test.approvedLess ? { ...proposal, channels: [], role: null, capabilities: ["run"] } : proposal });
  const opened = await first.call("cotal_connect", request);
  const oldId = connectionId(opened), before = o.record(session);
  assert(before?.remote.material && oldId, opened.text);
  const { actor } = before.remote.material;
  assert(await o.granted(actor), opened.text);
  if (release) {
    assert.equal(!!before.proof, release !== "0.180.0" && !test.proofless, "the released CLI wrote the expected approval record");
    await sweep?.finished();
  }
  await o.stopped(first.child, test.signal);
  const savedAfterExit = o.record(session)?.requestId === before.requestId;
  if (test.proofless) saveIdpSession(o.home, o.idpUrl, originalLogin);
  const login = loadIdpSession(o.home, o.idpUrl)!;
  // A passed cached expiry only makes the client ask. The provider's refusal is what ends a sign-in.
  if (test.expired) { saveIdpSession(o.home, o.idpUrl, { ...login, expiresAt: 1 }); authority.availability.humanSession = false; }
  if (test.unavailable === "resume") authority.availability.resume = false;
  if (test.unavailable === "discovery") authority.availability.unavailableSpace = space;
  if (test.unavailable === "policy") authority.availability.withheldSpace = space;
  if (test.unavailable === "exchange") authority.availability.resumeReply = { status: 503 };
  if (test.revoked) o.revoke(actor);
  if (test.unavailable === "pins") o.withChangedPins(true);
  if (test.corrupt) o.withCorruptRecord(true);
  try {
    const comparison = process.env.NATIVE_RESTART_COMPARISON_CLI;
    const second = await o.gateway([fork], o.deviceHome, native, comparison ? [comparison] : build);
    const requests = authority.requests.size, probes = authority.counts.resumeProbes;
    const previous = await second.call("cotal_connection_status", { connection_id: oldId });
    if (test.replace && test.unavailable === "exchange") {
      const exact = await second.call("cotal_connect", { name, space });
      assert(exact.error && !o.pendingOf(exact.text) && await o.granted(actor), exact.text);
      assert(exact.text.includes("HTTP 503") && exact.text.includes("Wait before trying again"), exact.text);
      assert.equal(o.record(session)?.requestId, before.requestId);
    }
    const reply = await second.call("cotal_connect", { name: test.rename ? `${name}_new` : name, space: test.open ? o.openSpace : test.move ? o.foreign : space, ...test.next });
    const id = connectionId(reply);
    const saved = o.record(session);
    const retained = await o.granted(actor);
    const live = id ? !(await second.call("cotal_connection_status", { connection_id: id })).error : false;
    console.log(JSON.stringify({
      native, case: test.label, stale: previous.text, reply: modelReply(reply),
      status: id ? "connected" : o.pendingOf(reply.text) ? "pending" : "refused",
      live, originalSavedOnExit: savedAfterExit, originalSavedAfterCall: saved?.requestId === before.requestId,
      originalGrantRetained: retained, proofBeforeExit: !!before.proof,
    }));
    assert(previous.error && previous.text.startsWith("CONNECTION_REQUIRED"), previous.text);
    if (release) {
      if (release === "0.180.0" && test.signal === "SIGTERM") {
        assert(!savedAfterExit && o.pendingOf(reply.text) && !retained && !id, reply.text);
        assert.equal(authority.requests.size, requests + 1, "a clean exit starts exactly one ordinary approval");
      } else if (!before.proof && !comparison) {
        const refusal = "This conversation's earlier approval still holds the name and has no resume proof. Connect with another name to request new approval. To end the earlier grant, run `cotal logout` or ask the space operator to revoke the identity.";
        assert(savedAfterExit && retained && !id && reply.error && !o.pendingOf(reply.text), reply.text);
        assert.equal(reply.text, `cotal_connect failed for "${name}": ${refusal}`);
        assert.equal(saved?.requestId, before.requestId);
        assert.deepEqual(saved?.remote.material, before.remote.material);
        assert.equal(authority.requests.size, requests);
      } else {
        assert(savedAfterExit && id && id !== oldId && live && retained && saved?.requestId === before.requestId, reply.text);
        assert.deepEqual(saved.remote.material, before.remote.material);
        assert.equal(authority.requests.size, requests);
      }
    } else if (test.replace) {
      if (test.unavailable === "exchange") assert.equal(authority.counts.resumeProbes, probes + 1, "only the exact reconnect probed the unavailable exchange");
      assert(!id && reply.error && !o.pendingOf(reply.text) && reply.text.includes("The name is in use, and the earlier conversation still holds it."), reply.text);
      assert(savedAfterExit && retained && saved?.requestId === before.requestId && authority.requests.size === requests);
    } else if (test.revoked) {
      assert(!id && o.pendingOf(reply.text) && !retained && saved?.requestId === before.requestId, reply.text);
      await checkRevokedMove(second, name, o);
    } else {
      const expectedChannels = test.approvedLess ? "none" : "#team.> (read-post)";
      const expectedCapabilities = test.approvedLess ? "run" : "run, spawn";
      // A registration whose pins moved still describes its saved approval: that approval resumes
      // at the registration it was approved under.
      if (test.fork || test.expired || (test.unavailable && !["exchange", "pins"].includes(test.unavailable))) assert(!previous.text.includes("Saved approval:"), previous.text);
      else {
        for (const expected of [`name "${name}", space "${space}"`, `Channels: ${expectedChannels}.`,
          `Role: ${test.approvedLess ? "none" : "default"}.`, `Capabilities: ${expectedCapabilities}.`]) assert(previous.text.includes(expected), previous.text);
      }
      assert(savedAfterExit && saved?.requestId === before.requestId && retained, reply.text);
      assert.deepEqual(saved.remote.material, before.remote.material);
      if (test.fork || ["role omitted", "fewer permissions", "more permissions"].includes(test.label)) {
        assert(reply.error && !id && !o.pendingOf(reply.text) && authority.requests.size === requests, reply.text);
        assert.match(reply.text, /The name is in use, and the earlier conversation still holds it/);
      } else if (test.newRequest || test.rename) {
        assert(!id && o.pendingOf(reply.text) && authority.requests.size === requests + 1, reply.text);
        if (test.newRequest) {
          assert(reply.text.includes(o.foreign), reply.text);
          authority.availability.resume = true;
          delete authority.availability.withheldSpace;
          delete authority.availability.unavailableSpace;
          if (test.unavailable === "pins") o.withChangedPins(false);
          const replay = await second.call("cotal_connect", { name, space: o.foreign });
          assert.equal(o.pendingOf(replay.text)?.requestId, o.pendingOf(reply.text)?.requestId, replay.text);
        }
      }
      else {
        assert.equal(authority.requests.size, requests, "a reconnect must not create another approval request");
        checkRestartReply(o, test, reply, id, oldId, live);
        if (test.resumes) assert(authority.counts.resumeProbes > probes, "the authority verified the saved approval");
      }
    }
    if (id) {
      const wrong = await second.call("cotal_connection_status", { connection_id: oldId });
      assert(wrong.error && !wrong.text.includes("Saved approval:"), wrong.text);
      const departed = await second.call("cotal_disconnect", { connection_id: id });
      assert(!departed.error, departed.text);
    }
    if (test.unavailable === "exchange" && !test.replace) {
      delete authority.availability.resumeReply;
      const recovered = await second.call("cotal_connect", { name, space });
      const recoveredId = connectionId(recovered);
      assert(recoveredId && await o.granted(actor) && o.record(session)?.requestId === before.requestId, recovered.text);
      assert(!(await second.call("cotal_disconnect", { connection_id: recoveredId })).error);
    }
    if (test.rename) await checkChangeAccess(second, name, space, o);
    await o.stopped(second.child);
  } finally {
    if (test.expired || test.staleExpiry) saveIdpSession(o.home, o.idpUrl, originalLogin);
    if (test.expired) authority.availability.humanSession = true;
    authority.availability.resume = true;
    authority.availability.retirement = true;
    delete authority.availability.resumeReply;
    delete authority.availability.withheldSpace;
    delete authority.availability.unavailableSpace;
    if (test.corrupt) o.withCorruptRecord(false);
    if (test.unavailable === "pins") o.withChangedPins(false);
  }
}

export async function observeNativeRestarts(o: Observation, host?: string, group?: string): Promise<number> {
  const release = process.env.NATIVE_RESTART_LEGACY_CLI;
  if (o.renewal) {
    const native = process.env.NATIVE_RESTART_HOST ?? host;
    const signal = process.env.NATIVE_RESTART_SIGNAL ?? "SIGTERM";
    assert(native === "claude" || native === "codex");
    assert(signal === "SIGTERM" || signal === "SIGKILL" || signal === "stdin");
    return observeRenewal(o, native, signal, release);
  }
  if (!release) {
    assert(host === "claude" || host === "codex");
    let passed = 0;
    if (group === "reconnect") {
      const session = `fresh-empty-${host}`;
      bindFixtureSession(o, session);
      const g = await o.gateway([session], o.deviceHome, host, build);
      for (const space of [o.space, o.openSpace]) {
        const empty = await g.call("cotal_connect", { name: "first_connection", space, channels: [] });
        assert(empty.error && empty.text.includes("target's default selection") && !o.pendingOf(empty.text), empty.text);
        passed++;
      }
      await o.stopped(g.child);
    }
    for (const [index, test] of cases.entries()) {
      if (process.argv.includes("--restart-policy") && test.label !== "changed request on the saved space after policy changed") continue;
      if (process.argv.includes("--restart-exchange") && !("unavailable" in test && test.unavailable === "exchange")) continue;
      if (process.argv.includes("--restart-sign-in") && !("staleExpiry" in test || "lateSignIn" in test || "expired" in test)) continue;
      if ((group === "availability") !== ("unavailable" in test)) continue;
      await observe(o, host, test, index);
      passed++;
    }
    return passed;
  }
  const native = process.env.NATIVE_RESTART_HOST;
  const signal = process.env.NATIVE_RESTART_SIGNAL;
  assert(native === "claude" || native === "codex");
  assert(signal === "SIGTERM" || signal === "SIGKILL" || signal === "stdin");
  const version = process.env.NATIVE_RESTART_RELEASE ?? "0.180.0";
  const proofless = process.env.NATIVE_RESTART_PROOFLESS === "1";
  await observe(o, native, { label: `${version} ${proofless ? "proofless " : ""}approval then current CLI after ${signal}`,
    signal: signal === "stdin" ? undefined : signal, proofless, next: version === "0.180.0" || version === "0.190.0" || proofless ? permissions : {} }, cases.length, [release], version);
  return 1;
}
