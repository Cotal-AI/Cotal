import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { loadIdpSession, saveIdpSession } from "../src/login.js";
import type { ApprovalAuthority } from "./_approval-authority.js";

type Native = "claude" | "codex";
type Reply = { text: string; error: boolean };
interface Observation {
  home: string;
  space: string;
  foreign: string;
  deviceHome: string;
  sessions: Map<string, string>;
  gateway(names: string[], userHome: string, native: Native, cli?: string[]): Promise<{
    child: ChildProcess;
    call(name: string, args: Record<string, unknown>): Promise<Reply>;
  }>;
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
  { label: "changed space", next: permissions, move: true },
  { label: "no permissions passed", next: {}, resumes: true },
  { label: "person approved less than was proposed", next: {}, approvedLess: true, resumes: true },
  { label: "exact approved selection instead of original proposal", next: { capabilities: ["run"] }, approvedLess: true, resumes: true },
  { label: "explicit empty selection", next: { channels: [], capabilities: [] } },
  { label: "expired sign-in", expired: true, next: permissions },
  { label: "different native session", fork: true, next: permissions },
] as const;
const connectionId = (reply: Reply) => /^connection_id: (\S+)$/m.exec(reply.text)?.[1];
const modelReply = (reply: Reply) => reply.text.split("\n").filter((line) => !line.startsWith('{"v":1,"status":"pending"')).slice(0, 8);
const build = [process.execPath, fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url))];

async function observe(o: Observation, native: Native, test: {
  label: string; signal?: NodeJS.Signals; next: object; expired?: boolean; fork?: boolean;
  rename?: boolean; move?: boolean; approvedLess?: boolean; resumes?: boolean;
}, index: number, previousCli = build): Promise<void> {
  const { authority, space } = o;
  const session = `restart-${native}-${index}`;
  const name = `restart_${native}_${index}`;
  const fork = test.fork ? `${session}-fork` : session;
  for (const id of new Set([session, fork])) {
    const path = join(o.home, `${id}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: "user", uuid: `before-${id}`, message: { role: "user", content: "before approval" }, timestamp: new Date().toISOString() }) + "\n");
    o.sessions.set(id, path);
  }
  const request = { name, space, ...permissions };
  const first = await o.gateway([session], o.deviceHome, native, previousCli);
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
  if (previousCli !== build) {
    assert(!before.proof, "the approval came from the release that writes no proof");
    // Let the connector's background orphan sweep finish while its current consumer is alive.
    await wait(1500);
  }
  await o.stopped(first.child, test.signal);
  const savedAfterExit = o.record(session)?.requestId === before.requestId;
  const login = loadIdpSession(o.home, o.idpUrl)!;
  if (test.expired) saveIdpSession(o.home, o.idpUrl, { ...login, expiresAt: 1 });
  try {
    const second = await o.gateway([fork], o.deviceHome, native, build);
    const requests = authority.requests.size, deletes = authority.counts.deletes, probes = authority.counts.resumeProbes;
    const previous = await second.call("cotal_connection_status", { connection_id: oldId });
    const reply = await second.call("cotal_connect", { name: test.rename ? `${name}_new` : name, space: test.move ? o.foreign : space, ...test.next });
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
    if (previousCli !== build) {
      assert(o.pendingOf(reply.text) && !retained && !id, reply.text);
      if (savedAfterExit) assert(reply.text.includes("The previous approval has no resume proof."), reply.text);
    } else {
      const expectedChannels = test.approvedLess ? "none" : "#team.> (read-post)";
      const expectedCapabilities = test.approvedLess ? "run" : "run, spawn";
      if (test.fork || test.expired) assert(!previous.text.includes("Saved approval:"), previous.text);
      else {
        for (const expected of [`name "${name}", space "${space}"`, `Channels: ${expectedChannels}.`,
          `Role: ${test.approvedLess ? "none" : "default"}.`, `Capabilities: ${expectedCapabilities}.`]) assert(previous.text.includes(expected), previous.text);
      }
      assert(savedAfterExit && saved?.requestId === before.requestId && retained, reply.text);
      assert.deepEqual(saved.remote.material, before.remote.material);
      assert.equal(authority.counts.deletes, deletes, "a reconnect must never retire a valid approval");
      if (test.fork) assert(!id && o.pendingOf(reply.text) && authority.requests.size === requests + 1, reply.text);
      else {
        assert.equal(authority.requests.size, requests, "a reconnect must not create another approval request");
        if (test.resumes) {
          assert(id && id !== oldId && live, reply.text);
          assert(authority.counts.resumeProbes > probes, "the authority verified the saved approval");
          if (test.approvedLess) assert(reply.text.includes("may join none") && !reply.text.includes("#team.>"), reply.text);
        } else {
          assert(reply.error && !o.pendingOf(reply.text), reply.text);
          const reason = test.expired ? "Sign in again" : test.label === "explicit empty selection" ? "an explicit empty selection is not a reconnect request" : "This request differs from the saved approval.";
          assert(reply.text.includes(reason), reply.text);
        }
      }
    }
    if (id) {
      const departed = await second.call("cotal_disconnect", { connection_id: id });
      assert(!departed.error, departed.text);
    }
    await o.stopped(second.child);
  } finally {
    if (test.expired) saveIdpSession(o.home, o.idpUrl, login);
  }
}

export async function observeNativeRestarts(o: Observation): Promise<void> {
  const release = process.env.NATIVE_RESTART_LEGACY_CLI;
  if (!release) {
    for (const native of ["claude", "codex"] as const)
      for (const [index, test] of cases.entries()) await observe(o, native, test, index);
    return;
  }
  const native = process.env.NATIVE_RESTART_HOST;
  const signal = process.env.NATIVE_RESTART_SIGNAL;
  assert(native === "claude" || native === "codex");
  assert(signal === "SIGTERM" || signal === "SIGKILL");
  await observe(o, native, { label: `0.180.0 approval then main after ${signal}`, signal, next: permissions }, cases.length, [release]);
}
