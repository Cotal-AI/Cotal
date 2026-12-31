/** Files come back by themselves after the message server pauses for a few seconds. The real CLI starts a broker,
 * a delivery daemon that serves `artifacts` and a Manager. The broker is stopped for 9 seconds just before the
 * daemon renews its lease, so that renewal fails: the daemon ends what it serves, proves its lease again and
 * serves messages, and `artifacts` stays unbound until a signer holder has it adopt credentials. The Manager's
 * check does that, with no command and no restart, at the registration's own epoch.
 *
 * Uses a private home and root on an allocated loopback port, starts no agents, and retains the sandbox and logs.
 * Needs nats-server on PATH. Run: pnpm smoke:files-after-lost-renewal:live */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ARTIFACTS_ENDPOINT, CotalEndpoint, LEASE_TTL_MS, mintCreds, mintLifecycleUid, newIdentity } from "@cotal-ai/core";
import { canonicalLocalProcessPath, DELIVERY_PIDFILE, getSpaceAuth, MANAGER_PIDFILE, NATS_PIDFILE, parsePid, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, emitSentinel, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";

const EXPECTED = 4;
const PAUSE_MS = 9_000;
const wt = resolve(import.meta.dirname, "../../..");
const cliEntry = join(wt, "bin/cotal.ts");
const tsx = import.meta.resolve("tsx");
const base = realpathSync(mkdtempSync(join(tmpdir(), "cotal-files-renewal-")));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(k)));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let passed = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  assert.ok(ok, `${name}${detail === undefined ? "" : `\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

const home = join(base, "home"), mesh = join(base, "mesh");
for (const p of [home, mesh, join(mesh, ".cotal"), join(home, "xdg"), join(home, "runtime"), join(home, "machine")]) mkdirSync(p, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: mesh, cotalHome: join(home, "machine"), xdgConfigHome: join(home, "xdg") });
const port = await freePort();
assert.notEqual(port, 4222);
const space = "files-renewal", server = `nats://127.0.0.1:${port}`;
const env = { ...cleanEnv, HOME: home, COTAL_HOME: join(home, "machine"), XDG_CONFIG_HOME: join(home, "xdg"), XDG_RUNTIME_DIR: join(home, "runtime"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
process.env.COTAL_HOME = env.COTAL_HOME;
const pidOf = (file: string) => parsePid(readFileSync(canonicalLocalProcessPath(file, { root: mesh, space }), "utf8"))!;
const pids = () => ({ broker: pidOf(NATS_PIDFILE), delivery: pidOf(DELIVERY_PIDFILE), manager: pidOf(MANAGER_PIDFILE) });

interface ServeState { bound?: boolean; cause?: string; state?: { epoch: number; instanceId: string; adoptionOpId: string; reached: boolean } }
console.log(`files-after-lost-renewal retained evidence: ${base}`);
let started = false, probe: CotalEndpoint | undefined;
try {
  const up = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["up", "--detach", "--server", server, "--space", space, "--serve", "artifacts"], 180_000);
  started = true;
  writeFileSync(join(base, "up.json"), JSON.stringify(up), { mode: 0o600 });
  const auth = (await getSpaceAuth(workspaceSecretStore(mesh), space))!;
  const connect = async (profile: "endpoint-evictor" | "agent") => {
    const id = newIdentity();
    const ep = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, id, profile, { expiresInSeconds: 900, ...(profile === "agent" ? { lifecycleUid: mintLifecycleUid(), allowSubscribe: [], allowPublish: [] } : {}) }),
      card: { id: id.id, name: `files-renewal-${profile}`, kind: "endpoint" }, channels: [], consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
    ep.on("error", () => {});
    await ep.start();
    return ep;
  };
  const serveState = async (): Promise<ServeState | undefined> => {
    const r = await probe!.requestDeliveryAdmin("serveState", { endpoint: ARTIFACTS_ENDPOINT }, 5_000).catch(() => undefined);
    return r?.ok ? r.data as ServeState : undefined;
  };
  const until = async (what: (s: ServeState) => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(250)) { const s = await serveState(); if (s && what(s)) return s; }
    return undefined;
  };
  probe = await connect("endpoint-evictor");
  const before = await serveState(), running = pids();
  check("cotal up --serve artifacts starts a broker, a daemon that has artifacts bound, and a Manager",
    up.code === 0 && before?.bound === true && Object.values(running).every((p) => p > 0), { err: up.err, before, running });

  // The daemon renews every half TTL. The row's time names the renewal, so the pause starts 1.5 s before the next one
  // and outlasts that request's 5 s.
  const reader = await connect("agent");
  const last = await reader.readDeliveryLease(0);
  let renewed = false;
  for (const end = Date.now() + LEASE_TTL_MS; Date.now() < end && !renewed; await wait(100)) {
    const now = await reader.readDeliveryLease(0);
    renewed = last !== undefined && now?.ready === true && now.incarnation === last.incarnation && now.since > last.since;
  }
  assert.ok(renewed, "the delivery daemon renews its lease");
  await wait(LEASE_TTL_MS / 2 - 1_500);
  await reader.stop();
  process.kill(running.broker, "SIGSTOP");
  try { await wait(PAUSE_MS); } finally { process.kill(running.broker, "SIGCONT"); }
  const resumed = Date.now();
  const lost = await until((s) => s.bound === false, 20_000);
  check("after a pause that swallowed a lease renewal, the daemon answers again and does not serve artifacts, because of its lease",
    lost !== undefined && /stopped serving its shard while it re-checks the lease/.test(lost.cause ?? ""), lost);

  const back = await until((s) => s.bound === true && s.state?.reached === true, 120_000);
  const seconds = Math.round((Date.now() - resumed) / 1000);
  if (back) console.log(`  files served again ${seconds} s after the broker resumed`);
  check("the Manager has the daemon serve artifacts again, and a request of the space reaches it",
    back?.state !== undefined && back.state.adoptionOpId !== before!.state!.adoptionOpId, { seconds, back });
  check("it is the same registration at the same epoch, in the same three processes",
    back!.state!.epoch === before!.state!.epoch && back!.state!.instanceId === before!.state!.instanceId && JSON.stringify(pids()) === JSON.stringify(running), { before, back, running, now: pids() });
} finally {
  await probe?.stop().catch(() => {});
  if (started) {
    assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
    const down = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["down", "--yes"], 60_000);
    writeFileSync(join(base, "down.json"), JSON.stringify(down), { mode: 0o600 });
  }
}
if (passed !== EXPECTED) throw new Error(`expected ${EXPECTED} cells, ran ${passed}`);
console.log(`files-after-lost-renewal: ${passed} passed, 0 failed`);
emitSentinel({ cells: passed, passed, failed: 0 });
