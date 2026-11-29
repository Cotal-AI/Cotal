import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { loadIdpSession, saveIdpSession } from "../src/login.js";
import type { ApprovalAuthority } from "./_approval-authority.js";

type Native = "claude" | "codex";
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
  stopped(child: ChildProcess, signal?: NodeJS.Signals): Promise<void>;
  record(session: string): { state: string; requestId: string; proof?: unknown; remote: { material?: { actor: string; lifecycleUid: string } } } | undefined;
  granted(actor: string): Promise<boolean>;
  pendingOf(text: string): { requestId: string } | undefined;
  authority: ApprovalAuthority;
  idpUrl: string;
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
  { label: "changed space", next: {}, move: true },
  { label: "no permissions passed", next: {}, resumes: true },
  { label: "person approved less than was proposed", next: {}, approvedLess: true, resumes: true },
  { label: "exact approved selection instead of original proposal", next: { capabilities: ["run"] }, approvedLess: true, resumes: true },
  { label: "explicit empty selection", next: { channels: [], capabilities: [] } },
  { label: "expired sign-in", expired: true, next: permissions },
  { label: "different native session", fork: true, next: permissions },
  { label: "local mesh when saved space loses resume", unavailable: "resume", open: true, next: {} },
  { label: "local mesh with expired sign-in and corrupt unrelated record", unavailable: "discovery", open: true, expired: true, corrupt: true, next: {} },
  { label: "another signed-in space when saved space loses resume", unavailable: "resume", move: true, newRequest: true, next: {} },
  { label: "another signed-in space when saved authority is unreachable", unavailable: "discovery", move: true, newRequest: true, next: {} },
  { label: "saved space changed its event policy", unavailable: "policy", next: {} },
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
  replace?: boolean; revoked?: boolean;
}

function bindFixtureSession(o: Observation, id: string): void {
  const path = join(o.home, `${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "user", uuid: `before-${id}`, message: { role: "user", content: "before approval" }, timestamp: new Date().toISOString() }) + "\n");
  o.sessions.set(id, path);
}

function observeReleaseSweep(home: string, cli: string): { argv: string[]; finished(): Promise<void> } {
  const marker = join(home, "reap-finished"), wrapper = join(home, "observe-reap.sh");
  // Preserve the CLI's parent for provision. Only the background reap needs its completion marked.
  writeFileSync(wrapper, `marker=$1\ncli=$2\nshift 2\nif [ "$1 $2" = "app-identity reap" ]; then\n  "$cli" "$@"\n  result=$?\n  touch "$marker"\n  exit "$result"\nfi\nexec "$cli" "$@"\n`);
  return { argv: ["sh", wrapper, marker, cli], async finished() {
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

async function checkReplacement(o: Observation, g: Gateway, name: string, session: string, test: RestartCase, reply: Reply,
  before: NonNullable<ReturnType<Observation["record"]>>, savedAfterExit: boolean, retained: boolean, requests: number): Promise<void> {
  const replacement = o.pendingOf(reply.text);
  assert(!connectionId(reply) && !reply.error && replacement && replacement.requestId !== before.requestId, reply.text);
  const reason = test.unavailable === "policy" ? "changed its event policy"
    : test.unavailable === "exchange" ? "resume exchange could not confirm the saved approval" : "does not currently offer resume";
  assert(reply.text.includes(reason) && /fresh approval is required/i.test(reply.text), reply.text);
  assert(savedAfterExit && !retained && o.record(session)?.requestId === replacement.requestId, reply.text);
  assert.equal(o.authority.requests.size, requests + 1);
  assert.equal(o.authority.requests.get(before.requestId)?.phase, "terminal");
  const row = o.authority.requests.get(replacement.requestId)!;
  assert.equal(row.space, o.space);
  assert.equal(row.actor, undefined);
  assert(row.proposed && row.proposed.capabilities.includes("run") && !row.proposed.capabilities.includes("spawn"));
  o.authority.decide(row.requestId, { approve: row.proposed });
  const opened = await g.call("cotal_connect", { name, space: o.space, ...test.next });
  const id = connectionId(opened);
  assert(id && row.actor && row.actor !== before.remote.material?.actor && await o.granted(row.actor), opened.text);
  assert(!(await g.call("cotal_connection_status", { connection_id: id })).error);
  assert(!(await g.call("cotal_disconnect", { connection_id: id })).error);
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
  if (test.proofless) saveIdpSession(o.home, o.idpUrl, { token: originalLogin.token, expiresAt: originalLogin.expiresAt });
  const sweep = release ? observeReleaseSweep(o.home, previousCli[0]!) : undefined;
  const first = await o.gateway([session], o.deviceHome, native, sweep?.argv ?? previousCli);
  const asked = await first.call("cotal_connect", request);
  const pending = o.pendingOf(asked.text);
  assert(pending && !asked.error, asked.text);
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
  if (test.expired) saveIdpSession(o.home, o.idpUrl, { ...login, expiresAt: 1 });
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
    if (test.replace) {
      const exact = await second.call("cotal_connect", { name, space });
      assert(exact.error && !o.pendingOf(exact.text) && await o.granted(actor), exact.text);
      if (test.unavailable === "exchange") {
        assert(exact.text.includes("HTTP 503") && exact.text.includes("Wait before trying again"), exact.text);
        assert.equal(o.record(session)?.requestId, before.requestId);
      } else assert(exact.text.includes("with a different name or permission selection"), exact.text);
      console.log(JSON.stringify({ native, case: "exact reconnect with incompatible saved approval", reply: modelReply(exact) }));
      if (test.unavailable === "policy") {
        authority.availability.retirement = false;
        const blocked = await second.call("cotal_connect", { name, space, ...test.next });
        assert(blocked.error && !o.pendingOf(blocked.text) && await o.granted(actor) && authority.requests.size === requests, blocked.text);
        authority.availability.retirement = true;
      }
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
      } else {
        assert(savedAfterExit && id && id !== oldId && live && retained && saved?.requestId === before.requestId, reply.text);
        assert.deepEqual(saved.remote.material, before.remote.material);
        assert.equal(authority.requests.size, requests);
      }
    } else if (test.replace) {
      if (test.unavailable === "exchange") assert.equal(authority.counts.resumeProbes, probes + 2, "both reconnect requests encountered the same outage");
      await checkReplacement(o, second, name, session, test, reply, before, savedAfterExit, retained, requests);
    } else if (test.revoked) {
      assert(reply.error && !retained && saved?.requestId === before.requestId && authority.requests.size === requests, reply.text);
      assert(reply.text.includes("differs from the saved approval"), reply.text);
      await checkRevokedMove(second, name, o);
    } else {
      const expectedChannels = test.approvedLess ? "none" : "#team.> (read-post)";
      const expectedCapabilities = test.approvedLess ? "run" : "run, spawn";
      if (test.fork || test.expired || (test.unavailable && test.unavailable !== "exchange")) assert(!previous.text.includes("Saved approval:"), previous.text);
      else {
        for (const expected of [`name "${name}", space "${space}"`, `Channels: ${expectedChannels}.`,
          `Role: ${test.approvedLess ? "none" : "default"}.`, `Capabilities: ${expectedCapabilities}.`]) assert(previous.text.includes(expected), previous.text);
      }
      assert(savedAfterExit && saved?.requestId === before.requestId && retained, reply.text);
      assert.deepEqual(saved.remote.material, before.remote.material);
      if (test.fork || test.newRequest) {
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
    if (test.rename || (test.move && !test.unavailable && !test.revoked)) await checkChangeAccess(second, name, space, o, test.move ? o.foreign : space);
    await o.stopped(second.child);
  } finally {
    if (test.expired) saveIdpSession(o.home, o.idpUrl, login);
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
      if ((group === "availability") !== ("unavailable" in test)) continue;
      await observe(o, host, test, index);
      passed++;
    }
    return passed;
  }
  const native = process.env.NATIVE_RESTART_HOST;
  const signal = process.env.NATIVE_RESTART_SIGNAL;
  assert(native === "claude" || native === "codex");
  assert(signal === "SIGTERM" || signal === "SIGKILL");
  const version = process.env.NATIVE_RESTART_RELEASE ?? "0.180.0";
  const proofless = process.env.NATIVE_RESTART_PROOFLESS === "1";
  await observe(o, native, { label: `${version} ${proofless ? "proofless " : ""}approval then current CLI after ${signal}`,
    signal, proofless, next: version === "0.180.0" || proofless ? permissions : {} }, cases.length, [release], version);
  return 1;
}
