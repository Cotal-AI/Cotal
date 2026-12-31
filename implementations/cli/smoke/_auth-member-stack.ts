/** Shared fixture for the auth member suites: a private foreground user-auth controller stack with
 *  its own home, project, stub JWKS IdP and broker port, an occurrence watcher over the auth
 *  member's launches, verified-record kills and the scanner-revocation lever. Every cleanup step is
 *  checked and named in `cleanupFailures`; the scratch folder is kept when any step failed. */
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decode, encodeAccount, encodeUser, type Account } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { connzRequestSubject, credsFromJwt, newIdentity, pushAccountClaim } from "@cotal-ai/core";
import { getSpaceAuth, readSystemSigningSeed, workspaceSecretStore, type ProcessIdentityRecord } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { observeOwnedChild, ownedBirthLive } from "./_foreground-owned-child.js";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";
import { exitedUnreaped, observeServiceProcess, serviceInstances, type ServiceInstance } from "../src/lib/service-instances.js";

export const cliEntry = join(resolve(import.meta.dirname, "../../.."), "bin/cotal.ts");
export const tsx = import.meta.resolve("tsx");
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(k)));
const bytes = (value: string) => new TextEncoder().encode(value);

export interface StackFixture { base: string; prefix: string; cleanupFailures: string[] }
/** One scratch base per suite. `open` starts a stack in it; `finish` removes it only after clean cleanups. */
export function stackFixture(prefix: string) {
  const fixture: StackFixture = { base: mkdtempSync(join(tmpdir(), `cotal-${prefix}-`)), prefix, cleanupFailures: [] };
  return {
    cleanupFailures: fixture.cleanupFailures,
    open: (name: string, owned: { close?: () => Promise<void> }, resolver?: "full", extraArgs: readonly string[] = [], opts: StackOptions = {}) => openStack(fixture, name, owned, resolver, extraArgs, opts),
    finish: (): void => {
      if (fixture.cleanupFailures.length === 0) { rmSync(fixture.base, { recursive: true, force: true }); return; }
      // A stack that may still run keeps its folder; no path is printed, the suite only says one is kept.
      for (const line of fixture.cleanupFailures) console.log(`  ✗ cleanup: ${line}`);
      console.log("  scratch folder kept because cleanup did not complete");
    },
  };
}

/** The recorded process is proven ended: its PID is dead, names a later process, or is from an earlier boot. */
export const provenGone = (value: ServiceInstance): boolean => ["gone", "previous-boot", "foreign-pid"].includes(observeServiceProcess(value));
/** One launch of the auth member: its launchRequestId, the process it recorded, and readiness bound to that process. */
/** `launcher` is the recorded identity of the process that launched it, which attributes a launch to one controller. */
export interface Occurrence { instanceId: string; launchRequestId: string; launcher: ProcessIdentityRecord; firstSeenAt: number; deliveryUpAtFirstSeen: boolean; seenRunning: boolean; process?: ProcessIdentityRecord; readyAt?: number }
/** True while the pinned process still runs; an unpinned record is treated as live, so it is never called ended. */
/** A recorded process that still runs: its start token matches and it has not exited unreaped. */
export const processLive = (record: ProcessIdentityRecord): boolean => { if (exitedUnreaped(record)) return false; try { return ownedBirthLive(record); } catch { return true; } };
export function portOpen(port: number): Promise<boolean> {
  return new Promise((r) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value: boolean) => { socket.destroy(); r(value); };
    socket.once("connect", () => done(true)); socket.once("error", () => done(false));
    socket.setTimeout(250, () => done(false));
  });
}
export async function until(test: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) { if (await test()) return true; if (Date.now() >= end) return false; await sleep(100); }
}

/** One private stack: home, project folder, stub IdP, and the foreground `up` holding it. `owned`
 *  receives the stack's close before anything is acquired, so a setup that throws partway is still
 *  closed by its caller. */
/** `space`: the space name instead of `<prefix>-<name>`. */
export interface StackOptions { space?: string }
async function openStack(fixture: StackFixture, name: string, owned: { close?: () => Promise<void> }, resolver?: "full", extraArgs: readonly string[] = [], opts: StackOptions = {}) {
  const { base, cleanupFailures } = fixture;
  const root = join(base, name), home = join(root, "home"), mesh = join(root, "project"), machine = join(home, "machine");
  for (const dir of [root, home, mesh, join(home, "xdg"), machine]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sandbox = recordSmokeSandbox({ root: mesh, cotalHome: machine, xdgConfigHome: join(home, "xdg") });
  const env = { ...cleanEnv, HOME: home, COTAL_HOME: machine, XDG_CONFIG_HOME: join(home, "xdg"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
  let idp: ReturnType<typeof createHttpServer> | undefined, child: ChildProcess | undefined, state: ReturnType<typeof observeOwnedChild> | undefined, port: number | undefined;
  const flags = { brokerKilled: false };
  const space = opts.space ?? `${fixture.prefix}-${name}`;
  // Service records live under COTAL_HOME, which only the stack's own environment names.
  const underHome = <T>(read: () => T): T => {
    const previous = process.env.COTAL_HOME;
    process.env.COTAL_HOME = machine;
    try { return read(); } finally { if (previous === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previous; }
  };
  const members = (definition: "stack-broker" | "stack-auth" | "stack-delivery"): ServiceInstance[] => underHome(() => serviceInstances(space, definition).map((row) => row.record.value));
  const running = (definition: "stack-broker" | "stack-auth" | "stack-delivery") => members(definition).filter((m) => m.process !== undefined && observeServiceProcess(m) === "running");
  const occurrences = new Map<string, Occurrence>();
  let watcher: ReturnType<typeof setInterval> | undefined;
  const observe = (): void => {
    let deliveryUp: boolean;
    let rows: ServiceInstance[];
    try { rows = members("stack-auth"); deliveryUp = running("stack-delivery").length > 0; } catch { return; }
    for (const m of rows) {
      const known = occurrences.get(m.launchRequestId);
      const occurrence = known ?? { instanceId: m.instanceId, launchRequestId: m.launchRequestId, launcher: m.launcher, firstSeenAt: Date.now(), deliveryUpAtFirstSeen: deliveryUp, seenRunning: false };
      if (m.process && !occurrence.process) occurrence.process = m.process;
      if (m.process && observeServiceProcess(m) === "running") occurrence.seenRunning = true;
      const ready = m.adapterReadiness;
      if (ready && occurrence.process && ready.process.pid === occurrence.process.pid && ready.process.token === occurrence.process.token) occurrence.readyAt = Date.parse(ready.observedAt);
      if (!known) occurrences.set(m.launchRequestId, occurrence);
    }
  };
  /** Every step is checked; a step that fails is named in `cleanupFailures` and the scratch folder is kept. */
  owned.close = async (): Promise<void> => {
    const fail = (stage: string) => cleanupFailures.push(`${name}: ${stage}`);
    if (watcher) clearInterval(watcher);
    try {
      // The owned handle only: Node does not signal a child it has already reaped.
      if (child && state && !state.exited) child.kill("SIGKILL");
      if (state && !(await until(() => state!.exited, 10_000))) fail("the foreground up did not exit");
      if (existsSync(join(mesh, ".cotal", "stack-controller.json"))) {
        // A crashed broker is started again first, as the documented repair, so the stop has a stack to stop.
        if (flags.brokerKilled && port !== undefined && !(await portOpen(port))) {
          const repaired = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["up", "--no-manager"], 120_000).catch(() => undefined);
          if (repaired?.code !== 0) fail("the repair up did not exit 0");
        }
        assertSmokeSandboxDown(sandbox, ["down", "--yes"], { cwd: mesh, env });
        const down = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["down", "--yes"], 120_000).catch(() => undefined);
        if (down?.code !== 0) fail("down --yes did not exit 0");
      }
      // Evidence is removed only once every recorded member is proven gone.
      const left = (["stack-broker", "stack-auth", "stack-delivery"] as const).flatMap((d) => members(d)).filter((m) => m.process !== undefined && !provenGone(m)).length;
      if (left > 0) fail(`${left} recorded member process(es) not proven gone`);
      const observedLive = [...occurrences.values()].filter((o) => o.process !== undefined && processLive(o.process)).length;
      if (observedLive > 0) fail(`${observedLive} observed auth process(es) still running`);
      if (port !== undefined && await portOpen(port)) fail("the broker port still answers");
    } catch (error) { fail(`cleanup threw ${error instanceof Error ? error.name : "non-error"}`); }
    finally { if (idp?.listening) await new Promise<void>((r) => idp!.close(() => r())); }
  };
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
  idp = createHttpServer((req, res) => {
    if (req.url !== "/auth/jwks") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [{ ...key, kid: "fixture", use: "sig", alg: "EdDSA" }] }));
  });
  const listening = once(idp, "listening");
  idp.listen(0, "127.0.0.1");
  await listening;
  port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const idpUrl = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/auth`;
  const created = await foregroundCliProbe(cliEntry, tsx, mesh, env, ["space", "create", space, "--root", mesh]);
  if (created.code !== 0) throw new Error("space create refused");
  child = spawn(process.execPath, ["--import", tsx, cliEntry, "up", "--foreground", "--no-manager", "--user-auth", "--idp", idpUrl, "--space", space, "--server", server, ...(resolver ? ["--account-resolver", resolver] : []), ...extraArgs],
    { cwd: mesh, env, stdio: ["ignore", "pipe", "pipe"] });
  const io = { out: "", err: "" };
  child.stdout?.on("data", (chunk: Buffer) => { io.out += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { io.err += chunk.toString(); });
  state = observeOwnedChild(child);
  const held = state;
  const up = await until(() => {
    if (held.error) throw new Error("foreground up did not spawn");
    if (held.exited) throw new Error("foreground up exited before it completed");
    return /Operation: +up completed/.test(io.out);
  }, 120_000);
  if (!up) throw new Error("foreground up did not complete within 120 s");
  const owner = child;
  observe();
  watcher = setInterval(observe, 100);
  return { occurrences: () => [...occurrences.values()], observe, holderPid: owner.pid, mesh, env, sandbox, port, server, space, io, state: held, members, running, underHome, flags,
    /** Signal the foreground up through its owned handle, only while it has not exited. */
    signal: (sig: NodeJS.Signals): boolean => !held.exited && owner.kill(sig),
    /** Run `read` synchronously inside the owned handle's exit event, before any later event or timer.
     *  Returns false when the foreground up had already exited, so the read could not be made then. */
    onExit: (read: (code: number | null) => void): boolean => { if (held.exited) return false; owner.once("exit", (code) => read(code)); return true; } };
}
export type Stack = Awaited<ReturnType<typeof openStack>>;

/** End one recorded process, only while its record's start token still names it. */
export function killRecorded(process_: ProcessIdentityRecord | undefined, signal: NodeJS.Signals = "SIGKILL"): boolean {
  if (!process_ || !ownedBirthLive(process_)) return false;
  process.kill(process_.pid, signal);
  return true;
}

/** Revoke the stack's auth scanner key in its data account claim, pushed through a `$SYS` user. */
export async function revokeAuthScanner(stack: Stack): Promise<boolean> {
  const store = workspaceSecretStore(stack.mesh);
  const auth = await getSpaceAuth(store, stack.space), seed = await readSystemSigningSeed(store, stack.space);
  if (!auth || !seed) return false;
  const sysId = newIdentity(), sysSigner = fromSeed(bytes(seed.signingSeed));
  let systemJwt: string;
  try {
    systemJwt = await encodeUser("auth-relaunch-system", fromPublic(sysId.id), fromPublic(seed.sysPub), {
      pub: { allow: [connzRequestSubject(auth.account.pub), `$SYS.REQ.ACCOUNT.${auth.account.pub}.CLAIMS.UPDATE`] }, sub: { allow: [`_INBOX_${sysId.id}.>`] },
    }, { signer: sysSigner, exp: Math.floor(Date.now() / 1000) + 300 });
  } finally { sysSigner.clear(); }
  let system: NatsConnection | undefined;
  try {
    system = await connect({ servers: stack.server, authenticator: credsAuthenticator(bytes(credsFromJwt(systemJwt, sysId))), inboxPrefix: `_INBOX_${sysId.id}`, reconnect: false });
    const reply = (await system.request(connzRequestSubject(auth.account.pub), bytes(JSON.stringify({ auth: true, limit: 1024 })), { timeout: 2_000 }))
      .json<{ server?: { id?: string }; data?: { connections?: Array<{ name?: string; authorized_user?: string }> } }>();
    const scanner = reply.data?.connections?.find((c) => c.name === `cotal:auth-scan:${stack.space}`)?.authorized_user, serverId = reply.server?.id;
    if (!scanner || !serverId) return false;
    // A revocation covers JWTs issued at or before its stamp.
    const start = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) <= start) await sleep(20);
    const original = decode<Account>(auth.account.jwt), operator = fromSeed(bytes(auth.operator.seed));
    let claim: string;
    try { claim = await encodeAccount(original.name, fromPublic(auth.account.pub), { ...original.nats, revocations: { ...(original.nats.revocations ?? {}), [scanner]: Math.floor(Date.now() / 1000) } }, { signer: operator }); }
    finally { operator.clear(); }
    await pushAccountClaim(system, { accountJwt: claim, expectedServerIds: [serverId], maxWaitMs: 3_000 });
    return true;
  } finally { await system?.close(); }
}

