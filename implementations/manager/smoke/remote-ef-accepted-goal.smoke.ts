/**
 * E/F accepted-goal composition on a REAL user-auth mesh (partial, labelled fixture).
 *
 * Real pieces: a dev Better-Auth IdP, `cotal up --user-auth`-equivalent host preparation, the
 * shipped `cotal auth-service` daemon (callout + public exchange), a signed-in participant home,
 * the shipped `cotal supervise` (signerless remote manager) and the shipped `cotal ps`/`cotal spawn`.
 *
 * LABELLED TRUSTED FIXTURE HOST: a proxy in front of the daemon's public face. It forwards every
 * route unchanged EXCEPT managed-agent enrollment, which it answers itself the way a platform that
 * keeps its own writers does. For that one kind it authenticates the caller's IdP token, asks the
 * daemon's REAL loopback verify-enrollment door, writes the managed ledger row for the
 * token DIGEST and returns the closed material. It never gives the manager a signing key, never
 * answers without the door's decision, and is not a production SandboxProvider.
 *
 * Run: pnpm exec tsx implementations/manager/smoke/remote-ef-accepted-goal.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CotalEndpoint, createSpaceAuth, mintCreds, provisionAgentDurables, mintLifecycleUid, newIdentity, probeConnect, serverConfig, setupSpaceStreams } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import {
  cotalAuthProvider, deriveOwnerForIdpSubject, establishIdpSession, grantActor, grantManagedActor,
  loadAuthServiceInfo, loadCalloutAuth, loadOwnerSecret, VERIFY_ENROLLMENT_PATH,
} from "../../auth/src/index.js";
import { pickFreePort } from "./_free-port.js";
import { persistRemoteUserEntry } from "../../cli/src/commands/meshes-add.js";
import { approveDevice } from "../../auth/smoke/_device-approval.js";

// LABELLED SCRIPTED SDK FIXTURE CHILD (stands in for a model worker; not a production provider):
// joins the mesh with the stock endpoint using ONLY the enrolled bearer command + sentinel path.
if (process.argv[2] === "agent-child") {
  try {
    const { CotalEndpoint } = await import("@cotal-ai/core");
    const { readFileSync } = await import("node:fs");
    const { execFile } = await import("node:child_process");
    const cmd = JSON.parse(process.env.COTAL_BEARER_CMD!) as string[];
    const bearer = () => new Promise<string>((res, rej) => execFile(cmd[0]!, cmd.slice(1), (e, out, err) => e ? rej(new Error(err.trim() || e.message)) : res(out.trim())));
    const ep = new CotalEndpoint({
      space: process.env.COTAL_SPACE!, servers: process.env.COTAL_SERVERS!, bearer,
      sentinelCreds: readFileSync(process.env.COTAL_SENTINEL_CREDS!, "utf8"),
      lifecycleUid: process.env.COTAL_LIFECYCLE_UID!, channels: [], consume: false,
      card: { owner: process.env.COTAL_OWNER!, actor: process.env.COTAL_ACTOR!, name: process.env.COTAL_NAME!, kind: "agent" },
    });
    ep.on("error", () => {});
    await ep.start();
    // CHILD-OWNED RESULT: the SDK child itself reports that it joined under its enrolled identity.
    console.log(`SDK_RESULT:${JSON.stringify({ actor: process.env.COTAL_ACTOR, lifecycleUid: process.env.COTAL_LIFECYCLE_UID, joined: true })}`);
    await new Promise(() => {});
  } catch (e) {
    console.error(`ef-sdk-fixture child failed: ${(e instanceof Error ? e.message : String(e)).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[jwt]").replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[creds]").slice(0, 400)}`);
    process.exit(1);
  }
}

const authRequire = createRequire(new URL("../../auth/package.json", import.meta.url));
const { jwtVerify, createRemoteJWKSet } = authRequire("jose") as { jwtVerify: any; createRemoteJWKSet: any };
const baRoot = new URL("../../auth/node_modules/better-auth/", import.meta.url);

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}${extra === undefined ? "" : ` - ${String(typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 500)}`}`); }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const space = `efgoal${Math.random().toString(36).slice(2, 8)}`;
const kids: ChildProcess[] = [];
// Agents this run spawned with `--detach`, so teardown can ask the manager to stop them while
// that manager is still up. A detached seat is the one thing that outlives its manager by design.
const detachedSeats: string[] = [];
const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const cliBin = join(repoRoot, "bin", "cotal.ts");
const tsxLoader = import.meta.resolve("tsx");
const childEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), LANG: "C.UTF-8", HOME: home, COTAL_HOME: home,
  XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1",
});
const cli = (argv: string[], cwd: string, home: string, ms = 90_000) => new Promise<{ code: number | null; out: string }>((res) => {
  const p = spawn(process.execPath, ["--import", tsxLoader, cliBin, ...argv], { cwd, env: childEnv(home), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  p.stdout?.on("data", (d) => { out += d.toString(); });
  p.stderr?.on("data", (d) => { out += d.toString(); });
  const t = setTimeout(() => p.kill("SIGTERM"), ms);
  p.on("exit", (code) => { clearTimeout(t); res({ code, out }); });
});

const auth = await createSpaceAuth(space);
const hostRoot = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}efgoal-host-`));
const hostHome = mkdtempSync(join(tmpdir(), "efgoal-hosthome-"));
const partRoot = mkdtempSync(join(tmpdir(), "efgoal-part-"));
// Seat socket paths must fit the Unix limit. EF_SHORT_ROOT names an existing short parent;
// mkdtemp claims an exclusive child without requiring a trailing separator or hiding I/O errors.
const partHome = mkdtempSync(join(process.env.EF_SHORT_ROOT ?? tmpdir(), "e"));
const jsStore = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}efgoal-js-`));
mkdirSync(join(hostRoot, ".cotal"), { recursive: true });
saveSpaceAuth(authDir(hostRoot), auth);
const hostDir = userAuthStateDir(hostRoot, space);
const hostStore = workspaceSecretStore(hostRoot);

let idpServer: ReturnType<typeof createServer> | undefined;
let proxy: ReturnType<typeof createServer> | undefined;
let releaseBroker: (() => void) | undefined;
let broker: ChildProcess | undefined;
const intercepted: Array<{ status: number; actor?: string; owner?: string; reason?: string }> = [];
const authorizedRequests: unknown[] = [];
try {
  assert.equal(dirname(partHome), resolve(process.env.EF_SHORT_ROOT ?? tmpdir()), "participant home stays inside its selected short root");
  ok("participant home stays inside its selected short root", true);
  // ---- dev IdP ----
  const { betterAuth } = await import(new URL("dist/index.mjs", baRoot).href);
  const { memoryAdapter } = await import(new URL("dist/adapters/memory-adapter/index.mjs", baRoot).href);
  const { jwt } = await import(new URL("dist/plugins/jwt/index.mjs", baRoot).href);
  const { deviceAuthorization } = await import(new URL("dist/plugins/device-authorization/index.mjs", baRoot).href);
  const { bearer } = await import(new URL("dist/plugins/bearer/index.mjs", baRoot).href);
  const { toNodeHandler } = await import(new URL("dist/integrations/node.mjs", baRoot).href);
  let idpHandler: any;
  idpServer = createServer((q, s) => idpHandler(q, s));
  await new Promise<void>((r) => idpServer!.listen(0, "127.0.0.1", r));
  const idpOrigin = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
  const idpUrl = `${idpOrigin}/api/auth`;
  const clientId = "efgoal-smoke";
  const idp = betterAuth({
    baseURL: idpOrigin, secret: "efgoal-smoke-secret-0123456789abcdef",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
    emailAndPassword: { enabled: true },
    plugins: [jwt({ jwt: { issuer: idpOrigin, audience: idpOrigin } }), deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id: string) => id === clientId }), bearer()],
  });
  idpHandler = toNodeHandler(idp);

  // ---- host preparation + broker + real auth-service daemon ----
  const prepared = await cotalAuthProvider.prepareServer({
    space, operatorSeed: auth.operator.seed, account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    store: hostStore, dir: hostDir, idpUrl,
  });
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  writeFileSync(join(hostRoot, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: jsStore, extraAccounts: prepared.extraAccounts }));
  broker = spawn("nats-server", ["-c", join(hostRoot, "server.conf")], { stdio: "ignore" });
  releaseBroker = teardownOnSignal(broker, jsStore);
  for (let i = 0; i < 80; i++) {
    const p = await probeConnect(servers, { timeoutMs: 400 });
    if (p.ok || ("reason" in p && p.reason === "auth-required")) break;
    await sleep(100);
  }
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const daemon = spawn(process.execPath, ["--import", tsxLoader, cliBin, "auth-service", "--space", space, "--server", servers, "--exchange-public-port", "0"],
    { cwd: hostRoot, env: childEnv(hostHome), stdio: ["ignore", "pipe", "pipe"] });
  kids.push(daemon);
  let info: ReturnType<typeof loadAuthServiceInfo>;
  for (let i = 0; i < 300 && daemon.exitCode === null; i++) {
    info = loadAuthServiceInfo(hostDir);
    if (info?.publicUrl) { try { if ((await fetch(`${info.url}/health`)).ok) break; } catch { /* booting */ } }
    await sleep(200);
  }
  ok("real auth-service daemon is up with a public exchange face", typeof info!?.publicUrl === "string");
  const publicUrl = info!.publicUrl!.replace(/\/$/, "");
  const loopbackUrl = info!.url;
  const cap = info!.cap;

  // ---- labelled trusted fixture host proxy ----
  const ownerSecret = await loadOwnerSecret(hostStore, space);
  const callout = await loadCalloutAuth(hostStore, space);
  const jwks = createRemoteJWKSet(new URL(`${idpUrl}/jwks`));
  let proxyUrl = "";
  const readBody = async (q: IncomingMessage) => { let b = ""; for await (const c of q) b += c; return b; };
  const forward = async (q: IncomingMessage, s: ServerResponse, body: string) => {
    const headers: Record<string, string> = {};
    for (const h of ["content-type", "authorization"]) if (typeof q.headers[h] === "string") headers[h] = q.headers[h] as string;
    // The teardown kills the auth service while the manager may still be mid-request: a failed
    // forward is answered as a 502 on that response, never left as an unhandled rejection.
    try {
      const r = await fetch(`${publicUrl}${q.url}`, { method: q.method, headers, ...(q.method === "GET" || q.method === "HEAD" ? {} : { body }) });
      s.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      s.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      if (!s.headersSent) s.writeHead(502, { "content-type": "application/json" });
      s.end(JSON.stringify({ error: `proxy forward failed: ${(e as Error).message}` }));
    }
  };
  proxy = createServer(async (q, s) => {
    const body = q.method === "POST" ? await readBody(q) : "";
    let parsed: any;
    try { parsed = body ? JSON.parse(body) : undefined; } catch { /* forward as is */ }
    if (q.url === "/.well-known/cotal-mesh") {
      // The platform edge publishes ITS OWN URL as the exchange pin (it is what participants dial);
      // every other pin is the daemon's generated bundle unchanged.
      const r = await fetch(`${publicUrl}${q.url}`);
      const bundle = await r.json() as any;
      bundle.userAuth.endpoints = { ...bundle.userAuth.endpoints, url: proxyUrl };
      s.writeHead(r.status, { "content-type": "application/json" });
      return void s.end(JSON.stringify(bundle));
    }
    if (q.url !== "/manager-service-authority" || parsed?.request?.kind !== "manager-managed-agent-enrollment") return forward(q, s, body);
    const send = (code: number, v: unknown) => { s.writeHead(code, { "content-type": "application/json" }); s.end(JSON.stringify(v)); };
    try {
      const { payload } = await jwtVerify(parsed.idpToken, jwks, { issuer: idpOrigin, audience: idpOrigin });
      const owner = deriveOwnerForIdpSubject(ownerSecret!, idpOrigin, payload.sub);
      const door = await fetch(`${loopbackUrl}${VERIFY_ENROLLMENT_PATH}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cap}` },
        body: JSON.stringify({ owner, request: parsed.request }),
      });
      const verdict = await door.json() as any;
      if (!door.ok || verdict.authorized !== true) {
        intercepted.push({ status: door.status, reason: String(verdict.error ?? "").slice(0, 200) });
        return send(door.status === 200 ? 403 : door.status, { error: verdict.error ?? "refused" });
      }
      const r = parsed.request;
      authorizedRequests.push(structuredClone(r));
      const t = r.target;
      const lifecycleUid = mintLifecycleUid();
      grantManagedActor(hostDir, { custody: { kind: "remote-manager", instanceId: r.instanceId },
        owner, actor: t.actor, scope: t.capabilities ?? [], allowSubscribe: t.allowSubscribe ?? [], allowPublish: t.allowPublish ?? [],
        ...(t.role !== undefined ? { role: t.role } : {}), parent: `${owner}.${r.actor}`, lifecycleUid, tokenHash: t.tokenHash,
      } as never);
      // Host-owned broker footprint for the enrolled lifecycle (the host holds the provisioner;
      // the participant manager holds no writer).
      const provisioner = new CotalEndpoint({
        space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), channels: [],
        consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
        card: { name: "ef-fixture-host-provisioner", kind: "endpoint" },
      });
      await provisioner.start();
      try { await provisionAgentDurables(provisioner, { owner, actor: t.actor, lifecycleUid }, { subscribe: t.subscribe ?? [], allowSubscribe: t.allowSubscribe ?? [] }); }
      finally { await provisioner.stop(); }
      intercepted.push({ status: 200, actor: t.actor, owner, lifecycleUid } as never);
      return send(200, {
        v: 1, kind: "manager-managed-agent-enrollment", space: r.space, owner, actor: r.actor, instanceId: r.instanceId,
        managerLifecycleUid: r.managerLifecycleUid, requestId: r.requestId, registrationProof: r.registrationProof, serveEpoch: r.serveEpoch,
        material: {
          owner, actor: t.actor, lifecycleUid, sentinelCreds: callout!.sentinelCreds, subscribe: t.subscribe ?? [],
          allowSubscribe: t.allowSubscribe ?? [], allowPublish: t.allowPublish ?? [], agentBearerExchangeUrl: proxyUrl,
        },
      });
    } catch (e) {
      intercepted.push({ status: 403, reason: (e as Error).message.slice(0, 200) });
      return send(403, { error: (e as Error).message });
    }
  });
  await new Promise<void>((r) => proxy!.listen(0, "127.0.0.1", r));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  // ---- participant sign-in (real device flow) + interactive row for its cli actor ----
  process.env.COTAL_HOME = partHome;
  const signup = await idp.api.signUpEmail({ body: { email: "p@example.test", password: "correct-horse-battery", name: "P" }, returnHeaders: true });
  const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
  const approve = (userCode: string) => approveDevice({ base: idpUrl, cookie, origin: idpOrigin }, userCode);
  await establishIdpSession({ dir: partHome, idpUrl, clientId, onPrompt: (p: { userCode: string }) => approve(p.userCode) });
  const owner = deriveOwnerForIdpSubject(ownerSecret!, idpOrigin, (await idp.api.getSession({ headers: new Headers({ cookie }) }))!.user.id);
  // FIXTURE operator grant: events-required mesh arms the event plane on spawn, which is admin tier.
  grantActor(hostDir, { owner, actor: "cli", scope: ["spawn", "supervise", "admin"], allowSubscribe: ["general"], allowPublish: ["general"] });
  ok("participant owner is a derived user owner (not 'local')", /^u_[a-z2-7]{26}$/.test(owner), owner);
  mkdirSync(join(partRoot, ".cotal", "auth"), { recursive: true });
  // The shipped registration write `cotal meshes add --from` performs (sentinel lands 0600 under
  // the participant root; the registry records only its path). Pinned exchange = fixture host.
  persistRemoteUserEntry(space, servers, partRoot, {
    space, server: servers, tlsRequired: false, policy: { events: "required" }, sentinelCreds: callout!.sentinelCreds,
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: idpOrigin, audience: idpOrigin }, endpoints: { url: proxyUrl } } as never,
  }, false, false);
  mkdirSync(join(partHome, "xdg"), { recursive: true });
  // Labelled fixture connector extension + persona (operator-installed, like `cotal ext add`).
  const extRoot = join(partHome, "xdg", "cotal", "extensions");
  const extDir = join(extRoot, "node_modules", "ef-sdk-fixture-extension");
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, "package.json"), JSON.stringify({ name: "ef-sdk-fixture-extension", version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
  writeFileSync(join(extDir, "index.js"), `
import { registry, eventChannel } from "@cotal-ai/core";
registry.register({
  kind: "connector", name: "ef-sdk-fixture", readinessTimeoutMs: 30000,
  // The events-required mesh policy needs a connector that declares its event channel.
  eventChannel: (principal) => eventChannel(principal),
  buildLaunch(opts) {
    if (!opts.userAuth || !opts.lifecycleUid) throw new Error("ef-sdk-fixture requires enrolled user authority");
    return {
      command: process.execPath,
      args: [...JSON.parse(process.env.COTAL_EF_EXECARGV), process.env.COTAL_EF_FIXTURE, "agent-child"],
      env: {
        COTAL_SPACE: opts.space, COTAL_SERVERS: opts.servers, COTAL_NAME: opts.name,
        COTAL_OWNER: opts.userAuth.owner, COTAL_ACTOR: opts.userAuth.actor,
        COTAL_SENTINEL_CREDS: opts.userAuth.sentinelCredsPath,
        COTAL_BEARER_CMD: JSON.stringify(opts.userAuth.bearerCmd), COTAL_LIFECYCLE_UID: opts.lifecycleUid,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_SKIP_CONNECTOR_SEED: process.env.COTAL_SKIP_CONNECTOR_SEED,
      },
    };
  },
});
`);
  writeFileSync(join(extRoot, "extensions.json"), JSON.stringify({ extensions: [{
    pkg: "ef-sdk-fixture-extension", version: "1.0.0", spec: "file:ef-sdk-fixture-extension",
    provides: [{ kind: "connector", name: "ef-sdk-fixture" }], commands: [], connectors: [{ name: "ef-sdk-fixture", requires: [], eventPlane: false }],
  }] }));
  mkdirSync(join(partRoot, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(partRoot, ".cotal", "agents", "sdkfixture.md"), "---\nname: sdkfixture\nagent: ef-sdk-fixture\n---\nlabelled scripted SDK fixture\n");

  const POOLED = process.env.EF_POOLED === "1";
  const execLaunches: Array<{ status: number; actor?: string; reason?: string }> = [];
  const sdkResults: Array<Record<string, unknown>> = [];
  if (POOLED) {
    // ---- LABELLED SEPARATE TRUSTED FIXTURE EXECUTION HOST (not the Manager's process) ----
    // Accepts a launch only for an identity the enrollment door authorized, and owns the SDK child.
    const procs = new Map<string, ChildProcess>();
    const exitCodes = new Map<string, number>();
    const execHost = createServer(async (q, s) => {
      const body = JSON.parse(await readBody(q) || "{}");
      const reply = (code: number, v: unknown) => { s.writeHead(code, { "content-type": "application/json" }); s.end(JSON.stringify(v)); };
      if (q.url === "/spawn") {
        const env = body.spec?.env ?? {};
        const authorized = intercepted.find((x: any) => x.status === 200 && x.actor === env.COTAL_ACTOR && x.owner === env.COTAL_OWNER && x.lifecycleUid === env.COTAL_LIFECYCLE_UID);
        if (!authorized) { execLaunches.push({ status: 403, actor: env.COTAL_ACTOR, reason: "launch identity is not an authorized enrollment" }); return reply(403, { error: "launch identity is not an authorized enrollment" }); }
        const id = `x${procs.size}`;
        const child = spawn(body.spec.command, body.spec.args, { cwd: partRoot, env: { ...childEnv(partHome), ...env }, stdio: ["ignore", "pipe", "pipe"] });
        kids.push(child);
        procs.set(id, child);
        child.stdout?.on("data", (d) => { for (const m of String(d).matchAll(/SDK_RESULT:(\{.*\})/g)) sdkResults.push(JSON.parse(m[1]!)); });
        child.stderr?.on("data", (d) => { process.stderr.write(`[sdk-child] ${String(d).slice(0, 300)}`); });
        child.on("exit", (code) => exitCodes.set(id, code ?? 1));
        execLaunches.push({ status: 200, actor: env.COTAL_ACTOR });
        return reply(200, { id });
      }
      if (q.url === "/status") return reply(200, exitCodes.has(body.id) ? { status: "exited", code: exitCodes.get(body.id) } : { status: "running" });
      if (q.url === "/stop") { procs.get(body.id)?.kill("SIGTERM"); return reply(200, {}); }
      reply(404, {});
    });
    await new Promise<void>((r) => execHost.listen(0, "127.0.0.1", r));
    const execHostUrl = `http://127.0.0.1:${(execHost.address() as AddressInfo).port}`;
    const mgrJwt = (await (await fetch(`${idpUrl}/token`, { headers: { cookie } })).json() as any).token as string;
    const wsDir = join(partRoot, "pooled-ws");
    mkdirSync(join(wsDir, ".cotal", "agents"), { recursive: true });
    writeFileSync(join(wsDir, ".cotal", "agents", "sdkfixture.md"), "---\nname: sdkfixture\nagent: ef-sdk-fixture\n---\nlabelled scripted SDK fixture\n");
    const startPooled = async () => {
      const p = spawn(process.execPath, ["--import", tsxLoader, join(import.meta.dirname, "remote-manager-proc.ts"), space, servers, wsDir, `${proxyUrl}/manager-service-authority`, owner, mgrJwt], {
        cwd: partRoot, stdio: ["pipe", "pipe", "pipe"],
        env: { ...childEnv(partHome), EF_POOLED_RUNTIME: "1", EF_EXEC_HOST_URL: execHostUrl,
          EF_CHILD_CMD: JSON.stringify([process.execPath, "--import", tsxLoader, import.meta.filename, "agent-child"]) },
      });
      kids.push(p);
      const box = { p, out: "" };
      p.stdout?.on("data", (d) => { box.out += d.toString(); });
      p.stderr?.on("data", (d) => { box.out += d.toString(); });
      for (let i = 0; i < 600 && p.exitCode === null && !/MANAGER_READY/.test(box.out); i++) await sleep(200);
      return box;
    };
    const first = await startPooled();
    const mproc = first.p;
    const mOut = first.out;
    const refused = mOut.match(/POOLED_PTY_REFUSED:(.*)/)?.[1] ?? "";
    ok("pooled construction with the local PTY runtime is still refused", /pooled/.test(refused), refused || mOut.slice(-400));
    ok("library-constructed pooled Manager starts on the non-custodial fixture runtime", /MANAGER_READY/.test(mOut), mOut.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[jwt]").slice(-800));
    // The scoped runtime is chosen only inside a user service, so the assertion binds there; the
    // gate runs outside one and only records the line, and smoke:pooled-seat-scope:live runs this inside.
    const seatPty = mOut.match(/POOLED_SEAT_PTY:(inside|outside):(\S+)/);
    ok("a pooled Manager reports which runtime a seat asking for pty would get", seatPty !== null, mOut.slice(-400));
    if (seatPty?.[1] === "inside")
      ok("inside a user service, a pooled Manager does not hand a pty seat a scoped custodial runtime", seatPty[2] === "PtyRuntime" || seatPty[2]!.startsWith("refused:"), seatPty[2]);
    const before = intercepted.length;
    const sp = await cli(["spawn", "sdkfixture", "--detach", "--space", space], partRoot, partHome, 120_000);
    detachedSeats.push("sdkfixture");
    const enrolled = intercepted.slice(before);
    console.log(`    evidence: pooled cotal spawn exit=${sp.code} intercepted=${JSON.stringify(enrolled)} execLaunches=${JSON.stringify(execLaunches)} sdkResults=${JSON.stringify(sdkResults)} out=${sp.out.replace(/\s+/g, " ").slice(0, 500)}`);
    console.log(`    manager: ${(mOut.match(/EXEC_HOST_SPAWN:.*/g) ?? []).join(" ")}`);
    ok("pooled accepted goal: enrollment authorized by the stock door via the fixture host", enrolled.some((x) => x.status === 200 && x.actor === "sdkfixture" && x.owner === owner), enrolled);
    ok("pooled accepted goal reaches terminal success", sp.code === 0, sp.out.slice(-500));
    const en = enrolled.find((x) => x.status === 200) as any;
    ok("the separate fixture host (not the Manager) launched the SDK child for the enrolled identity", execLaunches.some((x) => x.status === 200 && x.actor === "sdkfixture") && !/cotal-seat|node-pty/.test(mOut), execLaunches);
    ok("the SDK child reported its own result under the enrolled actor and lifecycle", sdkResults.some((r) => r.actor === "sdkfixture" && r.lifecycleUid === en?.lifecycleUid && r.joined === true), sdkResults);
    // Wrong identity: a launch whose lifecycle was never enrolled is refused by the execution host.
    const forged = await fetch(`${execHostUrl}/spawn`, { method: "POST", body: JSON.stringify({ name: "sdkfixture", cwd: partRoot, spec: { command: process.execPath, args: ["-e", "0"], env: { COTAL_ACTOR: "sdkfixture", COTAL_OWNER: owner, COTAL_LIFECYCLE_UID: mintLifecycleUid() } } }) });
    ok("wrong-identity launch (unenrolled lifecycle) is refused by the execution host and runs nothing", forged.status === 403 && execLaunches.filter((x) => x.status === 200).length === 1, execLaunches);

    // ---- successor fencing through the supported lifecycle ----
    // Predecessor's exact authorized enrollment (nonsecret: identity, epoch, proof digest, token digest).
    const predReq = authorizedRequests.at(-1) as any;
    const predReady = first.out.match(/MANAGER_READY:(\w+):(\d+)/);
    mproc.kill("SIGTERM");
    await new Promise<void>((r) => mproc.exitCode !== null ? r() : mproc.once("exit", () => r()));
    const second = await startPooled();
    const succReady = second.out.match(/MANAGER_READY:(\w+):(\d+)/);
    console.log(`    evidence: predecessor instance=${predReady?.[1]} epoch=${predReady?.[2]} exit=${mproc.exitCode ?? mproc.signalCode}; successor instance=${succReady?.[1]} epoch=${succReady?.[2]}; predecessor request serveEpoch=${predReq?.serveEpoch} instance=${predReq?.instanceId}`);
    if (!succReady) console.log(`    successor output: ${second.out.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[jwt]").slice(-1200)}`);
    ok("supported successor: same control instance re-registers under a newer serve epoch", !!predReady && !!succReady && succReady[1] === predReady[1] && Number(succReady[2]) > Number(predReady[2]) && predReq?.serveEpoch === Number(predReady[2]), { predReady: predReady?.slice(1), succReady: succReady?.slice(1) });
    // Stale predecessor material replayed by the SAME authenticated owner at the stock door.
    const staleBefore = intercepted.length;
    const stale = await fetch(`${proxyUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: mgrJwt, request: predReq }) });
    const staleRec = intercepted.slice(staleBefore);
    console.log(`    evidence: predecessor replay status=${stale.status} recorded=${JSON.stringify(staleRec)}`);
    ok("stock door refuses the predecessor's stale registration material and grants nothing", stale.status >= 400 && staleRec.length === 1 && staleRec[0]!.status !== 200 && /stale|does not match current host registration/.test(staleRec[0]!.reason ?? ""), staleRec);
    // The current successor is admitted through the real accepted-goal route.
    writeFileSync(join(wsDir, ".cotal", "agents", "sdkfixture2.md"), "---\nname: sdkfixture2\nagent: ef-sdk-fixture\n---\nlabelled scripted SDK fixture\n");
    const succBefore = intercepted.length;
    const sp2 = await cli(["spawn", "sdkfixture2", "--detach", "--space", space], partRoot, partHome, 120_000);
    const succRec = intercepted.slice(succBefore);
    const succReq = authorizedRequests.at(-1) as any;
    for (let i = 0; i < 50 && !sdkResults.some((r) => r.actor === "sdkfixture2"); i++) await sleep(200);
    console.log(`    evidence: successor spawn exit=${sp2.code} recorded=${JSON.stringify(succRec)} serveEpoch=${succReq?.serveEpoch} sdkResults=${JSON.stringify(sdkResults)} out=${sp2.out.replace(/\s+/g, " ").slice(0, 300)}`);
    const diagnostic = (text: string) => text.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[jwt]").replace(/("(?:token|idpToken|actorToken|cap)"\s*:\s*")[^"]+/g, "$1[redacted]");
    console.log(`POOLED_LIVE_PREDECESSOR ${diagnostic(first.out)}`);
    console.log(`POOLED_LIVE_SUCCESSOR ${diagnostic(second.out)}`);
    console.log(`POOLED_SUCCESSOR_CLI ${diagnostic(sp2.out)}`);
    ok("current successor is admitted: door-authorized enrollment at the new epoch, host-owned SDK child reports", sp2.code === 0 && succRec.some((x) => x.status === 200 && x.actor === "sdkfixture2") && succReq?.serveEpoch === Number(succReady?.[2]) && sdkResults.some((r) => r.actor === "sdkfixture2"), { code: sp2.code, succRec });
    console.log("  ? LABEL: pooled via LIBRARY construction (cotal supervise has no pooled flag); fixture runtime + execution host are test-only, not a production SandboxProvider");
    execHost.close();
  } else {
  // ---- shipped `cotal supervise` as the signerless participant manager ----
  const sup = spawn(process.execPath, ["--import", tsxLoader, cliBin, "supervise", "--space", space], {
    cwd: partRoot, stdio: ["ignore", "pipe", "pipe"],
    env: { ...childEnv(partHome), COTAL_EF_EXECARGV: JSON.stringify(["--import", tsxLoader]), COTAL_EF_FIXTURE: import.meta.filename },
  });
  kids.push(sup);
  let supOut = "";
  sup.stdout?.on("data", (d) => { supOut += d.toString(); });
  sup.stderr?.on("data", (d) => { supOut += d.toString(); });
  for (let i = 0; i < 600 && sup.exitCode === null && !/✓ manager up/.test(supOut); i++) await sleep(200);
  ok("shipped `cotal supervise` brings the signerless remote manager up for the user-bearer participant", /✓ manager up/.test(supOut), supOut.slice(-600));

  // ---- the topology correction: a user-bearer caller reaches the manager's host-authorized reads ----
  const ps = await cli(["ps", "--space", space], partRoot, partHome);
  console.log(`    evidence: user-bearer cotal ps exit=${ps.code} out=${ps.out.replace(/\s+/g, " ").slice(0, 300)}`);
  ok("user-bearer `cotal ps` is answered (the static 'local' owner refusal does not apply)", ps.code === 0 && !/invalid derived owner token/.test(ps.out), ps.out.slice(-400));

  // ---- accepted goal: shipped `cotal spawn --detach` ----
  const before = intercepted.length;
  const sp = await cli(["spawn", "sdkfixture", "--detach", "--space", space], partRoot, partHome, 120_000);
  detachedSeats.push("sdkfixture");
  console.log(`    evidence: cotal spawn exit=${sp.code} intercepted=${JSON.stringify(intercepted.slice(before))} out=${sp.out.replace(/\s+/g, " ").slice(0, 600)}`);
  ok("accepted spawn goal: enrollment intercepted by the fixture host with the stock door's authorization", intercepted.slice(before).some((x) => x.status === 200 && x.actor === "sdkfixture" && x.owner === owner), intercepted.slice(before));
  ok("accepted spawn goal reaches a terminal success (scripted SDK child joined)", sp.code === 0, sp.out.slice(-500));
  const ps2 = await cli(["ps", "--space", space], partRoot, partHome);
  console.log(`    evidence: ps after spawn exit=${ps2.code} out=${ps2.out.replace(/\s+/g, " ").slice(0, 300)}`);
  ok("manager lists the enrolled SDK fixture agent", ps2.code === 0 && /sdkfixture/.test(ps2.out), ps2.out.slice(-300));

  // Wrong-caller refusal: an enrollment from an IdP user whose derived owner has NO interactive
  // ledger row for the manager actor is refused by the stock door, and nothing is granted.
  const other = await idp.api.signUpEmail({ body: { email: "o@example.test", password: "correct-horse-battery", name: "O" }, returnHeaders: true });
  const otherCookie = other.headers.get("set-cookie")!.split(";")[0]!;
  const otherJwt = (await (await fetch(`${idpUrl}/token`, { headers: { cookie: otherCookie } })).json() as any).token as string;
  // The wrong caller REPLAYS the well-formed request the door just authorized for the real user,
  // so shape validation passes and the refusal must come from the door's ledger scope derivation.
  const replay = authorizedRequests.at(-1);
  const wrongBefore = intercepted.length;
  const wrong = await fetch(`${proxyUrl}/manager-service-authority`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idpToken: otherJwt, request: replay }),
  });
  const wrongBody = await wrong.json() as any;
  const wrongRec = intercepted.slice(wrongBefore);
  console.log(`    evidence: wrong-caller replay status=${wrong.status} error=${String(wrongBody.error).slice(0, 160)} recorded=${JSON.stringify(wrongRec)}`);
  ok("wrong-caller enrollment (IdP user with no ledger row) is refused and grants nothing",
    replay !== undefined && wrong.status === 403 && wrongRec.length === 1 && wrongRec[0]!.status === 403 && /is not granted for this user/.test(wrongRec[0]!.reason ?? ""),
    { status: wrong.status, wrongRec });
  console.log("  ? LABEL: this is the ORDINARY signerless participant (cotal supervise, local launch); EF_POOLED=1 runs the pooled non-custodial variant");
  }
} finally {
  // A `--detach` seat outlives its manager BY DESIGN, and the default manager stop DETACHES local
  // custody rather than reaping it, so SIGTERM on `cotal supervise` left a seat custodian holding
  // ~65 MB with no manager to answer. shard.mjs reaps it by this run's marker and reports the leak
  // against this suite, which is how it surfaced on 2026-09-30. Ask the manager to stop the agent
  // while that manager is still up, the `cotal stop --name` form five other suites already use.
  // Before the kill loop on purpose: this needs the supervisor alive to answer it.
  //
  // `cotal down --with-agents` is NOT the remedy here, though it is the form other suites reach for.
  // A direct `cotal supervise` writes no MANAGER_PIDFILE (only the `cotal up` path does, through
  // writePidPair), so a bare `down` finds no manager in this folder's process surface and would
  // reap nothing while looking like a fix.
  for (const name of detachedSeats) {
    const st = await cli(["stop", "--name", name, "--space", space], partRoot, partHome, 60_000);
    if (st.code !== 0) console.error(`teardown: cotal stop --name ${name} exited ${st.code}: ${st.out.slice(-300)}`);
  }
  for (const k of kids) await killAndAwaitExit(k).catch(() => {});
  proxy?.close();
  idpServer?.closeAllConnections();
  idpServer?.close();
  if (broker) await killAndAwaitExit(broker).catch(() => {});
  releaseBroker?.();
  rmSync(partHome, { recursive: true, force: true });
}
console.log(`\nremote-ef-accepted-goal: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
