/** Signed-in native disconnect while conversation retirement is pending, reconnect, gateway restart
 * and dead-consumer reconciliation. The broker, auth-service exchange, CLI plumbing and gateway MCP
 * process are real. The HTTPS conversation-identity authority, the person who approves each new
 * connection there, native session binding and human session are isolated fixtures. Every new
 * identity waits for that person's decision before anything is issued. Retirement answers like the
 * reported Cloud route, which revokes access and answers `202 phase "retired"` until a later driver
 * removes the footprint. No hosted acceptance is claimed. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

if (process.argv[2] === "child-renewal") {
  const { witnessRenewal } = await import("./_native-child-renewal.js");
  await witnessRenewal();
} else if (["agent-bearer", "auth-service", "app-identity"].includes(process.argv[2] ?? "")) {
  await import("@cotal-ai/auth");
  const { parseCommandArgs, registry } = await import("@cotal-ai/core");
  type Command = import("@cotal-ai/core").Command;
  if (process.argv[2] === "app-identity") {
    const { appIdentity, appIdentityFlags } = await import("../../cli/src/commands/app-identity.js");
    await appIdentity(parseCommandArgs({ kind: "command", name: "app-identity", summary: "fixture identity entrypoint", positionals: "<operation>", flags: appIdentityFlags, run: appIdentity }, process.argv.slice(3)));
  } else {
    const command = registry.all<Command>("command").find((c) => c.name === process.argv[2])!;
    await command.run(parseCommandArgs(command, process.argv.slice(3)));
  }
} else if (process.argv[2] === "gateway") {
  const { serveFixtureGateway } = await import("../../../extensions/connector-claude-code/smoke/_gateway-fixture.js");
  await serveFixtureGateway({ cli: JSON.parse(process.argv[4] ?? "null") ?? [process.execPath, ...process.execArgv, import.meta.filename], cwd: process.cwd(), sessions: JSON.parse(process.argv[3]!) });
} else if (process.argv[2] === "codex-gateway") {
  const { serveGatewayStdio } = await import("../../../extensions/connector-claude-code/smoke/_gateway-fixture.js");
  const { createCodexPersonalHost } = await import("../../../extensions/connector-codex/src/personal-host.js");
  const sessions: Array<{ session: string; path: string }> = JSON.parse(process.argv[3]!);
  const host = createCodexPersonalHost({
    cotal: () => JSON.parse(process.argv[4] ?? "null") ?? [process.execPath, ...process.execArgv, import.meta.filename],
    env: process.env,
    async thread(id) {
      const entry = sessions.find((seat) => seat.session === id);
      assert(entry, "the native thread has no rollout in this fixture");
      return { id, path: entry.path, cwd: process.cwd() };
    },
  });
  const served = await serveGatewayStdio(host, { source: "codex-local", space: true, selection: true, approvalResume: true });
  let ending: Promise<void> | undefined;
  const end = () => (ending ??= host.closeAll().then(() => served.close()).finally(() => process.exit(0)));
  process.stdin.on("end", end);
  process.on("SIGTERM", end);
} else {
  const availabilityOnly = process.argv.includes("--restart-policy") || process.argv.includes("--restart-exchange");
  const restartModes = process.env.NATIVE_RESTART_LEGACY_CLI || process.env.NATIVE_RESTART_CHILD ? ["restart"] : ["claude", "codex"].flatMap((host) =>
    (availabilityOnly ? ["availability"] : ["reconnect", "availability", "disconnect", "revoke", "mismatch"]).map((group) => `restart:${host}:${group}`));
  const startupModes = process.env.NATIVE_RESTART_LEGACY_CLI || process.env.NATIVE_RESTART_CHILD || process.env.NATIVE_RESTART_CLAUDE_PLUGIN
    ? [] : ["startup-conflict", "signed-out"];
  const modes = process.argv.includes("--restart-sign-in") ? ["restart:claude:reconnect", "restart:codex:reconnect", "restart:claude:availability"]
    : process.argv.includes("--startup-conflict") ? ["startup-conflict"]
    : process.argv.includes("--signed-out") ? ["signed-out"]
    : availabilityOnly ? restartModes
    : process.argv.includes("--restart-matrix") ? [...startupModes, ...restartModes]
    : process.argv.includes("--retry-signout") ? ["retry-signout"]
    : process.argv.includes("--resume-approval") ? ["resume"]
    : process.argv.includes("--edited-access-resume") ? ["edited-access-resume"]
    : process.argv.includes("--resume-grant-wire") ? ["resume-grant-wire"]
    : process.argv.includes("--resume-grant-compat") ? ["resume-grant-compat"]
    : process.argv.includes("--resume-grant-files") ? ["resume-grant-files"]
    : process.argv.includes("--moved-registration") ? ["moved-registration"]
    : process.argv.includes("--cleanup-review") ? ["cleanup"] : ["basic", "resume", ...startupModes, ...restartModes];
  let restartChecks = 0;
  for (const mode of modes) {
  const resumeCases = mode !== "basic", restartMatrix = mode.startsWith("restart");
  const { spawn } = await import("node:child_process");
  const { createHash, generateKeyPairSync } = await import("node:crypto");
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = await import("node:fs");
  const { createServer } = await import("node:http");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}personal-recovery-`));
  const root = join(home, "workspace");
  mkdirSync(root);
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  process.env.COTAL_HOME = home;
  process.env.COTAL_TELEMETRY = "off";
  process.env.DO_NOT_TRACK = "1";
  const { acquireLock, CotalEndpoint, createSpaceAuth, isReachable, mintCreds, mintLifecycleUid, newIdentity, registry, serverConfig, setupSpaceStreams } = await import("@cotal-ai/core");
  const { authDir, assertUserAuthInfo, findMesh, recordMesh, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
  const { cotalAuthProvider, grantActor, grantManagedActor, findManagedActor, loadCalloutAuth, managedActorLedgerDir, newActorToken, revokeActor, revokeManagedActor } = await import("@cotal-ai/auth");
  const { deleteIdpSpaceCatalog, loadIdpSession, saveIdpSession } = await import("../src/login.js");
  const { conversationAccountKey } = await import("../src/login.js");
  const { previousAccountConversationsNotice } = await import("../src/logout.js");
  const { conversationSignOut } = await import("../../cli/src/lib/app-user-identity.js");
  if (!registry.all("conversation-sign-out").some((h) => h.name === conversationSignOut.name)) registry.register(conversationSignOut);
  const { pickFreePort } = await import("./_free-port.js");
  const { EMPTY, startApprovalAuthority } = await import("./_approval-authority.js");
  type Child = import("node:child_process").ChildProcess;
  type Shutdown = NodeJS.Signals | "stdin";
  type Reply = { result?: { content: Array<{ text: string }>; isError?: boolean }; error?: unknown };
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const until = async (test: () => boolean | Promise<boolean>, message: string, ms = 20_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return; await wait(100); }
    throw new Error(message);
  };
  const space = `recovery-${process.pid}`;
  const port = await pickFreePort();
  const publicPort = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const stateDir = userAuthStateDir(root, space);
  const store = workspaceSecretStore(root);
  const human = "isolated-recovery-human-session";
  // The authority finishes a retirement's broker footprint only once `retirement.driverRan` says the
  // later driver has run. A second, foreign mesh has no broker; its identities are only ever issued
  // and retired by request.
  const authority = await startApprovalAuthority({ home, human });
  authority.retirement.driverRan = false;
  const { counts, retirement } = authority;
  const childEnv = { ...process.env, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", NODE_EXTRA_CA_CERTS: authority.caFile };
  const deviceHome = join(home, "device-home"), copiedHome = join(home, "copied-home");
  mkdirSync(deviceHome);
  mkdirSync(copiedHome);
  const nativeEnv = { ...childEnv, HOME: deviceHome, USERPROFILE: deviceHome, LOCALAPPDATA: deviceHome };
  const jwks = JSON.stringify({ keys: [generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" })] });
  let idpSignOuts = 0;
  let idpUrl: string;
  const { SignJWT, generateKeyPair } = await import("jose");
  const loginSigner = await generateKeyPair("EdDSA");
  let retirementAttemptsAtRevocation = 0;
  const idp = createServer((req, res) => {
    const rejected = req.url === "/auth/token" && !authority.availability.humanSession;
    res.writeHead(rejected ? 401 : 200, { "content-type": "application/json" });
    if (req.method === "POST" && req.url === "/auth/sign-out") {
      idpSignOuts++;
      retirementAttemptsAtRevocation = counts.retirementAttempts;
      authority.availability.humanSession = false;
      res.end("{}");
    }
    else if (mode === "retry-signout" && req.url === "/auth/device/code") res.end(JSON.stringify({ device_code: "test-device", user_code: "TEST", verification_uri: `${idpUrl}/approve`, verification_uri_complete: `${idpUrl}/approve?user_code=TEST`, expires_in: 30, interval: 1 }));
    else if (mode === "retry-signout" && req.url === "/auth/device/token") res.end(JSON.stringify({ access_token: human, expires_in: 900 }));
    else if (rejected) res.end("{}");
    else if (req.url === "/auth/token") {
      void new SignJWT({ sub: "recovery-fixture-human" }).setProtectedHeader({ alg: "EdDSA" }).setIssuedAt().setExpirationTime("10m").sign(loginSigner.privateKey).then(token => res.end(JSON.stringify({ token })));
    } else res.end(jwks);
  });
  await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
  idpUrl = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}/auth`;
  let broker: Child | undefined;
  let openBroker: Child | undefined;
  let releaseOpenBroker: (() => void) | undefined;
  let authService: Child | undefined;
  let filesService: { close(): Promise<void> } | undefined;
  let resumeUnavailableAudits = 0;
  let renewalManager: Awaited<ReturnType<typeof import("./_native-child-renewal.js").startRenewalManager>> | undefined;
  let releaseBroker: (() => void) | undefined;
  const gateways: Child[] = [];
  const endpoints: InstanceType<typeof CotalEndpoint>[] = [];
  let checks = 0;
  const check = (name: string, condition: unknown, detail?: unknown) => {
    assert(condition, `${name}${detail === undefined ? "" : ` - ${JSON.stringify(detail)}`}`);
    checks++;
    console.log(`  ✓ ${name}`);
  };
  const stopped = (child: Child | undefined, signal: Shutdown = "SIGTERM") => new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    if (signal === "stdin") child.stdin!.end();
    else child.kill(signal);
  });

  async function checkManagedClaudeConflict(env: NodeJS.ProcessEnv): Promise<void> {
    const { randomBytes } = await import("node:crypto");
    const { fileURLToPath } = await import("node:url");
    const entry = fileURLToPath(new URL("../../../extensions/connector-claude-code/dist/mcp.cjs", import.meta.url));
    const host = spawn(process.execPath, [entry], { cwd: root, env: { ...nativeEnv, ...env,
      COTAL_CONTROL_SOCKET: join(home, "claude.sock"), COTAL_CONTROL_KEY: randomBytes(32).toString("hex"),
      COTAL_CONTROL_VERSION: "1", COTAL_MODEL: "claude-opus-5-5" }, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    host.stderr.on("data", (data: Buffer) => { stderr += data; });
    try {
      const [code] = await once(host, "close", { signal: AbortSignal.timeout(20_000) });
      check("managed Claude exits 1 on an event startup refusal",
        code === 1 && /EventStateConflictError: Cannot start events .*no acknowledged transcript frontier/.test(stderr), stderr);
    } finally { await stopped(host, "SIGKILL"); }
  }

  async function checkManagedCodexConflict(env: NodeJS.ProcessEnv): Promise<void> {
    const { fileURLToPath } = await import("node:url");
    const { killAndAwaitExit } = await import("@cotal-ai/smoke-kit");
    const base = new URL("../../../extensions/connector-codex/", import.meta.url);
    const entry = fileURLToPath(new URL("src/host-main.ts", base));
    const fake = fileURLToPath(new URL("smoke/fake-codex.mjs", base));
    const bin = join(home, "fake-codex"), log = join(home, "fake-codex.jsonl");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
    const host = spawn(process.execPath, [...process.execArgv, entry], { cwd: root, env: { ...nativeEnv, ...env,
      COTAL_CODEX_BIN: bin, COTAL_CODEX_HOME: home, COTAL_MODEL: "gpt-6.2-sol", FAKE_CODEX_LOG: log },
    stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    host.stderr.on("data", (data: Buffer) => { stderr += data; });
    const pid = (): number | undefined => existsSync(log) ? JSON.parse(readFileSync(log, "utf8").split("\n")[0]!).pid : undefined;
    const running = (id: number): boolean => { try { process.kill(id, 0); return true; } catch { return false; } };
    try {
      const [code] = await once(host, "exit", { signal: AbortSignal.timeout(60_000) });
      const app = pid();
      assert(app, `managed Codex started its app-server: ${stderr}`);
      check("managed Codex reports the event startup error and exits through launch cleanup",
        code === 1 && /\[cotal-codex\] fatal: Cannot start events .*no acknowledged transcript frontier/.test(stderr) && !running(app), stderr);
    } finally {
      await killAndAwaitExit(host);
      const app = pid();
      if (app && running(app)) process.kill(app, "SIGKILL");
    }
  }

  const foreign = `recovery-foreign-${process.pid}`;
  let owner = "";
  // The structured pending answer the gateway returns while the person has not decided.
  const pendingOf = (text: string) => {
    const line = text.split("\n").find((l) => l.startsWith('{"v":1,"status":"pending"'));
    return line ? JSON.parse(line) as { requestId: string; name: string; approval: { id: string; url: string } } : undefined;
  };

  // One gateway process speaking MCP over stdio, as Claude Code runs the plugin's server.
  const sessions = new Map<string, string>();
  const gateway = async (names: string[], userHome = deviceHome, native: "claude" | "codex" = "claude", cli?: string[]) => {
    const installedPlugin = native === "claude" ? process.env.NATIVE_RESTART_CLAUDE_PLUGIN : undefined;
    if (installedPlugin && cli) writeFileSync(join(dirname(installedPlugin), "cli.json"), JSON.stringify({ argv: cli }));
    const child = spawn(process.execPath, installedPlugin ? [installedPlugin] : [...process.execArgv, import.meta.filename, native === "claude" ? "gateway" : "codex-gateway",
      JSON.stringify(names.map((session) => ({ session, path: sessions.get(session)! }))), JSON.stringify(cli ?? null)], { cwd: root,
      env: { ...childEnv, HOME: userHome, USERPROFILE: userHome, LOCALAPPDATA: userHome }, stdio: ["pipe", "pipe", "pipe"] });
    gateways.push(child);
    let buffer = "", stderr = "", next = 1;
    const replies = new Map<number, (value: Reply) => void>();
    child.stderr!.on("data", (piece: Buffer) => { stderr += piece.toString(); });
    child.stdout!.on("data", (piece: Buffer) => {
      buffer += piece.toString();
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        const message = JSON.parse(line);
        if (typeof message.id === "number") { replies.get(message.id)?.(message); replies.delete(message.id); }
      }
    });
    const request = (method: string, params: unknown) => new Promise<Reply>((resolve, reject) => {
      const id = next++;
      const finish = () => { clearTimeout(timer); child.off("close", closed); replies.delete(id); };
      const closed = (code: number | null) => { finish(); reject(new Error(`gateway ${method} exited (${code}); stderr: ${stderr}`)); };
      const timer = setTimeout(() => { finish(); reject(new Error(`gateway ${method} timed out; stderr: ${stderr}`)); }, 90_000);
      child.once("close", closed);
      replies.set(id, (value) => { finish(); resolve(value); });
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "recovery-fixture", version: "0" } });
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    if (installedPlugin) {
      const { createConnection } = await import("node:net");
      const socket = join(tmpdir(), `cotal-claude-wake-${process.getuid!()}`, `${process.pid}-${child.pid}.sock.native`);
      await until(() => existsSync(socket), "published Claude plugin did not start its native lifecycle socket");
      for (const session of names) await new Promise<void>((resolve, reject) => {
        const client = createConnection(socket);
        let response = "";
        client.on("connect", () => client.write(JSON.stringify({ op: "native", event: {
          session_id: session, hook_event_name: "SessionStart", transcript_path: sessions.get(session), source: "resume", cwd: root,
        } }) + "\n"));
        client.on("error", reject);
        client.on("data", (part) => { response += part.toString(); });
        client.on("end", () => response.includes('"ok":true') ? resolve() : reject(new Error(`published plugin rejected native binding: ${response}`)));
      });
    }
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await request("tools/call", { name, arguments: args, ...(native === "codex" ? { _meta: { threadId: names[0] } } : {}) });
      if (!reply.result) throw new Error(`gateway ${name} returned no result: ${JSON.stringify(reply.error)}`);
      return { error: reply.result.isError === true, text: reply.result.content.map((part) => part.text).join("\n") };
    };
    // A new identity first waits for the person. They approve it in the authority's page, with no
    // optional permission, and the conversation connects again.
    const connect = async (name: string, session: string) => {
      let result = await call("cotal_connect", { name, context: session });
      const asked = pendingOf(result.text);
      if (asked) {
        assert(!result.error && !/connection_id:/.test(result.text) && !authority.requests.get(asked.requestId)!.actor, result.text);
        authority.decide(asked.requestId, { approve: EMPTY });
        result = await call("cotal_connect", { name, context: session });
      }
      return { ...result, id: /connection_id: (\S+)/.exec(result.text)?.[1] };
    };
    return { child, call, connect };
  };
  const recordDir = (session: string, at = space) => join(home, "app-identities", createHash("sha256").update(`${at}\0${session}`).digest("hex"));
  const replacementDir = (session: string, prior: string) => join(home, "app-identities", createHash("sha256").update(`${space}\0${session}\0replacement\0${prior}`).digest("hex"));
  const record = (session: string, at = space) => existsSync(join(recordDir(session, at), "identity.json"))
    ? JSON.parse(readFileSync(join(recordDir(session, at), "identity.json"), "utf8")) as { state: string; requestId: string; accountKey?: string; proof?: unknown; consumer: { pid: number; start?: string }; remote: { material?: { actor: string; lifecycleUid: string } } }
    : undefined;
  const settled = (test: () => boolean | Promise<boolean>, ms = 30_000) => until(test, "not settled", ms).then(() => true, () => false);
  // The CLI under a short shell, so the saved consumer is that shell: gone when it exits, or kept
  // alive as a sleep when `hold` is set.
  const holders: Child[] = [];
  const quoted = (args: string[]) => [process.execPath, ...process.execArgv, import.meta.filename, "app-identity", ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  const cliVia = async (args: string[]) => {
    const child = spawn("sh", ["-c", `${quoted(args)} >/dev/null 2>&1`], { cwd: root, env: childEnv, stdio: "ignore" });
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  };
  // A provision that waits for the person and connects again once they approve, from the same live
  // consumer as a native host does, so a concurrent reap never takes it for a dead one.
  const cliProvision = async (args: string[], hold = false) => {
    const name = args[args.indexOf("--name") + 1]!;
    const approved = join(home, `approved-${name}`);
    const child = spawn("sh", ["-c", `${quoted(args)} >/dev/null 2>&1; until [ -e '${approved}' ]; do sleep 0.1; done; ` +
      `${quoted(args)} >/dev/null 2>&1; ${hold ? "exec sleep 600" : "true"}`], { cwd: root, env: childEnv, stdio: "ignore" });
    holders.push(child);
    await until(() => authority.pending(name).length === 1, `${name} did not wait for the person's approval`);
    authority.decide(authority.pending(name)[0]!.requestId, { approve: EMPTY });
    writeFileSync(approved, "");
    if (!hold) await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  };
  const actorOf = (session: string) => record(session)?.remote.material?.actor;
  const granted = async (actor: string) => await cotalAuthProvider.actorScope({ dir: stateDir, owner, actor }) !== undefined;
  const footprint = (actor: string) => [...authority.requests.values()].find((row) => row.actor === actor)?.phase;

  const alphaOnly = (text: string, actor: string) => {
    const accessLine = text.split("\n").find(line => line.startsWith("Reads "));
    const lists = /; may join ([^;]+); may post to (.+)\.$/.exec(accessLine ?? "");
    if (lists?.[1] !== "#alpha") return false;
    const posts = lists[2]!.split(", ");
    return posts.length === 2 && posts.includes("#alpha") && posts.includes(`#events.${owner}.${actor}`);
  };

  const checkResumeGrantWire = async () => {
    const actor = `pa_${"a".repeat(26)}`, lifecycleUid = mintLifecycleUid();
    const { actorToken, tokenHash } = newActorToken();
    const basic = { scope: ["artifacts"], allowSubscribe: ["alpha", "beta"], allowPublish: ["alpha", "beta"] };
    const grant = { ...basic, role: null, subscribe: [], endpoints: [] };
    const parent = { owner, actor: "cli", scope: ["spawn", "artifacts", "run"], allowSubscribe: [">"], allowPublish: [">"] };
    grantActor(stateDir, parent);
    const row = { owner, actor, lifecycleUid, tokenHash, ...basic, parent: `${owner}.cli`, custody: { kind: "foreground" } as const };
    let held = grantManagedActor(stateDir, row);
    const edit = (rights: typeof basic) => { held = grantManagedActor(stateDir, { ...row, ...rights }, false, held); };
    const probe = async ({ optIn = true, claimed = grant as unknown, secret = actorToken, uid = lifecycleUid } = {}) => {
      const response = await fetch(`http://127.0.0.1:${publicPort}/exchange`, {
        method: "POST", headers: { "content-type": "application/json", "cotal-conversation-resume": "1" },
        body: JSON.stringify({ owner, actor, actorToken: secret, conversationResume: { v: 1, lifecycleUid: uid, grant: claimed },
          ...(optIn ? { conversationResumeGrant: true } : {}) }),
      });
      return { status: response.status, body: await response.json() as unknown };
    };
    const resumed = { v: 1, lifecycleUid, status: "resumed" };
    const refused = { status: 401, body: { v: 1, lifecycleUid, status: "refused" } };
    const expect = async (label: string, wanted: { status: number; body: unknown }, request?: Parameters<typeof probe>[0]) => {
      assert.deepEqual(await probe(request), wanted, label);
      check(label, true);
    };
    await expect("an opted-in exact grant still gets the three-field success", { status: 200, body: resumed });
    await expect("a legacy exact grant gets the three-field success", { status: 200, body: resumed }, { optIn: false });
    const narrowed = { scope: [], allowSubscribe: ["alpha"], allowPublish: ["alpha"] };
    edit(narrowed);
    await expect("a legacy request for changed access still gets the exact refusal", refused, { optIn: false });
    await expect("an opted-in request returns only the narrower grant and the same lifecycle",
      { status: 200, body: { ...resumed, grant: { ...grant, ...narrowed } } });
    const wider = { scope: ["artifacts", "run"], allowSubscribe: ["alpha", "gamma"], allowPublish: ["alpha", "gamma"] };
    edit(wider);
    await expect("another edit returns only the current wider scope and channel lists",
      { status: 200, body: { ...resumed, grant: { ...grant, ...wider } } });
    const repeated = { ...wider, allowSubscribe: ["alpha", "gamma", "gamma"] };
    edit(repeated);
    await expect("an opted-in claim matching a stored repeat gets the three-field success", { status: 200, body: resumed },
      { claimed: { ...grant, ...repeated } });
    edit({ ...repeated, allowPublish: ["gamma", "gamma"], scope: ["artifacts", "run", "run"] });
    await expect("a changed live grant sends each right once", { status: 200, body: { ...resumed,
      grant: { ...grant, ...wider, allowPublish: ["gamma"] },
    } });
    for (const [label, claimed] of [
      ["a different role", { ...grant, role: "reviewer" }],
      ["an endpoint", { ...grant, endpoints: ["files"] }],
      ["a subscription", { ...grant, subscribe: ["alpha"] }],
      ["a malformed channel", { ...grant, allowPublish: ["alpha.>.beta"] }],
      ["a non-list scope", { ...grant, scope: "artifacts" }],
      ["a duplicate read channel", { ...grant, allowSubscribe: ["alpha", "alpha"] }],
      ["a duplicate post channel", { ...grant, allowPublish: ["alpha", "alpha"] }],
      ["a duplicate ability", { ...grant, scope: ["artifacts", "artifacts"] }],
    ] as const) await expect(`${label} is refused with opt-in`, refused, { claimed });
    await expect("a wrong secret cannot read the grant", refused, { secret: newActorToken().actorToken });
    const other = mintLifecycleUid();
    await expect("a different lifecycle cannot read the grant", { status: 401, body: { ...refused.body, lifecycleUid: other } }, { uid: other });
    grantActor(stateDir, { ...parent, scope: ["spawn", "artifacts"] });
    await expect("an ability outside the current starter ceiling is refused with opt-in", refused);
    grantActor(stateDir, parent);
    assert(revokeManagedActor(stateDir, owner, actor));
    await expect("the revoked lifecycle is refused with opt-in", refused);
    grantManagedActor(stateDir, { ...row, lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash });
    await expect("a replacement at the same actor name does not resume the old lifecycle", refused);
  };

  const approvalFor = async (session: string, args: Record<string, unknown>, cli?: string[]) => {
    const first = await gateway([session], deviceHome, "claude", cli);
    const asked = await first.call("cotal_connect", args);
    const pending = pendingOf(asked.text);
    assert(!asked.error && pending, asked.text);
    const proposed = authority.requests.get(pending.requestId)?.proposed;
    assert(proposed, "the person's approval page received the proposed access");
    authority.decide(pending.requestId, { approve: proposed });
    const connected = await first.call("cotal_connect", args);
    assert(!connected.error && /connection_id:/.test(connected.text), connected.text);
    const material = record(session)?.remote.material;
    assert(material, "the initial connection saved the authority's actor and lifecycle");
    await stopped(first.child);
    return material;
  };

  const editResumeGrant = (actor: string, rights: { scope: string[]; read: string[]; post: string[] }) => {
    const held = findManagedActor(stateDir, owner, actor);
    assert(held?.tokenHash && held.custody, "the approved chat has a live managed grant");
    const edited = grantManagedActor(stateDir, { ...held, tokenHash: held.tokenHash, custody: held.custody,
      scope: rights.scope, allowSubscribe: rights.read,
      allowPublish: [...held.allowPublish.filter(channel => channel.startsWith("events.")), ...rights.post],
    }, false, held);
    assert.equal(edited.lifecycleUid, held.lifecycleUid, "the edit kept the original lifecycle");
  };

  const checkResumeGrantCompatibility = async () => {
    const release = process.env.NATIVE_RESTART_LEGACY_CLI;
    assert(release || process.env.NATIVE_RESTART_STOCK_AUTH, "this mode needs a released client or auth service");
    const cli = release ? [release] : undefined;
    const session = "recovery-session-1";
    const args = { name: "recover_compatible", context: session, channels: ["alpha", "beta"].map(channel => ({ channel, access: "read" })) };
    grantActor(stateDir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: ["alpha", "beta"], allowPublish: [`events.${owner}.>`] });
    const original = await approvalFor(session, args, cli);
    const control = await gateway([session], deviceHome, "claude", cli);
    const posts = counts.posts, issues = counts.issues;
    const exact = await control.call("cotal_connect", args);
    check("a release-paired client resumes unchanged access without another approval",
      !exact.error && /connection_id:/.test(exact.text) && counts.posts === posts && counts.issues === issues &&
      record(session)?.remote.material?.lifecycleUid === original.lifecycleUid, exact.text);
    editResumeGrant(original.actor, { scope: [], read: ["alpha"], post: [] });
    await stopped(control.child);
    const reopened = await gateway([session], deviceHome, "claude", cli);
    const replies: number[] = [];
    authority.resumeObservation.onReply = status => { replies.push(status); };
    const refused = await reopened.call("cotal_connect", args);
    delete authority.resumeObservation.onReply;
    check("a release-paired client keeps the original approval when the old path refuses the change",
      refused.error && refused.text.includes("the earlier conversation still holds it") && replies.join(",") === "401,401" &&
      counts.posts === posts + 1 && counts.issues === issues && actorOf(session) === original.actor &&
      record(session)?.remote.material?.lifecycleUid === original.lifecycleUid, refused.text);
    await stopped(reopened.child);
  };

  const checkResumeGrantFiles = async (provisionerCreds: string) => {
    const { dialerFor, dmDurable, dmStream, standaloneConnectOpts } = await import("@cotal-ai/core");
    const { jetstreamManager } = await import("@nats-io/jetstream");
    const session = "recovery-session-2";
    const args = { name: "recover_files", context: session, capabilities: ["artifacts"],
      channels: ["alpha", "beta"].map(channel => ({ channel, access: "read-post" })) };
    grantActor(stateDir, { owner, actor: "cli", scope: ["spawn", "artifacts"],
      allowSubscribe: ["alpha", "beta", "gamma"], allowPublish: [`events.${owner}.>`, "alpha", "beta", "gamma"] });
    const original = await approvalFor(session, args);
    const identityFile = join(recordDir(session), "identity.json"), proofFile = join(recordDir(session), "actor.token");
    const originalRecord = JSON.parse(readFileSync(identityFile, "utf8")) as Record<string, unknown>;
    const approvalMaterial = (saved: Record<string, unknown>) => {
      const { consumer: _consumer, ...approval } = saved;
      return approval;
    };
    const originalProof = readFileSync(proofFile, "utf8"), posts = counts.posts, issues = counts.issues;
    const nc = await dialerFor(servers)({ servers, ...standaloneConnectOpts({ creds: provisionerCreds, tls: false }) });
    try {
      const jsm = await jetstreamManager(nc);
      const inbox = () => jsm.consumers.info(dmStream(space), dmDurable(owner, original.actor, original.lifecycleUid));
      const originalInbox = await inbox();
      const notice = "Your access changed since this conversation was approved.";
      const preserved = async () => {
        assert.deepEqual(approvalMaterial(JSON.parse(readFileSync(identityFile, "utf8"))), approvalMaterial(originalRecord));
        assert.equal(readFileSync(proofFile, "utf8"), originalProof);
        assert.equal((await inbox()).created, originalInbox.created, "the original inbox was not replaced");
        return counts.posts === posts && counts.issues === issues;
      };
      editResumeGrant(original.actor, { scope: [], read: ["alpha"], post: ["alpha"] });
      const narrower = await gateway([session]);
      await checkFailedResumeGrant(narrower, args, identityFile, posts, issues, original.lifecycleUid);
      const narrow = await narrower.call("cotal_connect", args);
      const narrowId = /connection_id: (\S+)/.exec(narrow.text)?.[1];
      check("after a failed answer, resume uses the cut grant and keeps the approval, actor, lifecycle and inbox",
        !narrow.error && narrowId && await preserved(), narrow.text);
      const calls = await Promise.all([
        narrower.call("cotal_join", { connection_id: narrowId, channel: "beta" }),
        narrower.call("cotal_send", { connection_id: narrowId, channel: "beta", text: "not posted" }),
        narrower.call("cotal_artifact_send", { connection_id: narrowId, channel: "alpha", path: "resume-file.txt" }),
      ]);
      check("the cut read, post and Files rights are absent from the reply and actual tool calls are denied",
        narrow.text.split(notice).length === 2 && !narrow.text.includes("#beta") && !narrow.text.includes("artifacts") && !narrow.text.includes("cotal_artifact_send") &&
        calls[0]!.error && calls[0]!.text.includes("outside your read ACL") && calls[1]!.error && calls[1]!.text.includes("outside your post ACL") &&
        calls[2]!.error && calls[2]!.text.includes("not available on this connection"), { text: narrow.text, calls });
      editResumeGrant(original.actor, { scope: ["artifacts"], read: ["alpha", "gamma"], post: ["alpha", "gamma"] });
      await stopped(narrower.child);
      const wider = await gateway([session]);
      const wide = await wider.call("cotal_connect", args);
      const wideId = /connection_id: (\S+)/.exec(wide.text)?.[1];
      check("a further edit shows the new channel and Files right on the same actor, lifecycle and inbox",
        !wide.error && wideId && wide.text.split(notice).length === 2 && wide.text.includes("#gamma") && !wide.text.includes("#beta") &&
        wide.text.includes("capabilities: artifacts") && wide.text.includes("cotal_artifact_send") && await preserved(), wide.text);
      const joined = await wider.call("cotal_join", { connection_id: wideId, channel: "gamma" });
      const attachments = join(home, ".cotal", "attachments");
      mkdirSync(attachments, { recursive: true });
      const path = join(attachments, "resume-file.txt");
      writeFileSync(path, "file sent with the current grant");
      const sent = await wider.call("cotal_artifact_send", { connection_id: wideId, channel: "gamma", path });
      check("the wider grant can join and post a file to the added channel", !joined.error && !sent.error && /Attached .* to #gamma/.test(sent.text), { joined, sent });
      await stopped(wider.child);
      const afterRace = await gateway([session]);
      authority.resumeObservation.onReply = status => {
        if (status === 200) editResumeGrant(original.actor, { scope: ["artifacts"], read: ["alpha"], post: ["alpha"] });
      };
      let race;
      try { race = await afterRace.call("cotal_connect", args); }
      finally { delete authority.resumeObservation.onReply; }
      const raceId = /connection_id: (\S+)/.exec(race.text)?.[1];
      assert(!race.error && raceId, race.text);
      const denied = await afterRace.call("cotal_send", { connection_id: raceId, channel: "gamma", text: "not posted" });
      check("a cut between the resume answer and credential mint is enforced on the reopened connection",
        race.text.includes("Using last-known channel rights.") && denied.error &&
        /Permissions Violation for Publish to "[^"\n]+\.gamma"/.test(denied.text) && await preserved(), { race, denied });
      await stopped(afterRace.child);
      const afterCut = await gateway([session]);
      const cut = await afterCut.call("cotal_connect", args);
      check("the next reopen reports the completed cut without a new approval",
        !cut.error && /connection_id: (\S+)/.test(cut.text) && alphaOnly(cut.text, original.actor) && await preserved(), cut.text);
      await stopped(afterCut.child);
    } finally { await nc.close(); }
  };

  const checkFailedResumeGrant = async (gate: Awaited<ReturnType<typeof gateway>>, args: Record<string, unknown>, file: string,
    posts: number, issues: number, lifecycleUid: string) => {
    const saved = readFileSync(file, "utf8");
    try {
      for (const body of [
        { v: 1, lifecycleUid, status: "resumed", grant: { scope: "artifacts" } },
        { v: 1, lifecycleUid: mintLifecycleUid(), status: "resumed" },
        { v: 1, lifecycleUid, status: "resumed", space: foreign },
      ]) {
        authority.availability.resumeReply = { status: 200, body };
        const reply = await gate.call("cotal_connect", args);
        check("a malformed or wrong-lifecycle success retains the original without connecting",
          reply.error && reply.text.includes("HTTP 200") && !pendingOf(reply.text) && readFileSync(file, "utf8") === saved &&
          counts.posts === posts && counts.issues === issues, reply.text);
      }
      authority.availability.resumeReply = { status: 503 };
      const failed = await gate.call("cotal_connect", args);
      check("a failed answer leaves the approval available for another resume",
        failed.error && failed.text.includes("HTTP 503") && !pendingOf(failed.text) && readFileSync(file, "utf8") === saved &&
        counts.posts === posts && counts.issues === issues, failed.text);
    } finally { delete authority.availability.resumeReply; }
  };

  const checkResumeWireRefusals = async (parent: Parameters<typeof grantActor>[1]) => {
    const actor = `pa_${"a".repeat(26)}`, lifecycleUid = mintLifecycleUid();
    const { actorToken, tokenHash } = newActorToken();
    const row = { owner, actor, lifecycleUid, tokenHash, scope: [], allowSubscribe: ["alpha", "beta"],
      allowPublish: [], parent: `${owner}.cli`, custody: { kind: "foreground" } as const };
    grantManagedActor(stateDir, row);
    const grant = { scope: [], role: null, allowSubscribe: row.allowSubscribe, allowPublish: [], subscribe: [], endpoints: [] };
    const probe = async (secret: string, claimed: object = grant) => {
      const response = await fetch(`http://127.0.0.1:${publicPort}/exchange`, {
        method: "POST", headers: { "content-type": "application/json", "cotal-conversation-resume": "1" },
        body: JSON.stringify({ owner, actor, actorToken: secret, conversationResume: { v: 1, lifecycleUid, grant: claimed } }),
      });
      return { status: response.status, text: await response.text() };
    };
    const refused = { status: 401, text: JSON.stringify({ v: 1, lifecycleUid, status: "refused" }) };
    const checkRefused = async (label: string, secret = actorToken, claimed: object = grant) => {
      const reply = await probe(secret, claimed);
      assert.deepEqual(reply, refused, label);
      check(label, true);
    };
    try {
      await checkRefused("a duplicate channel in the grant is refused", actorToken, { ...grant, allowSubscribe: ["alpha", "alpha", "beta"] });
      await checkRefused("a change of channel access is refused", actorToken, { ...grant, allowPublish: ["alpha"] });
      await checkRefused("a change of role is refused", actorToken, { ...grant, role: "reviewer" });
      grantManagedActor(stateDir, { ...row, allowSubscribe: ["alpha"] });
      await checkRefused("an actual grant change is refused for the same secret and lifecycle");
      grantManagedActor(stateDir, row);
      grantActor(stateDir, { ...parent, allowSubscribe: ["alpha"] });
      await checkRefused("a narrowed spawner grant is a definitive refusal");
      assert(revokeActor(stateDir, owner, parent.actor));
      await checkRefused("a revoked spawner grant is a definitive refusal");
      grantActor(stateDir, parent);
      const file = join(managedActorLedgerDir(stateDir), `${owner}.${actor}.json`);
      const original = readFileSync(file, "utf8");
      const wrong = newActorToken().actorToken;
      await checkRefused("an incorrect secret on a readable row gets the standard refusal", wrong);
      writeFileSync(file, "{");
      try { await checkRefused("an incorrect secret on an unreadable row gets the same refusal", wrong); }
      finally { writeFileSync(file, original); }
      assert(revokeManagedActor(stateDir, owner, actor));
      await checkRefused("a removed actor row gets the same refusal");
    } finally {
      grantActor(stateDir, parent);
      revokeManagedActor(stateDir, owner, actor);
    }
  };

  const checkResumeAuthorityReads = async () => {
    const session = "recovery-session-6", name = "recover_authority";
    const args = { name, context: session, channels: ["alpha", "beta"].map((channel) => ({ channel, access: "read" })) };
    const parent = { owner, actor: "cli", scope: ["spawn"], allowSubscribe: ["alpha", "beta"], allowPublish: [`events.${owner}.>`] };
    grantActor(stateDir, parent);
    const first = await gateway([session]);
    const requestId = pendingOf((await first.call("cotal_connect", args)).text)!.requestId;
    authority.decide(requestId, { approve: authority.requests.get(requestId)!.proposed! });
    const connected = await first.call("cotal_connect", args);
    assert(!connected.error && /connection_id:/.test(connected.text), connected.text);
    await stopped(first.child, "SIGKILL");
    const actor = actorOf(session)!;
    const lifecycle = record(session)!.remote.material!.lifecycleUid;
    const identityFile = join(recordDir(session), "identity.json");
    const saved = readFileSync(identityFile, "utf8");
    const rowFile = join(managedActorLedgerDir(stateDir), `${owner}.${actor}.json`);
    const row = readFileSync(rowFile, "utf8");
    const retirements = counts.retirementAttempts, posts = counts.posts;
    const reopened = await gateway([session]);
    const checkUnavailable = async (fault: string) => {
      const result = await reopened.call("cotal_connect", args);
      check(`${fault} is retryable and retains the exact saved approval without attempting retirement`,
        result.error && result.text.includes("HTTP 503") && result.text.includes("Wait before trying again") &&
        readFileSync(identityFile, "utf8") === saved && counts.retirementAttempts === retirements && counts.posts === posts &&
        footprint(actor) === "live", result.text);
    };
    const parentFile = join(stateDir, "actors", `${owner}.cli.json`);
    const parentRow = readFileSync(parentFile, "utf8");
    const audits = resumeUnavailableAudits;
    writeFileSync(parentFile, "{");
    try { await checkUnavailable("an unreadable spawner row after secret verification"); }
    finally { writeFileSync(parentFile, parentRow); }
    await until(() => resumeUnavailableAudits > audits, "missing verified resume outage audit");
    check("the auth service audits the verified resume outage once", resumeUnavailableAudits === audits + 1);
    if (process.platform === "linux") {
      assert(broker!.kill("SIGSTOP"));
      try { await checkUnavailable("a stalled broker routing read"); }
      finally { broker!.kill("SIGCONT"); }
    }
    const { tokenHash, custody, ...grant } = findManagedActor(stateDir, owner, actor)!;
    const probes = counts.resumeProbes;
    const replies: number[] = [];
    let firstReplyAt = 0;
    authority.resumeObservation.onReply = (status) => {
      replies.push(status);
      if (replies.length === 1) {
        firstReplyAt = performance.now();
        writeFileSync(rowFile, row);
      }
    };
    writeFileSync(rowFile, "{");
    try {
      const recovered = await reopened.call("cotal_connect", args);
      check("a transient actor row read failure recovers on one retry without replacing the approval",
        !recovered.error && /connection_id:/.test(recovered.text) && counts.resumeProbes === probes + 2 &&
        replies.join(",") === "401,200" && performance.now() - firstReplyAt >= 9_900 &&
        actorOf(session) === actor && record(session)?.remote.material?.lifecycleUid === lifecycle &&
        counts.retirementAttempts === retirements && counts.posts === posts, recovered.text);
    } finally {
      delete authority.resumeObservation.onReply;
      writeFileSync(rowFile, row);
      await stopped(reopened.child, "SIGKILL");
    }
    await checkSignOutDuringResumeRetry(session, args, rowFile, row);
    const retry = await gateway([session]);
    grantManagedActor(stateDir, { ...grant, tokenHash: tokenHash!, custody: custody!, allowSubscribe: [...grant.allowSubscribe].reverse() });
    const resumed = await retry.call("cotal_connect", args);
    const id = /connection_id: (\S+)/.exec(resumed.text)?.[1];
    check("retry after recovery and channel reorder reconnects the same lifecycle without fresh approval",
      !resumed.error && id && actorOf(session) === actor && record(session)?.remote.material?.lifecycleUid === lifecycle &&
      counts.retirementAttempts === retirements && counts.posts === posts && footprint(actor) === "live", resumed.text);
    const disconnected = await retry.call("cotal_disconnect", { connection_id: id });
    assert(!disconnected.error, disconnected.text);
    await stopped(retry.child);
    await checkResumeWireRefusals(parent);
  };

  const checkUnboundApproval = async () => {
    const session = "recovery-session-4", name = "recover_unbound";
    const first = await gateway([session]);
    assert((await first.connect(name, session)).id);
    await stopped(first.child);
    const previous = record(session)!;
    const actor = previous.remote.material!.actor;
    assert(previous.accountKey);
    delete previous.accountKey;
    writeFileSync(join(recordDir(session), "identity.json"), JSON.stringify(previous));
    const probes = counts.resumeProbes;
    const reopened = await gateway([session]);
    const approval = await reopened.call("cotal_connect", { name, context: session });
    check("an approval without a recorded account cannot reconnect under a held name", approval.error &&
      !pendingOf(approval.text) && approval.text.includes("the earlier conversation still holds it") && counts.resumeProbes === probes &&
      await granted(actor) && footprint(actor) === "live", approval.text);
    await stopped(reopened.child);
    return actor;
  };

  const signOut = (local = false) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["bin/dist/cotal.js", "logout", "--idp", idpUrl, "--json", ...(local ? ["--local"] : [])],
      { cwd: new URL("../../../", import.meta.url), env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (text) => { out += text; });
    child.stderr.on("data", (text) => { err += text; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(out) : reject(new Error(`logout failed (${code}): ${out} ${err}`)));
  });

  const checkSignOutDuringResumeRetry = async (session: string, args: Record<string, unknown>, rowFile: string, row: string) => {
    const login = loadIdpSession(home, idpUrl)!;
    const identityFile = join(recordDir(session), "identity.json");
    const saved = readFileSync(identityFile, "utf8");
    const probes = counts.resumeProbes, posts = counts.posts, signOuts = idpSignOuts;
    const reopened = await gateway([session]);
    let firstStatus: number | undefined;
    authority.resumeObservation.onReply = (status) => {
      if (firstStatus === undefined) { firstStatus = status; writeFileSync(rowFile, row); }
    };
    writeFileSync(rowFile, "{");
    const connecting = reopened.call("cotal_connect", args);
    try {
      await until(() => firstStatus !== undefined, "resume did not receive its first refusal");
      assert.equal(firstStatus, 401);
      const signedOut = await signOut(true);
      const result = await connecting;
      check("local sign-out after the first refusal stops the second probe even after the actor row recovers",
        signedOut.includes('"conversationCheck":"unavailable"') && result.error && result.text.includes("Sign in again") &&
        !loadIdpSession(home, idpUrl) && idpSignOuts === signOuts &&
        counts.resumeProbes === probes + 1 && counts.posts === posts && readFileSync(identityFile, "utf8") === saved &&
        await granted(actorOf(session)!), result.text);
    } finally {
      await connecting.catch(() => {});
      delete authority.resumeObservation.onReply;
      writeFileSync(rowFile, row);
      saveIdpSession(home, idpUrl, login);
      await stopped(reopened.child, "SIGKILL");
    }
  };

  try {
    const auth = await createSpaceAuth(space);
    const requestAccount = mode === "resume-grant-files"
      ? await (await import("../../delivery/smoke/_request-account.js")).withRequestAccount(auth, auth) : undefined;
    saveSpaceAuth(authDir(root), auth);
    const prepared = await cotalAuthProvider.prepareServer({ space, operatorSeed: auth.operator.seed,
      account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed }, store, dir: stateDir, idpUrl });
    const conf = join(root, "server.conf");
    writeFileSync(conf, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(home, "js"),
      extraAccounts: [...prepared.extraAccounts, ...(requestAccount?.extraAccounts ?? [])] }));
    broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    releaseBroker = teardownOnSignal(broker, home);
    await until(async () => broker!.exitCode === null && await isReachable(servers), "owned user-auth broker did not bind");
    await setupSpaceStreams({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    saveIdpSession(home, idpUrl, { token: human, sub: "recovery-fixture-human", expiresAt: Math.floor(Date.now() / 1000) + 900 });
    owner = await cotalAuthProvider.ownerForLogin({ store, dir: stateDir, space });
    grantActor(stateDir, { owner, actor: "cli", scope: restartMatrix ? ["spawn", "run", "role:default"] : ["spawn"],
      allowSubscribe: restartMatrix ? ["team.>"] : [], allowPublish: [`events.${owner}.>`, ...(restartMatrix ? ["team.>"] : [])], label: "isolated fixture operator" });
    // The full recovery and restart cases can outlast the default fixture credential.
    const expiresInSeconds = restartMatrix || mode === "resume" ? 900 : undefined;
    const provisionerMintedAt = performance.now();
    const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner", expiresInSeconds === undefined ? undefined : { expiresInSeconds });
    const provisioner = new CotalEndpoint({ space, servers, creds: provisionerCreds, channels: [], consume: false,
      registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "fixture-provisioner", kind: "endpoint" } });
    provisioner.on("error", () => {});
    endpoints.push(provisioner);
    await provisioner.start();
    const stockAuth = process.env.NATIVE_RESTART_STOCK_AUTH;
    authService = spawn(stockAuth ?? process.execPath, [...(stockAuth ? [] : [...process.execArgv, import.meta.filename]), "auth-service", "--space", space, "--server", servers,
      "--exchange-public-port", String(publicPort)], { cwd: root, env: childEnv, stdio: ["ignore", "ignore", "pipe"] });
    const { createInterface } = await import("node:readline");
    createInterface({ input: authService.stderr! }).on("line", (line) => {
      if (line === "auth-service: could not complete a verified conversation resume check") resumeUnavailableAudits++;
    });
    await until(async () => { try { return (await fetch(`http://127.0.0.1:${publicPort}/health`)).ok; } catch { return false; } }, "auth service public exchange did not become ready");
    const sentinelCreds = (await loadCalloutAuth(store, space))!.sentinelCreds;
    const userAuth = assertUserAuthInfo(prepared.publicAuth);
    const [, native, group] = mode.split(":");
    const childMode = process.env.NATIVE_RESTART_CHILD ?? (["disconnect", "revoke", "mismatch"].includes(group ?? "") ? group : undefined);
    const advertiseResume = resumeCases && group !== "disconnect" && process.env.NATIVE_RESTART_NO_RESUME !== "1";
    const onProvision = mode === "resume" ? (label: string) => {
      const age = ((performance.now() - provisionerMintedAt) / 1_000).toFixed(1);
      console.log(`  fixture provisioner: ${age}s since minting at approval ${label} (lifetime ${expiresInSeconds}s)`);
    } : undefined;
    authority.addMesh({ space, server: servers, root, owner, userAuth, sentinelCreds, exchange: `http://127.0.0.1:${publicPort}/exchange`,
      local: { stateDir, provisioner, auth, servers, ...(onProvision ? { onProvision } : {}) }, resume: advertiseResume, selection: resumeCases });
    mkdirSync(join(home, "foreign-workspace"));
    authority.addMesh({ space: foreign, server: restartMatrix ? servers : "nats://127.0.0.1:1", root: join(home, "foreign-workspace"), owner, userAuth, sentinelCreds });
    for (const session of [1, 2, 3, 4, 5, 6].map((n) => `recovery-session-${n}`).concat("recovery-orphan-a", "recovery-orphan-b", "recovery-live-ctl", "recovery-unknown-ctl")) {
      sessions.set(session, join(home, `${session}.jsonl`));
      writeFileSync(sessions.get(session)!, JSON.stringify({ type: "user", uuid: `before-${session}`, message: { role: "user", content: "PRIVATE_BEFORE_CONNECT" }, timestamp: new Date().toISOString() }) + "\n");
    }
    check("real broker, auth-service exchange and isolated HTTPS authority are live", broker.exitCode === null && authService.exitCode === null);

    if (mode === "resume-grant-wire") {
      await checkResumeGrantWire();
      console.log(`personal-native-recovery: ${checks} resume grant wire checks passed`);
      continue;
    }

    if (mode === "resume-grant-compat") {
      await checkResumeGrantCompatibility();
      console.log(`personal-native-recovery: ${checks} resume release compatibility checks passed`);
      continue;
    }

    if (mode === "resume-grant-files") {
      const { ARTIFACTS_ENDPOINT, mintConnectionEvictorCreds, mintMembershipObserverCreds } = await import("@cotal-ai/core");
      const { DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey,
        membershipObserverCredsKey, membershipRwCredsKey } = await import("@cotal-ai/workspace");
      const { startDeliveryService } = await import("../../delivery/dist/index.js");
      const { MemoryStore } = await import("./_hosted-auth-fixture.js");
      const deliveryStore = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
      const composition = { injected: true as const };
      assert(requestAccount);
      await requestAccount.save(deliveryStore);
      await deliveryStore.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
      await deliveryStore.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
      await deliveryStore.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
      await deliveryStore.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
      filesService = await startDeliveryService({ context: { accountPublicKey: auth.account.pub, lifecycleUid: mintLifecycleUid() },
        space, servers, store: deliveryStore, storeIdentity: deliveryStore.identity, stateDir: join(home, "delivery"), endpoints: [ARTIFACTS_ENDPOINT] });
      await bootstrapDaemonEndpoint({ auth, servers, space, store: deliveryStore, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
      await checkResumeGrantFiles(provisionerCreds);
      console.log(`personal-native-recovery: ${checks} resume Files checks passed`);
      continue;
    }

    if (mode === "edited-access-resume") {
      const session = "recovery-session-1", name = "recover_access";
      grantActor(stateDir, { owner, actor: "cli", scope: ["spawn"],
        allowSubscribe: ["alpha", "beta"], allowPublish: [`events.${owner}.>`, "alpha", "beta"] });
      const args = { name, context: session, channels: ["alpha", "beta"].map(channel => ({ channel, access: "read-post" })) };
      const first = await gateway([session]);
      const asked = await first.call("cotal_connect", args);
      const pending = pendingOf(asked.text);
      assert(!asked.error && pending, asked.text);
      const proposed = authority.requests.get(pending.requestId)?.proposed;
      assert(proposed, "the person's approval page received the proposed channels");
      authority.decide(pending.requestId, { approve: proposed });
      const connected = await first.call("cotal_connect", args);
      assert(!connected.error && /connection_id:/.test(connected.text), connected.text);
      const original = record(session)?.remote.material;
      assert(original, "the first connection saved the approved actor and lifecycle");
      await stopped(first.child);

      const approvalPosts = counts.posts, issues = counts.issues;
      const control = await gateway([session]);
      const resumed = await control.call("cotal_connect", args);
      const resumedId = /connection_id: (\S+)/.exec(resumed.text)?.[1];
      check("unchanged access resumes the same actor and lifecycle without a new approval",
        !resumed.error && resumedId && !pendingOf(resumed.text) && counts.posts === approvalPosts && counts.issues === issues &&
        actorOf(session) === original.actor && record(session)?.remote.material?.lifecycleUid === original.lifecycleUid, resumed.text);
      await stopped(control.child);

      const beforeReorder = findManagedActor(stateDir, owner, original.actor);
      assert(beforeReorder?.tokenHash && beforeReorder.custody, "the approved chat has a live managed grant");
      assert.equal(beforeReorder.allowSubscribe.length, 2, "the order control has two approved read channels");
      const readOrder = [...beforeReorder.allowSubscribe].reverse();
      grantManagedActor(stateDir, { ...beforeReorder, tokenHash: beforeReorder.tokenHash, custody: beforeReorder.custody,
        allowSubscribe: readOrder }, false, beforeReorder);
      assert.deepEqual(findManagedActor(stateDir, owner, original.actor)?.allowSubscribe, readOrder, "the authority stored the reordered list");
      const afterReorder = await gateway([session]);
      const parentFile = join(stateDir, "actors", `${owner}.cli.json`);
      const parentRow = readFileSync(parentFile, "utf8");
      writeFileSync(parentFile, "{");
      try {
        const unavailable = await afterReorder.call("cotal_connect", args);
        check("an unreadable spawner grant makes resume retryable without a new approval",
          unavailable.error && unavailable.text.includes("HTTP 503") && unavailable.text.includes("Wait before trying again") &&
          !pendingOf(unavailable.text) && counts.posts === approvalPosts && counts.issues === issues, unavailable.text);
      } finally { writeFileSync(parentFile, parentRow); }
      const reordered = await afterReorder.call("cotal_connect", args);
      check("reordering the same access resumes the same actor and lifecycle without a new approval",
        !reordered.error && /connection_id:/.test(reordered.text) && !pendingOf(reordered.text) && counts.posts === approvalPosts && counts.issues === issues &&
        actorOf(session) === original.actor && record(session)?.remote.material?.lifecycleUid === original.lifecycleUid, reordered.text);

      const current = findManagedActor(stateDir, owner, original.actor);
      assert(current?.tokenHash && current.custody, "the approved chat has a live managed grant");
      assert(current.allowSubscribe.includes("beta") && current.allowPublish.includes("beta"), "the approval granted both kinds of access to beta");
      const edited = grantManagedActor(stateDir, {
        ...current, tokenHash: current.tokenHash, custody: current.custody,
        allowSubscribe: current.allowSubscribe.filter(channel => channel !== "beta"),
        allowPublish: current.allowPublish.filter(channel => channel !== "beta"),
      }, false, current);
      assert.equal(edited.lifecycleUid, original.lifecycleUid, "the grant edit kept the original lifecycle");
      await stopped(afterReorder.child);

      const reopened = await gateway([session]);
      const afterEdit = await reopened.call("cotal_connect", args);
      // Expected on unchanged main: "The name is in use, and the earlier conversation still holds it."
      check("edited access resumes the same actor and lifecycle without a new approval",
        !afterEdit.error && /connection_id:/.test(afterEdit.text) && !pendingOf(afterEdit.text) && counts.posts === approvalPosts && counts.issues === issues &&
        actorOf(session) === original.actor && record(session)?.remote.material?.lifecycleUid === original.lifecycleUid, afterEdit.text);
      check("the reopened chat can join and post to alpha and has no access to beta", alphaOnly(afterEdit.text, original.actor), afterEdit.text);
      await stopped(reopened.child);

      editResumeGrant(original.actor, { scope: [], read: ["alpha", "beta", "beta"], post: ["alpha", "beta"] });
      assert.deepEqual(findManagedActor(stateDir, owner, original.actor)?.allowSubscribe, ["alpha", "beta", "beta"]);
      const repeated = await gateway([session]);
      const repeatedAccess = await repeated.call("cotal_connect", args);
      check("an edited repeat with the same effective access resumes without a change notice or new approval",
        !repeatedAccess.error && /connection_id: (\S+)/.test(repeatedAccess.text) && !pendingOf(repeatedAccess.text) &&
        !repeatedAccess.text.includes("Your access changed since this conversation was approved.") &&
        counts.posts === approvalPosts && counts.issues === issues && actorOf(session) === original.actor &&
        record(session)?.remote.material?.lifecycleUid === original.lifecycleUid, repeatedAccess.text);
      await stopped(repeated.child);
      console.log(`personal-native-recovery: ${checks} edited-access resume checks passed`);
      continue;
    }

    // No time was left to ask the spaces. The account's server has its own.
    if (mode === "signed-out") {
      retirement.driverRan = true;
      const { signOutIdpSession } = await import("../src/logout.js");
      const session = "recovery-session-1", name = "signed_out";
      const first = await gateway([session]);
      assert((await first.connect(name, session)).id);
      await stopped(first.child);
      const actor = actorOf(session)!, login = loadIdpSession(home, idpUrl)!, attempts = counts.retirementAttempts, posts = counts.posts;
      const left = () => record(session) as { state: string; signOutCleanup?: boolean } | undefined;
      const ended = await signOutIdpSession({ dir: home, idp: idpUrl, local: false, finishHere: AbortSignal.abort() });
      check("a sign-out without time for the spaces still ends the sign-in at its server and marks the conversation",
        "skippedServices" in ended && ended.serverRevoked && ended.localLoginCleared && !loadIdpSession(home, idpUrl) && ended.unconfirmedConversations?.length === 1 &&
        left()?.state === "ready" && left()?.signOutCleanup === true && counts.retirementAttempts === attempts && idpSignOuts === 1 && await granted(actor), ended);
      const second = await gateway([session]);
      const signedOut = await second.call("cotal_connect", { name, context: session });
      check("signed out, the marked conversation doesn't connect", signedOut.error && !/connection_id:/.test(signedOut.text) && await granted(actor), signedOut.text);
      saveIdpSession(home, idpUrl, login);
      authority.availability.humanSession = true;
      const asked = await second.call("cotal_connect", { name, context: session });
      const request = pendingOf(asked.text);
      check("signed in again, it is ended first and asks for a new approval", request && !/connection_id:/.test(asked.text) &&
        !await granted(actor) && footprint(actor) === "terminal" && counts.posts === posts + 1 && left()?.signOutCleanup === undefined, asked.text);
      authority.decide(request!.requestId, { approve: EMPTY });
      const next = await second.call("cotal_connect", { name, context: session });
      check("the new approval connects another actor", /connection_id:/.test(next.text) && actorOf(session) !== actor, next.text);
      await stopped(second.child);
      // One that belongs to an account that isn't signed in here. The conversation goes to another space.
      const file = join(recordDir(session), "identity.json"), { proof: _proof, ...kept } = JSON.parse(readFileSync(file, "utf8"));
      const theirs = { ...kept, tokenHashOnly: true, state: "retiring", accountKey: "0".repeat(64) };
      for (const marked of [false, true]) {
        writeFileSync(file, JSON.stringify(marked ? { ...theirs, signOutCleanup: true } : theirs), { mode: 0o600 });
        const other = await gateway([session]);
        const moved = await other.call("cotal_connect", { name: "signed_out_elsewhere", context: session, space: foreign });
        check(marked ? "one that a sign-out left doesn't hold up another space" : "one that was left without a sign-out still does",
          marked ? pendingOf(moved.text) && left()?.signOutCleanup === true : moved.error && !pendingOf(moved.text), moved.text);
        await stopped(other.child);
      }
      // A chat that is connecting right then holds its record for a moment. The other conversation is marked meanwhile.
      const connecting = "recovery-session-2", beside = "recovery-session-3", label = "signed_out_connecting", third = await gateway([connecting, beside]);
      for (const [wanted, id] of [[label, connecting], ["signed_out_beside", beside]] as const) assert((await third.connect(wanted, id)).id);
      await stopped(third.child);
      const marked = (id: string) => (record(id) as { signOutCleanup?: boolean } | undefined)?.signOutCleanup;
      const actors = [actorOf(connecting)!, actorOf(beside)!], busy = acquireLock(`${recordDir(connecting)}.lock`, { waitMs: 0 }), ending = signOut();
      await until(() => marked(beside) === true, "the sign-out didn't mark the other conversation");
      await wait(500);
      const waited = marked(connecting) === undefined;
      busy.release();
      const last = await ending;
      check("a conversation that is connecting right then is ended once it lets go of its record", waited && last.includes('"serverRevoked":true') &&
        !last.includes(label) && !record(connecting) && !record(beside) && actors.every(actor => footprint(actor) === "terminal") && !await granted(actors[0]!), last);
      // One that holds its record past the whole sign-out finds the mark before it counts as connected.
      const signIn = () => { saveIdpSession(home, idpUrl, login); authority.availability.humanSession = true; };
      const late = "recovery-session-4", lateName = "signed_out_late", markOf = (requestId: string) => `${recordDir(late)}.${requestId}.signed-out`;
      const provision = () => new Promise<{ ok: boolean; pending?: true; requestId?: string; error?: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [...process.execArgv, import.meta.filename, "app-identity", "provision", "--space", space, "--name", lateName, "--session", late, "--events"], { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "inherit"] });
        let out = "";
        child.stdout.on("data", (text) => { out += text; });
        child.once("error", reject);
        child.once("close", () => { try { resolve(JSON.parse(out)); } catch (error) { reject(error); } });
      });
      signIn();
      const asking = await provision(), approved = asking.requestId!;
      assert(asking.pending, JSON.stringify(asking));
      authority.decide(approved, { approve: EMPTY });
      let letGo!: () => void;
      authority.availability.heldIssue = new Promise<void>(resolve => { letGo = resolve; });
      const sent = counts.posts, connectingLate = provision();
      await until(() => counts.posts > sent, "the approved request wasn't sent");
      const over = await signOut();
      const beforeReady = { said: over.includes('"serverRevoked":true') && over.includes(lateName), marked: existsSync(markOf(approved)), record: marked(late) };
      signIn();
      letGo();
      delete authority.availability.heldIssue;
      const refusedLate = await connectingLate, lateActor = actorOf(late)!;
      check("a chat that was still connecting when the sign-out ended doesn't connect, also with the account signed in again",
        beforeReady.said && beforeReady.marked && beforeReady.record === undefined && !refusedLate.ok && refusedLate.error?.includes("signed out while this conversation was connecting") &&
        record(late)?.state === "creating" && marked(late) === true && !existsSync(markOf(approved)) && await granted(lateActor), { beforeReady, refusedLate });
      const askingAgain = await provision();
      check("it is ended first and asks for a new approval", askingAgain.pending && askingAgain.requestId !== approved && footprint(lateActor) === "terminal" && !await granted(lateActor), askingAgain);
      writeFileSync(markOf(approved), "", { mode: 0o600 });
      authority.decide(askingAgain.requestId!, { approve: EMPTY });
      const connectedLate = await provision();
      check("the mark of the old request says nothing about the new approval", connectedLate.ok && record(late)?.state === "ready" && marked(late) === undefined && actorOf(late) !== lateActor, connectedLate.error);
      // One saved before its account was recorded is marked too.
      const unknown = "recovery-session-5", unknownName = "signed_out_unknown", fourth = await gateway([unknown]);
      assert((await fourth.connect(unknownName, unknown)).id);
      await stopped(fourth.child);
      const unknownFile = join(recordDir(unknown), "identity.json"), { proof: _unknownProof, accountKey: _account, ...older } = JSON.parse(readFileSync(unknownFile, "utf8")), unknownActor = actorOf(unknown)!;
      writeFileSync(unknownFile, JSON.stringify({ ...older, tokenHashOnly: true }), { mode: 0o600 });
      await signOutIdpSession({ dir: home, idp: idpUrl, local: false, finishHere: AbortSignal.abort() });
      const unknownMarked = marked(unknown) === true && record(unknown)?.state === "ready" && await granted(unknownActor);
      signIn();
      const fifth = await gateway([unknown]), unknownAsked = await fifth.call("cotal_connect", { name: unknownName, context: unknown });
      check("a conversation whose account wasn't recorded is marked as well, and needs a new approval", unknownMarked && pendingOf(unknownAsked.text) && footprint(unknownActor) === "terminal", unknownAsked.text);
      await stopped(fifth.child);
      // The first pass gets no answer in its time. The second has time of its own.
      const slow = "recovery-session-6", slowName = "signed_out_slow", sixth = await gateway([slow]);
      assert((await sixth.connect(slowName, slow)).id);
      await stopped(sixth.child);
      const slowActor = actorOf(slow)!;
      retirement.slow = 1;
      const slowReceipt = await signOut();
      check("a space that didn't answer in the first pass is asked again with new time", retirement.slow === 0 && slowReceipt.includes('"serverRevoked":true') && !slowReceipt.includes(slowName) &&
        !record(slow) && footprint(slowActor) === "terminal", slowReceipt);
      restartChecks += checks;
      continue;
    }

    if (mode === "startup-conflict") {
      const { execFile } = await import("node:child_process");
      const { randomUUID } = await import("node:crypto");
      const { promisify } = await import("node:util");
      const { eventChannel, eventPrincipalLocation, principalKey } = await import("@cotal-ai/core");
      const { aguiFrame, runStarted, runFinished } = await import("../../../extensions/connector-core/src/agui.js");
      const { FileSubjectFrontier } = await import("../../../extensions/connector-core/src/subject-frontier.js");
      const session = "recovery-session-1", name = "startup_conflict";
      const first = await gateway([session]);
      assert((await first.connect(name, session)).id, "an actor with a fresh state root and no retained events connects");
      await stopped(first.child, "stdin");
      const { actor, lifecycleUid } = record(session)!.remote.material!;
      const dir = recordDir(session);
      const bearer = [process.execPath, ...process.execArgv, import.meta.filename, "agent-bearer", "--exchange-url", `${authority.base}/s/${space}`,
        "--space", space, "--owner", owner, "--actor", actor, "--token-file", join(dir, "actor.token")];
      const writer = new CotalEndpoint({ space, servers, bearer: async () => (await promisify(execFile)(bearer[0]!, bearer.slice(1), { env: nativeEnv })).stdout.trim(),
        sentinelCreds, lifecycleUid, channels: [], consume: false, registerPresence: false, watchPresence: false,
        watchChannels: false, card: { owner, actor, name, kind: "agent" } });
      endpoints.push(writer);
      await writer.start();
      const channel = eventChannel({ owner, actor });
      const run = { threadId: session, runId: randomUUID(), timestamp: Date.now() };
      const frame = aguiFrame({ ...run, epoch: randomUUID(), seq: 0, events: [runStarted(run), runFinished(run)] });
      const { ack } = await writer.multicastExpecting({ channel, parts: [{ ...frame }], id: randomUUID(), expectedLastSubjectSeq: 0 });
      assert(ack.seq > 0, "the broker retained an event on this actor's channel");
      await writer.stop();
      const workspaceRoot = join(home, "empty-event-state");
      mkdirSync(workspaceRoot);
      const cli = join(home, "retained-event-provision.cjs");
      const env = { COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_NAME: name, COTAL_TLS: "0",
        COTAL_OWNER: owner, COTAL_ACTOR: actor, COTAL_LIFECYCLE_UID: lifecycleUid,
        COTAL_SENTINEL_CREDS: join(dir, "sentinel.creds"), COTAL_BEARER_CMD: JSON.stringify(bearer), COTAL_ALLOW_PUBLISH: channel,
        COTAL_WORKSPACE_ROOT: workspaceRoot, COTAL_EVENTS: "1", COTAL_EVENTS_REQUIRED: "1" };
      const savedRoot = join(home, "acknowledged-event-state");
      const principal = principalKey(owner, actor).key;
      const location = eventPrincipalLocation({ workspaceRoot: savedRoot, space, principal });
      mkdirSync(location.principalDir, { recursive: true });
      const frontier = await FileSubjectFrontier.open(location.subjectPath, { space, principal });
      await frontier.advance(ack.seq);
      const selectRoot = (stateRoot: string) => writeFileSync(cli,
        `console.log(JSON.stringify(process.argv[3] === "provision" ? ${JSON.stringify({ ok: true, env: { ...env, COTAL_WORKSPACE_ROOT: stateRoot } })} : { ok: true }));`);
      const failures: unknown[] = [];
      for (const native of ["claude", "codex"] as const) {
        try {
          selectRoot(workspaceRoot);
          const g = await gateway([session], deviceHome, native, [process.execPath, cli]);
          const args = native === "claude" ? { name, context: session } : { name };
          const result = await g.call("cotal_connect", args);
          check(`${native}: connect returns the event startup error`, result.error && /Cannot start events .*no acknowledged transcript frontier/.test(result.text), result.text);
          const again = await g.call("cotal_connect", args);
          check(`${native}: the same gateway serves another call`, again.error && again.text === result.text, again.text);
          selectRoot(savedRoot);
          const recovered = await g.call("cotal_connect", args);
          check(`${native}: the same gateway connects after restoring acknowledged state`,
            !recovered.error && /connection_id: \S+/.test(recovered.text), recovered.text);
          await stopped(g.child, "stdin");
          assert.equal(g.child.exitCode, 0);
        } catch (error) { failures.push(error); }
      }
      if (process.platform !== "win32") {
        try { await checkManagedClaudeConflict(env); }
        catch (error) { failures.push(error); }
        try { await checkManagedCodexConflict(env); }
        catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "personal gateway startup conflict");
      restartChecks += checks;
      continue;
    }

    if (restartMatrix) {
      retirement.driverRan = true;
      if (childMode) {
        const { startRenewalManager } = await import("./_native-child-renewal.js");
        const released = process.env.NATIVE_RESTART_LEGACY_CLI;
        const remote = findMesh(space)!;
        // The native client uses a remote registration. The Manager lives at its issuing host.
        recordMesh({ ...remote, userAuth, origin: "manual" });
        try {
          renewalManager = await startRenewalManager({ home, root, space, servers, cli: released ? [released] : [process.execPath, new URL("../../../bin/dist/cotal.js", import.meta.url).pathname],
            exchange: `${authority.base}/s/${space}`, caFile: authority.caFile });
        } finally { recordMesh(remote); }
      }
      const { observeNativeRestarts } = await import("./_native-restart-cases.js");
      const openSpace = `recovery-open-${process.pid}`;
      if (!process.env.NATIVE_RESTART_LEGACY_CLI && !renewalManager) {
        const openRoot = join(home, "open-workspace"), openPort = await pickFreePort();
        const openServers = `nats://127.0.0.1:${openPort}`;
        mkdirSync(join(openRoot, ".cotal", "agents"), { recursive: true });
        writeFileSync(join(openRoot, ".cotal", "agents", "default.md"), "---\nname: default\nsubscribe: []\n---\nLocal fixture.\n");
        openBroker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(openPort), "-sd", join(home, "open-js")], { stdio: "ignore" });
        releaseOpenBroker = teardownOnSignal(openBroker, home);
        await until(() => isReachable(openServers), "owned open broker did not bind");
        await setupSpaceStreams({ servers: openServers, space: openSpace });
        recordMesh({ space: openSpace, server: openServers, root: openRoot, mode: "open", origin: "manual", ts: new Date().toISOString() });
      }
      const corrupt = recordDir("corrupt-unrelated-session");
      const originalPins = findMesh(space)!;
      const withChangedPins = (enabled: boolean) => recordMesh(enabled ? { ...originalPins, server: "nats://127.0.0.1:1" } : originalPins);
      const withCorruptRecord = (enabled: boolean) => {
        if (!enabled) return rmSync(corrupt, { recursive: true, force: true });
        mkdirSync(corrupt, { mode: 0o700 });
        writeFileSync(join(corrupt, "identity.json"), "not a conversation record", { mode: 0o600 });
      };
      const revoke = (actor: string) => revokeManagedActor(stateDir, owner, actor);
      restartChecks += await observeNativeRestarts({ home, space, foreign, openSpace, deviceHome, sessions, gateway, stopped, record, granted, pendingOf, authority, idpUrl, signOut, withCorruptRecord, withChangedPins, revoke,
        renewal: renewalManager ? { owner, ...renewalManager, until, mode: childMode! } : undefined }, native, group);
      continue;
    }

    if (mode === "cleanup") {
      retirement.driverRan = true;
      const session = "recovery-session-1";
      const first = await gateway([session]);
      const old = await first.connect("cleanup_first", session);
      assert(old.id, old.text);
      const actor = actorOf(session)!;
      await stopped(first.child);
      await cliProvision(["provision", "--space", foreign, "--name", "cleanup_other_space", "--session", session, "--events"]);
      const otherSpace = record(session, foreign)?.remote.material?.actor;
      assert(otherSpace && footprint(otherSpace) === "live");
      const next = await gateway([session]);
      const current = await next.connect("cleanup_second", session);
      assert(current.id, current.text);
      const departed = await next.call("cotal_disconnect", { connection_id: current.id });
      await stopped(next.child);

      const abandonedSession = "recovery-session-2";
      const abandoned = await gateway([abandonedSession]);
      const waiting = await abandoned.call("cotal_connect", { name: "cleanup_abandoned", context: abandonedSession });
      assert(pendingOf(waiting.text), waiting.text);
      await stopped(abandoned.child);
      await cliVia(["reap", "--space", space]);
      const siblingRetired = !await granted(actor);
      const abandonedReaped = !record(abandonedSession);
      console.log(JSON.stringify({ siblingRetired, abandonedReaped, disconnect: departed.text }));
      assert(!departed.error && siblingRetired && !record(session), departed.text);
      assert(!record(session, foreign) && footprint(otherSpace) === "terminal", "disconnect must retire the other space's approval");
      assert(abandonedReaped, "the dead consumer's pending request should be reaped");

      const unclaimedSession = "recovery-session-3";
      const unclaimed = await gateway([unclaimedSession]);
      const request = pendingOf((await unclaimed.call("cotal_connect", { name: "cleanup_unclaimed", context: unclaimedSession })).text);
      assert(request);
      authority.decide(request.requestId, { approve: EMPTY });
      await until(() => !!record(unclaimedSession)?.remote.material, "the watcher did not collect approved material");
      const unclaimedActor = actorOf(unclaimedSession)!;
      assert(!existsSync(join(recordDir(unclaimedSession), "actor.token")));
      await stopped(unclaimed.child, "SIGKILL");
      await cliVia(["reap", "--space", space]);
      assert(!record(unclaimedSession) && !await granted(unclaimedActor), "the dead consumer never claimed the approved identity");

      const { createAppHost } = await import("../../../extensions/connector-claude-code/src/app-host.js");
      const stoppedSession = "recovery-session-4", stoppedName = "cleanup_release_retry";
      const transcript = sessions.get(stoppedSession)!;
      const host = createAppHost({ cotal: () => [process.execPath, ...process.execArgv, import.meta.filename], cwd: root,
        env: { ...childEnv, HOME: deviceHome, USERPROFILE: deviceHome, LOCALAPPDATA: deviceHome } });
      const start = () => host.nativeEvent({ hook_event_name: "SessionStart", session_id: stoppedSession, transcript_path: transcript, cwd: root });
      const login = loadIdpSession(home, idpUrl)!;
      saveIdpSession(home, idpUrl, { token: login.token, expiresAt: login.expiresAt });
      try {
        await start();
        await assert.rejects(host.open("local", stoppedName, stoppedSession), { name: "ApprovalRequired" });
        authority.decide(authority.pending(stoppedName)[0]!.requestId, { approve: EMPTY });
        await host.open("local", stoppedName, stoppedSession);
        const original = record(stoppedSession)!;
        assert(!original.proof && original.remote.material);
        const deletes = counts.deletes;
        const lock = acquireLock(`${recordDir(stoppedSession)}.lock`, { waitMs: 0 });
        try {
          await assert.rejects(host.nativeEvent({ hook_event_name: "SessionEnd", session_id: stoppedSession }), /cleanup is not finished/);
          assert(existsSync(join(recordDir(stoppedSession), "actor.token")), "the first release did not run under the held lock");
        } finally { lock.release(); }
        await start();
        await assert.rejects(host.open("local", stoppedName, stoppedSession), /has no resume proof.*another name/);
        assert.equal(counts.deletes, deletes, "a release retry must not call retirement");
        assert.deepEqual(record(stoppedSession)?.remote.material, original.remote.material);
        assert(await granted(original.remote.material.actor));
        assert(!existsSync(join(recordDir(stoppedSession), "actor.token")), "reconnect retried the release");
        console.log("  ✓ Claude SessionEnd release failure retries release without retiring the saved approval");
      } finally { saveIdpSession(home, idpUrl, login); await host.closeAll(); }
      continue;
    }

    if (mode === "retry-signout") {
      const session = "recovery-session-1";
      const g = await gateway([session]);
      const connected = await g.connect("logout_retry_fixture", session);
      assert(connected.id, connected.text);
      const actor = actorOf(session)!;
      await stopped(g.child);
      retirement.driverRan = true;
      const signInCase = process.argv.includes("--next-sign-in");
      authority.availability.retirement = false;
      authority.availability.retirementFailures = signInCase ? 100 : 1;
      const attempts = counts.retirementAttempts;
      const receipt = await signOut();
      console.log(JSON.stringify({ attemptsBeforeRevoke: retirementAttemptsAtRevocation - attempts, revoked: receipt.includes('"serverRevoked":true'), retained: Boolean(record(session)), live: await granted(actor) }));
      if (signInCase) {
        assert(record(session) && await granted(actor));
        authority.availability.retirement = true;
        authority.availability.humanSession = true;
        const before = counts.retirementAttempts;
        const fresh = spawn(process.execPath, ["bin/dist/cotal.js", "login", "--idp", idpUrl, "--no-browser", "--plain"],
          { cwd: new URL("../../../", import.meta.url), env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        fresh.stdout.on("data", chunk => { output += chunk; });
        fresh.stderr.on("data", chunk => { output += chunk; });
        assert.equal((await once(fresh, "exit"))[0], 0, output);
        console.log(JSON.stringify({ freshLogin: Boolean(loadIdpSession(home, idpUrl)), retirementAttemptsAtNextSignIn: counts.retirementAttempts - before, retained: Boolean(record(session)), live: await granted(actor) }));
        assert.equal(counts.retirementAttempts - before, 1, "the next sign-in must retry the kept request");
      } else assert.equal(retirementAttemptsAtRevocation - attempts, 2, "a temporary refusal must be retried before the provider revokes");
      assert(!record(session) && !await granted(actor));
      continue;
    }

    // The space's registration on this computer moves to a second address of the same authority,
    // which the approvals made at the first address never saw.
    if (mode === "moved-registration") {
      retirement.driverRan = true;
      const { request: httpsRequest } = await import("node:https");
      const session = "recovery-session-1", name = "moved_pinned";
      const rebuilt = "recovery-session-2", rebuiltName = "moved_rebuilt";
      const identityFile = (id: string) => join(recordDir(id), "identity.json");
      const connectionOf = (text: string) => /connection_id: (\S+)/.exec(text)?.[1];
      const read = (id: string) => readFileSync(identityFile(id), "utf8");
      const probe = (url: string) => new Promise<{ status?: number; space?: unknown }>((resolve, reject) => {
        const req = httpsRequest(url, { ca: readFileSync(authority.caFile) }, (res) => {
          let body = "";
          res.on("data", (part) => { body += String(part); });
          res.on("end", () => {
            let space: unknown;
            try { space = (JSON.parse(body) as { space?: unknown }).space; } catch { space = undefined; }
            resolve({ status: res.statusCode, space });
          });
        });
        req.on("error", reject);
        req.end();
      });

      const proofless = "recovery-session-3", prooflessName = "moved_proofless";
      const first = await gateway([session, rebuilt, proofless]);
      const opened = await first.connect(name, session);
      const openedRebuilt = await first.connect(rebuiltName, rebuilt);
      // A sign-in that names no account gets an approval with no resume proof, as before 0.183.0.
      const login = loadIdpSession(home, idpUrl)!;
      saveIdpSession(home, idpUrl, { token: login.token, expiresAt: login.expiresAt });
      const openedProofless = await first.connect(prooflessName, proofless);
      saveIdpSession(home, idpUrl, login);
      assert(opened.id && openedRebuilt.id && openedProofless.id, `${opened.text} ${openedRebuilt.text} ${openedProofless.text}`);
      const actor = actorOf(session)!, rebuiltActor = actorOf(rebuilt)!, prooflessActor = actorOf(proofless)!;
      const lifecycle = record(session)!.remote.material!.lifecycleUid;
      await stopped(first.child, "SIGKILL");
      assert(!("proof" in (JSON.parse(read(proofless)) as object)), "the account-less sign-in saved an approval without a resume proof");
      const pinnedUrl = (JSON.parse(read(session)) as { retirementTarget?: { userAuth?: { endpoints?: { url?: string } } } })
        .retirementTarget?.userAuth?.endpoints?.url;
      assert(pinnedUrl, "the saved approval stored the registration it was approved under");
      // An approval saved before original pins were stored names its registration only through the
      // exchange address its identity was issued at.
      const older = JSON.parse(read(rebuilt)) as Record<string, unknown>;
      delete older.retirementTarget;
      writeFileSync(identityFile(rebuilt), JSON.stringify(older), { mode: 0o600 });
      const saved = { pinned: read(session), rebuilt: read(rebuilt), proofless: read(proofless) };

      const registered = findMesh(space)!;
      const movedExchange = `${authority.altBase}/s/${space}`;
      const moveTo = (url: string, extra: { sentinelCredsPath?: string } = {}) => recordMesh({ ...registered,
        userAuth: { ...registered.userAuth!, endpoints: { ...registered.userAuth!.endpoints, url }, ...extra } });
      moveTo(movedExchange);
      const reachable = await probe(`${movedExchange}/.well-known/cotal-mesh`);
      check("the moved registration names another address that serves this space from the same authority",
        reachable.status === 200 && reachable.space === space && movedExchange !== pinnedUrl, reachable);

      const requests = authority.requests.size;
      const second = await gateway([session]);
      const posts = counts.posts, issues = counts.issues, probes = counts.resumeProbes, alternate = counts.alternate;
      const stale = await second.call("cotal_connection_status", { connection_id: opened.id! });
      const resumed = await second.call("cotal_connect", { name, context: session });
      const resumedId = connectionOf(resumed.text);
      check("an approved conversation resumes at the address it was approved under after the registration moves",
        !resumed.error && resumedId && !pendingOf(resumed.text) && authority.requests.size === requests && counts.posts === posts &&
        counts.issues === issues && counts.resumeProbes === probes + 1 && counts.alternate === alternate &&
        actorOf(session) === actor && record(session)?.remote.material?.lifecycleUid === lifecycle, resumed.text);
      check("the live check agrees with the resume for a record that resumed at its original pins",
        stale.error && stale.text.includes("CONNECTION_REQUIRED") && stale.text.includes("Saved approval:") &&
        stale.text.includes(`name ${JSON.stringify(name)}`) && counts.alternate === alternate, stale.text);
      await stopped(second.child, "SIGKILL");

      const retained = read(session);
      const third = await gateway([session]);
      authority.availability.unavailableSpace = space;
      const down = await third.call("cotal_connect", { name, context: session });
      check("the approved address no longer serving refuses the resume and keeps the saved identity",
        down.error && !pendingOf(down.text) && down.text.includes("did not confirm the saved authority") &&
        down.text.includes("The saved identity was retained") && read(session) === retained &&
        authority.requests.size === requests && await granted(actor), down.text);
      delete authority.availability.unavailableSpace;
      await stopped(third.child, "SIGKILL");

      const fourth = await gateway([rebuilt]);
      const rebuiltProbes = counts.resumeProbes, rebuiltAlternate = counts.alternate;
      const rebuiltResume = await fourth.call("cotal_connect", { name: rebuiltName, context: rebuilt });
      check("an approval saved without original pins rebuilds them from its own exchange address and resumes",
        !rebuiltResume.error && connectionOf(rebuiltResume.text) && !pendingOf(rebuiltResume.text) &&
        authority.requests.size === requests && actorOf(rebuilt) === rebuiltActor &&
        counts.resumeProbes === rebuiltProbes + 1 && counts.alternate === rebuiltAlternate &&
        !("retirementTarget" in (JSON.parse(read(rebuilt)) as object)), rebuiltResume.text);
      await stopped(fourth.child, "SIGKILL");

      writeFileSync(identityFile(rebuilt), saved.rebuilt, { mode: 0o600 });
      const fifth = await gateway([rebuilt]);
      authority.availability.unavailableSpace = space;
      const rebuiltDown = await fifth.call("cotal_connect", { name: rebuiltName, context: rebuilt });
      check("original pins that cannot be read keep the saved identity and ask for a fresh conversation",
        rebuiltDown.error && !pendingOf(rebuiltDown.text) && read(rebuilt) === saved.rebuilt &&
        rebuiltDown.text.includes("does not currently offer resume at the saved authority and trust pins") &&
        authority.requests.size === requests && await granted(rebuiltActor), rebuiltDown.text);
      delete authority.availability.unavailableSpace;
      await stopped(fifth.child, "SIGKILL");

      // Retirement searches other credential paths for an older record. Resume takes only the path
      // the rebuilt pins name, so a space whose credential file moved asks for fresh approval.
      moveTo(movedExchange, { sentinelCredsPath: join(home, "moved-sentinel.creds") });
      const sixth = await gateway([rebuilt]);
      const otherPath = await sixth.call("cotal_connect", { name: rebuiltName, context: rebuilt });
      check("rebuilt pins that name another credential path are refused rather than searched",
        otherPath.error && !pendingOf(otherPath.text) && read(rebuilt) === saved.rebuilt &&
        otherPath.text.includes("does not currently offer resume at the saved authority and trust pins") &&
        authority.requests.size === requests && await granted(rebuiltActor), otherPath.text);
      moveTo(movedExchange);
      await stopped(sixth.child, "SIGKILL");

      const tampered = JSON.parse(saved.pinned) as { retirementTarget: { server: string } };
      tampered.retirementTarget.server = "nats://127.0.0.1:1";
      writeFileSync(identityFile(session), JSON.stringify(tampered), { mode: 0o600 });
      const seventh = await gateway([session]);
      const unmatched = await seventh.call("cotal_connection_status", { connection_id: opened.id! });
      const refused = await seventh.call("cotal_connect", { name, context: session });
      check("stored pins that do not match the saved trust are refused, and the live check agrees",
        refused.error && !pendingOf(refused.text) && read(session) === JSON.stringify(tampered) &&
        refused.text.includes("does not currently offer resume at the saved authority and trust pins") &&
        !unmatched.text.includes("Saved approval:") && authority.requests.size === requests && await granted(actor),
        `${refused.text} ${unmatched.text}`);
      await stopped(seventh.child, "SIGKILL");

      // Guards, green on either implementation: the approved registration carries a resume and
      // nothing else, so a request that is not one asks at the registration this computer records.
      writeFileSync(identityFile(session), saved.pinned, { mode: 0o600 });
      const guardPosts = counts.posts, guardAlternate = counts.alternate;
      const eighth = await gateway([session]);
      const renamed = await eighth.call("cotal_connect", { name: `${name}_new`, context: session });
      check("a changed name under a moved registration is refused without a request at either address",
        renamed.error && !pendingOf(renamed.text) && read(session) === saved.pinned &&
        renamed.text.includes("does not currently offer resume at the saved authority and trust pins") &&
        authority.requests.size === requests && counts.posts === guardPosts && counts.alternate === guardAlternate, renamed.text);
      await stopped(eighth.child, "SIGKILL");

      const ninth = await gateway([proofless]);
      const withoutProof = await ninth.call("cotal_connect", { name: prooflessName, context: proofless });
      check("an approval with no resume proof is refused under a moved registration",
        withoutProof.error && !pendingOf(withoutProof.text) && read(proofless) === saved.proofless &&
        withoutProof.text.includes("does not currently offer resume at the saved authority and trust pins") &&
        authority.requests.size === requests && counts.posts === guardPosts && counts.alternate === guardAlternate &&
        await granted(prooflessActor), withoutProof.text);
      await stopped(ninth.child, "SIGKILL");
      recordMesh(registered);
      console.log(`personal-native-recovery: ${checks} moved-registration checks passed`);
      continue;
    }

    const g1 = await gateway(["recovery-session-1", "recovery-session-2"]);
    const asked = await g1.call("cotal_connect", { name: "recover_a", context: "recovery-session-1" });
    const pending = pendingOf(asked.text);
    check("a new conversation waits for the person, with no connection_id, issued identity or saved secret",
      !asked.error && pending?.name === "recover_a" && pending.approval.url === `${authority.base}/approve/${pending.approval.id}` &&
      !/connection_id:/.test(asked.text) && counts.issues === 0 && record("recovery-session-1")?.remote.material === undefined &&
      !existsSync(join(recordDir("recovery-session-1"), "actor.token")), asked.text);
    const waiting = await g1.call("cotal_connect", { name: "recover_a", context: "recovery-session-1" });
    check("connecting again before the decision replays the same request and still issues nothing",
      pendingOf(waiting.text)?.requestId === pending!.requestId && counts.issues === 0 && counts.posts === 2, waiting.text);
    authority.decide(pending!.requestId, { approve: EMPTY });
    const first = await g1.connect("recover_a", "recovery-session-1");
    const firstActor = actorOf("recovery-session-1")!;
    check("once the person approves, the conversation connects through the real gateway, plumbing and exchange with its granted actor",
      !first.error && first.id && firstActor && counts.issues === 1 && await granted(firstActor), first.text);

    if (resumeCases) {
      retirement.driverRan = true;
      const session = "recovery-session-1", name = "recover_a";
      const before = record(session)!;
      const original = readFileSync(join(recordDir(session), "identity.json"), "utf8");
      const originalProof = readFileSync(join(recordDir(session), "actor.token"), "utf8");
      check("the saved conversation proof is owner-private and contains no raw actor token", originalProof.startsWith("cotal-conversation-resume-v1:") &&
        (process.platform === "win32" || (statSync(join(recordDir(session), "actor.token")).mode & 0o077) === 0));
      await stopped(g1.child);
      const g2 = await gateway([session]);
      const old = await g2.call("cotal_connection_status", { connection_id: first.id });
      check("the former MCP connection ID remains process-local", old.error && old.text.includes("CONNECTION_REQUIRED"));
      const resumed = await g2.call("cotal_connect", { name, context: session });
      const id = /connection_id: (\S+)/.exec(resumed.text)?.[1];
      check("same native session and selection take back the exact actor and lifecycle without approval",
        !resumed.error && id && id !== first.id && !pendingOf(resumed.text) && counts.issues === 1 &&
        record(session)?.remote.material?.lifecycleUid === before.remote.material?.lifecycleUid && actorOf(session) === firstActor, resumed.text);
      check("the resumed MCP connection is live", !(await g2.call("cotal_connection_status", { connection_id: id })).error);
      const sibling = "recovery-session-2";
      const siblingGateway = await gateway([sibling]);
      const foreignContext = await siblingGateway.call("cotal_connect", { name, context: session });
      check("the second native host cannot select the first host's conversation ID", foreignContext.error &&
        foreignContext.text.includes("has not bound its lifecycle"), foreignContext.text);
      const heldWhileLive = await siblingGateway.call("cotal_connect", { name, context: sibling });
      check("a fork cannot use the original's name while the original is connected", heldWhileLive.error &&
        !pendingOf(heldWhileLive.text) && heldWhileLive.text.includes("the earlier conversation still holds it") &&
        !(await g2.call("cotal_connection_status", { connection_id: id })).error && await granted(firstActor), heldWhileLive.text);
      mkdirSync(recordDir(sibling), { mode: 0o700 });
      const copied = { ...JSON.parse(original), session: sibling };
      writeFileSync(join(recordDir(sibling), "identity.json"), JSON.stringify(copied), { mode: 0o600 });
      writeFileSync(join(recordDir(sibling), "actor.token"), originalProof, { mode: 0o600 });
      const wrongConversation = await siblingGateway.call("cotal_connect", { name, context: sibling });
      check("a copied proof cannot join from another native conversation", wrongConversation.error && !pendingOf(wrongConversation.text) &&
        wrongConversation.text.includes("the earlier conversation still holds it") && counts.issues === 1, wrongConversation.text);
      rmSync(recordDir(sibling), { recursive: true });
      const disconnected = await g2.call("cotal_disconnect", { connection_id: id });
      check("explicit disconnect removes the proof and retires the original lifecycle", !disconnected.error &&
        !existsSync(recordDir(session)) && !await granted(firstActor) && footprint(firstActor) === "terminal", disconnected.text);
      await stopped(g2.child);
      await stopped(siblingGateway.child);

      const restore = () => {
        mkdirSync(recordDir(session), { mode: 0o700 });
        writeFileSync(join(recordDir(session), "identity.json"), original, { mode: 0o600 });
        writeFileSync(join(recordDir(session), "actor.token"), originalProof, { mode: 0o600 });
      };
      restore();
      const copiedGateway = await gateway([session], copiedHome);
      const moved = await copiedGateway.call("cotal_connect", { name, context: session });
      check("a copied proof without the original device key starts a new approval, not a session", !moved.error &&
        !!pendingOf(moved.text) && moved.text.includes("saved approval could not be used") && counts.issues === 1, moved.text);
      await stopped(copiedGateway.child);
      rmSync(replacementDir(session, before.requestId), { recursive: true, force: true });
      rmSync(recordDir(session), { recursive: true });
      restore();
      const g3 = await gateway([session]);
      const retired = await g3.call("cotal_connect", { name, context: session });
      check("the authority refuses a restored proof after explicit disconnect and explains the fresh request",
        !retired.error && !!pendingOf(retired.text) && retired.text.includes("authority did not accept the saved approval") && counts.issues === 1, retired.text);
      const fresh = await g3.connect(name, session);
      const freshActor = [...authority.requests.values()].find((r) => r.label === name && r.phase === "live")!.actor!;
      check("fresh approval after disconnect creates a different identity", !fresh.error && freshActor !== firstActor && counts.issues === 2, fresh.text);
      await stopped(g3.child, "SIGKILL");
      revokeManagedActor(stateDir, owner, freshActor);
      const g4 = await gateway([session]);
      const revokeReplies: number[] = [];
      authority.resumeObservation.onReply = (status) => { revokeReplies.push(status); };
      const revoked = await g4.call("cotal_connect", { name, context: session });
      delete authority.resumeObservation.onReply;
      check("authority revocation after a crash sends the conversation through fresh approval after exactly two refusals", !revoked.error &&
        revokeReplies.join(",") === "401,401" && !await granted(freshActor) &&
        !!pendingOf(revoked.text) && revoked.text.includes("authority did not accept the saved approval") && counts.issues === 2, revoked.text);
      const approvedAgain = await g4.connect(name, session);
      assert(approvedAgain.id, approvedAgain.text);
      await stopped(g4.child);
      const g5 = await gateway([session]);
      const changed = await g5.call("cotal_connect", { name, context: session, channels: [{ channel: "team", access: "read" }] });
      check("a different selection cannot reuse a held name", changed.error && !pendingOf(changed.text) &&
        changed.text.includes("the earlier conversation still holds it") && counts.issues === 3 && !!actorOf(session), changed.text);
      const unchanged = await g5.connect(name, session);
      assert(unchanged.id, unchanged.text);
      const recoverySession = "recovery-session-3", recoveryName = "recover_logout";
      await stopped(g5.child);
      const g6 = await gateway([recoverySession]);
      assert((await g6.connect(recoveryName, recoverySession)).id);
      const oldActor = actorOf(recoverySession)!;
      await stopped(g6.child);

      const g7 = await gateway([recoverySession]);
      const login = loadIdpSession(home, idpUrl)!;
      const recoveryFile = join(recordDir(recoverySession), "identity.json");
      const ready = readFileSync(recoveryFile, "utf8");
      const probes = counts.resumeProbes;
      const requestsBeforeSwitch = counts.posts;
      saveIdpSession(home, idpUrl, { ...login, sub: "different-recovery-account", token: "different-fixture-session" });
      const otherAccount = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("another account of the same provider cannot probe, replace or change the saved approval", otherAccount.error &&
        otherAccount.text.includes("approved by another account") && counts.resumeProbes === probes && counts.posts === requestsBeforeSwitch &&
        readFileSync(recoveryFile, "utf8") === ready && await granted(oldActor), otherAccount.text);
      const switchNotice = previousAccountConversationsNotice(home, idpUrl, login.sub!);
      const noticeHome = mkdtempSync(join(home, "notice-"));
      const parsedReady = JSON.parse(ready) as Record<string, unknown> & { remote: Record<string, unknown> };
      for (const providerUrl of ["https://cotal.cloud/api/auth", "https://cloud.cotal.ai/api/auth"]) {
        const providerDir = join(noticeHome, createHash("sha256").update(providerUrl).digest("hex"));
        mkdirSync(join(providerDir, "app-identities", "a".repeat(64)), { recursive: true, mode: 0o700 });
        writeFileSync(join(providerDir, "app-identities", "a".repeat(64), "identity.json"), JSON.stringify({
          ...parsedReady, accountKey: conversationAccountKey(providerUrl, "sub-a"),
          remote: { ...parsedReady.remote, idpUrl: providerUrl },
        }), { mode: 0o600 });
      }
      const cloudDefaultNotice = previousAccountConversationsNotice(join(noticeHome, createHash("sha256").update("https://cotal.cloud/api/auth").digest("hex")), "https://cotal.cloud/api/auth", "sub-a");
      const cloudAltNotice = previousAccountConversationsNotice(join(noticeHome, createHash("sha256").update("https://cloud.cotal.ai/api/auth").digest("hex")), "https://cloud.cotal.ai/api/auth", "sub-a");
      check("switching accounts counts the previous account's remaining approvals and names matching provider commands",
        switchNotice === `This computer still holds 4 conversation approvals for the previous account or with no recorded account at its provider. Sign in to the previous account with \`cotal login --idp ${idpUrl}\` and run \`cotal logout --idp ${idpUrl}\`, or revoke them at the space authority, to end them.` &&
        cloudDefaultNotice?.includes("with `cotal login` and run `cotal logout`,") === true &&
        cloudAltNotice?.includes("with `cotal login --idp https://cloud.cotal.ai/api/auth` and run `cotal logout --idp https://cloud.cotal.ai/api/auth`,") === true &&
        previousAccountConversationsNotice(home, idpUrl, "different-recovery-account") === undefined,
        { switchNotice, cloudDefaultNotice, cloudAltNotice });
      saveIdpSession(home, idpUrl, { ...login, expiresAt: 1 });
      authority.availability.humanSession = false;
      const expired = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("a login the provider rejects cannot resume a ready approval", expired.error && expired.text.includes("Sign in again") && actorOf(recoverySession) === oldActor, expired.text);
      authority.availability.humanSession = true;
      saveIdpSession(home, idpUrl, login);
      authority.availability.resumeReply = { status: 429, retryAfter: "37" };
      const throttled = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("a throttled resume reports the authority's wait and keeps the original approval", throttled.error &&
        throttled.text.includes("Wait at least 37 seconds") && readFileSync(recoveryFile, "utf8") === ready, throttled.text);
      for (const retryAfter of ["-5", "1.5", "0", "99999999999999", "tomorrow"]) {
        authority.availability.resumeReply = { status: 429, retryAfter };
        const malformed = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
        check(`a Retry-After of ${JSON.stringify(retryAfter)} is treated as absent and keeps the original approval`, malformed.error &&
          malformed.text.includes("Wait before trying again") && !malformed.text.includes("at least 0 seconds") &&
          !/at least \d+ seconds/.test(malformed.text) && readFileSync(recoveryFile, "utf8") === ready, malformed.text);
      }
      authority.availability.resumeReply = { status: 503 };
      const unavailable = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("a resume outage asks the caller to wait and does not replace the approval", unavailable.error &&
        unavailable.text.includes("Wait before trying again") && readFileSync(recoveryFile, "utf8") === ready, unavailable.text);
      delete authority.availability.resumeReply;
      authority.availability.resume = false;
      const unsupported = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("missing resume discovery keeps the live approval and saved record", unsupported.error && !pendingOf(unsupported.text) && unsupported.text.includes("the earlier conversation still holds it") &&
        await granted(oldActor) && record(recoverySession)?.state === "ready", unsupported.text);
      authority.availability.resume = true;
      const keyFile = join(deviceHome, process.platform === "win32" ? "Cotal" : ".cotal", "conversation-device", "key");
      rmSync(keyFile);
      authority.availability.retirement = false;
      const blocked = await g7.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("lost device key cannot reuse the original grant or held name", blocked.error && !pendingOf(blocked.text) &&
        record(recoverySession)?.state === "ready" && await granted(oldActor) && authority.pending(recoveryName).length === 0, blocked.text);
      authority.availability.retirement = true;
      const afterKeyLoss = await g7.connect(`${recoveryName}_new`, recoverySession);
      const replacement = [...authority.requests.values()].find((r) => r.label === `${recoveryName}_new` && r.actor)!.actor!;
      check("lost device key connects only a newly approved actor", !afterKeyLoss.error && replacement !== oldActor &&
        await granted(oldActor) && footprint(oldActor) === "live" && await granted(replacement), afterKeyLoss.text);
      await stopped(g7.child);

      authority.availability.retirement = false;
      const attemptsBeforeLocal = counts.retirementAttempts;
      const localLogout = await signOut(true);
      check("local sign-out clears the login, attempts no retirement and says conversations were not checked", localLogout.includes('"serverRevoked":false') &&
        localLogout.includes('"conversationCheck":"unavailable"') && !loadIdpSession(home, idpUrl) && counts.retirementAttempts === attemptsBeforeLocal &&
        record(recoverySession)?.state === "ready" && await granted(replacement), localLogout);
      const g8 = await gateway([recoverySession]);
      const loggedOut = await g8.call("cotal_connect", { name: recoveryName, context: recoverySession });
      check("reopening after sign-out asks for sign-in without resuming or issuing", loggedOut.error && loggedOut.text.includes("Sign in again") &&
        record(recoverySession)?.state === "ready" && !authority.pending(recoveryName).length, loggedOut.text);
      await stopped(g8.child);
      saveIdpSession(home, idpUrl, login);
      const attemptsBeforeLogout = counts.retirementAttempts;
      const revokingLogout = await signOut();
      check("provider-revoking logout reports failed retirements but still revokes and clears the login", revokingLogout.includes('"serverRevoked":true') &&
        revokingLogout.includes("unconfirmedConversations") && revokingLogout.includes(recoveryName) && !loadIdpSession(home, idpUrl) &&
        idpSignOuts === 1 && retirementAttemptsAtRevocation > attemptsBeforeLogout && await granted(replacement), revokingLogout);
      authority.availability.retirement = true;
      authority.availability.humanSession = true;
      saveIdpSession(home, idpUrl, login);
      const replacementPath = replacementDir(recoverySession, record(recoverySession)!.requestId);
      const replacementRequest = JSON.parse(readFileSync(join(replacementPath, "identity.json"), "utf8")).requestId;
      const setAside = join(home, "app-identities", `unconfirmed-${replacementRequest}-0000000000000000`);
      renameSync(replacementPath, setAside);
      const unboundActor = await checkUnboundApproval();
      const manualMesh = findMesh(space)!;
      const catalogOwner = deleteIdpSpaceCatalog(home, idpUrl, login.sub!);
      recordMesh({ ...manualMesh, origin: "catalog", catalogOwner });
      const attemptsBeforeCatalog = counts.retirementAttempts;
      const catalogLogout = await signOut();
      check("logout retires exact lifecycles before removing the catalog registration and revoking the login", catalogLogout.includes(space) &&
        !catalogLogout.includes("unconfirmedConversations") && !findMesh(space) && !loadIdpSession(home, idpUrl) && idpSignOuts === 2 &&
        retirementAttemptsAtRevocation > attemptsBeforeCatalog && retirementAttemptsAtRevocation === counts.retirementAttempts, catalogLogout);
      check("sign-out retires a live lifecycle in a round-one set-aside folder", !existsSync(setAside) &&
        !await granted(replacement) && footprint(replacement) === "terminal");
      check("sign-out retires a saved proof whose account was not recorded", !await granted(unboundActor) && footprint(unboundActor) === "terminal");
      recordMesh(manualMesh);
      authority.availability.humanSession = true;
      saveIdpSession(home, idpUrl, login);
      authority.availability.resume = false;
      const gProofless = await gateway(["recovery-session-5"]);
      const prooflessConn = await gProofless.connect("recover_proofless_setaside", "recovery-session-5");
      assert(prooflessConn.id);
      authority.availability.resume = true;
      const prooflessActor = actorOf("recovery-session-5")!;
      assert(!("proof" in JSON.parse(readFileSync(join(recordDir("recovery-session-5"), "identity.json"), "utf8"))));
      recordMesh({ ...manualMesh, server: "nats://127.0.0.1:1" });
      authority.availability.humanSession = false;
      await gProofless.call("cotal_disconnect", { connection_id: prooflessConn.id });
      await stopped(gProofless.child);
      recordMesh(manualMesh);
      const prooflessSetAside = recordDir("recovery-session-5");
      assert(existsSync(join(prooflessSetAside, "identity.json")));
      authority.availability.humanSession = true;
      authority.availability.retirement = false;
      const firstProoflessLogout = await signOut();
      check("a temporary sign-out failure reports a proofless record and keeps its live lifecycle for retry",
        firstProoflessLogout.includes("unconfirmedConversations") && firstProoflessLogout.includes("recover_proofless_setaside") &&
        existsSync(join(prooflessSetAside, "identity.json")) && await granted(prooflessActor) && footprint(prooflessActor) === "live",
        firstProoflessLogout);
      authority.availability.retirement = true;
      authority.availability.humanSession = true;
      saveIdpSession(home, idpUrl, login);
      const secondProoflessLogout = await signOut();
      check("the next sign-out retries a proofless record and finishes its retirement",
        !secondProoflessLogout.includes("unconfirmedConversations") && !existsSync(prooflessSetAside) &&
        !await granted(prooflessActor) && footprint(prooflessActor) === "terminal",
        secondProoflessLogout);
      authority.availability.humanSession = true;
      saveIdpSession(home, idpUrl, login);
      await checkResumeAuthorityReads();
      console.log(`personal-native-recovery: ${checks} real-broker resume checks passed`);
    } else {
    // The reported sequence: disconnect while the authority reports retirement pending, then
    // every route the conversation can take next.
    const disconnect = await g1.call("cotal_disconnect", { connection_id: first.id });
    const stale = await g1.call("cotal_connection_status", { connection_id: first.id });
    const reconnect = await g1.connect("recover_a", "recovery-session-1");
    const retry = await g1.call("cotal_disconnect", { connection_id: first.id });
    for (const [label, result] of Object.entries({ disconnect, stale, reconnect, retry }))
      console.log(`    ${label}: ${result.error ? "error" : "ok"}: ${result.text.replace(/\s+/g, " ")}`);
    check("pending disconnect reports the authority phase and how to retry", disconnect.error && disconnect.text.includes('"retired"') && /cotal_disconnect|cotal_connect/.test(disconnect.text), disconnect.text);
    check("access is revoked while the saved lifecycle and secret stay for exact retry",
      !await granted(firstActor) && record("recovery-session-1")?.state === "retiring" && existsSync(join(recordDir("recovery-session-1"), "actor.token")));
    check("other tools report the same disconnected pending state instead of a missing connection",
      stale.error && stale.text.includes('"retired"') && !stale.text.includes("CONNECTION_REQUIRED"), stale.text);
    check("reconnecting retries that retirement and reports the same pending state",
      reconnect.error && reconnect.text.includes('"retired"') && !reconnect.text.includes("already has a connection"), reconnect.text);
    check("pending retries are immediate and never request a replacement identity", retry.error && retry.text.includes('"retired"') && counts.deletes === 3 && counts.issues === 1, counts);

    retirement.driverRan = true;
    const second = await g1.connect("recover_a", "recovery-session-1");
    check("reconnect succeeds after terminal retirement with a fresh lifecycle",
      !second.error && actorOf("recovery-session-1") !== firstActor && footprint(firstActor) === "terminal" && counts.issues === 2, second.text);

    // Gateway restart: shutdown leaves pending retirements, and a new gateway recovers them.
    const other = await g1.connect("recover_b", "recovery-session-2");
    const otherActor = actorOf("recovery-session-2")!;
    retirement.driverRan = false;
    await g1.call("cotal_disconnect", { connection_id: second.id });
    await g1.call("cotal_disconnect", { connection_id: other.id });
    await stopped(g1.child);
    check("shutdown with pending retirement retains both saved lifecycles",
      record("recovery-session-1")?.state === "retiring" && record("recovery-session-2")?.state === "retiring" && !other.error);
    const g2 = await gateway(["recovery-session-1", "recovery-session-2", "recovery-session-3", "recovery-session-5"]);
    const early = await g2.connect("recover_b", "recovery-session-2");
    check("after a gateway restart, reconnecting reports the pending phase without a new identity",
      early.error && early.text.includes('"retired"') && counts.issues === 3 && record("recovery-session-2")?.state === "retiring", early.text);
    retirement.driverRan = true;
    const recovered = await g2.connect("recover_b", "recovery-session-2");
    check("after a gateway restart, reconnect succeeds once retirement is terminal",
      !recovered.error && actorOf("recovery-session-2") !== otherActor && footprint(otherActor) === "terminal", recovered.text);
    check("the restarted gateway reconciles the dead gateway's other pending retirement",
      await settled(() => record("recovery-session-1") === undefined && !existsSync(recordDir("recovery-session-1"))));

    // Dead-consumer reconciliation: a crashed gateway leaves a ready identity; a live one keeps its own.
    const live = await g2.connect("recover_live", "recovery-session-3");
    const liveActor = actorOf("recovery-session-3")!;
    const g3 = await gateway(["recovery-session-4"]);
    const crashed = await g3.connect("recover_crash", "recovery-session-4");
    const crashedActor = actorOf("recovery-session-4")!;
    await stopped(g3.child, "SIGKILL");
    check("a crashed gateway leaves a ready saved identity behind", !crashed.error && !live.error && record("recovery-session-4")?.state === "ready");
    retirement.driverRan = false;
    const fifth = await g2.connect("recover_five", "recovery-session-5");
    check("a provably dead consumer's approval survives the next connection",
      !fifth.error && await granted(crashedActor) && record("recovery-session-4")?.state === "ready", fifth.text);
    check("live consumers and their saved identities are untouched",
      record("recovery-session-3")?.state === "ready" && await granted(liveActor) && footprint(liveActor) === "live" &&
      !(await g2.call("cotal_connection_status", { connection_id: live.id })).error);
    retirement.driverRan = true;
    await g2.call("cotal_disconnect", { connection_id: fifth.id });
    const again = await g2.connect("recover_five", "recovery-session-5");
    check("an approved dead consumer remains granted after a later connection",
      !again.error && record("recovery-session-4")?.state === "ready" && footprint(crashedActor) === "live", again.text);

    // Reconciliation stays off the connect path and retires only provably dead identities of this
    // mesh. Controls: a foreign mesh's dead identity, a live consumer, and a live consumer whose saved
    // start token reads differently. macOS reads that token through `ps` in the reader's locale and
    // time zone, so this fixture rewrites it as such a reader would see it.
    await cliProvision(["provision", "--name", "live_ctl", "--session", "recovery-live-ctl", "--events"], true);
    await cliProvision(["provision", "--name", "unknown_ctl", "--session", "recovery-unknown-ctl", "--events"], true);
    await until(() => record("recovery-live-ctl")?.state === "ready" && record("recovery-unknown-ctl")?.state === "ready", "control identities were not saved");
    const unknownFile = join(recordDir("recovery-unknown-ctl"), "identity.json");
    const unknownSaved = JSON.parse(readFileSync(unknownFile, "utf8"));
    unknownSaved.consumer.start = "jeu. 22 oct. 04:54:02 2026";
    writeFileSync(unknownFile, JSON.stringify(unknownSaved));
    await cliProvision(["provision", "--space", foreign, "--name", "foreign_ctl", "--session", "recovery-foreign-ctl", "--events"]);
    const g4 = await gateway(["recovery-orphan-a", "recovery-orphan-b"]);
    const orphans = [await g4.connect("orphan_a", "recovery-orphan-a"), await g4.connect("orphan_b", "recovery-orphan-b")];
    await stopped(g4.child, "SIGKILL");
    check("two dead identities of this mesh and a dead foreign identity are saved",
      orphans.every((o) => !o.error) && record("recovery-orphan-a")?.state === "ready" && record("recovery-orphan-b")?.state === "ready" &&
      record("recovery-foreign-ctl", foreign)?.state === "ready");
    const g5 = await gateway(["recovery-session-6"]);
    const started = Date.now();
    const quick = await g5.connect("recover_six", "recovery-session-6");
    const took = Date.now() - started;
    console.log(`    connect with two slow dead identities pending cleanup took ${took} ms`);
    check("a connection does not wait for slow cleanup of unrelated dead identities", !quick.error && took < 20_000, { took, text: quick.text });
    await g5.call("cotal_disconnect", { connection_id: quick.id });
    const sixth = await g5.connect("recover_six", "recovery-session-6");
    check("unrelated approved identities survive a later connection and orphan sweep", !sixth.error &&
      await granted(actorOf("recovery-orphan-a")!) && await granted(actorOf("recovery-orphan-b")!));
    check("a foreign mesh's dead identity is never retired from this mesh", record("recovery-foreign-ctl", foreign)?.state === "ready" && counts.foreignDeletes === 0);
    check("a live consumer keeps its identity, also when its saved start token reads differently",
      record("recovery-live-ctl")?.state === "ready" && record("recovery-unknown-ctl")?.state === "ready" &&
      await granted(actorOf("recovery-live-ctl")!) && await granted(actorOf("recovery-unknown-ctl")!));

    // A live or ambiguous consumer keeps its identity. After a confirmed death, a proofless
    // approval keeps the old lifecycle and needs an independent approval under a different name.
    const saved = (session: string) => readFileSync(join(recordDir(session), "identity.json"), "utf8");
    const files = (session: string) => ["actor.token", "sentinel.creds", "identity.json"].every((f) => existsSync(join(recordDir(session), f)));
    const kept = { live: saved("recovery-live-ctl"), unknown: saved("recovery-unknown-ctl") };
    const issuedBefore = counts.issues;
    const g6 = await gateway(["recovery-live-ctl", "recovery-unknown-ctl"]);
    const takeLive = await g6.connect("live_ctl", "recovery-live-ctl");
    const takeUnknown = await g6.connect("unknown_ctl", "recovery-unknown-ctl");
    for (const [label, result] of Object.entries({ takeLive, takeUnknown }))
      console.log(`    ${label}: ${result.error ? "error" : "ok"}: ${result.text.replace(/\s+/g, " ")}`);
    check("the same conversation from another process cannot take over a live consumer's identity",
      takeLive.error && /live inbox consumer/.test(takeLive.text) && counts.issues === issuedBefore);
    check("nor one whose saved start token reads differently",
      takeUnknown.error && /live inbox consumer/.test(takeUnknown.text) && counts.issues === issuedBefore);
    check("a refused takeover leaves both saved recovery records and secrets unchanged",
      saved("recovery-live-ctl") === kept.live && saved("recovery-unknown-ctl") === kept.unknown && files("recovery-live-ctl") && files("recovery-unknown-ctl"));
    await stopped(holders[0], "SIGKILL");
    const deletesBefore = counts.deletes;
    const replayed = await g6.call("cotal_connect", { name: "live_ctl", context: "recovery-live-ctl" });
    const before = JSON.parse(kept.live) as { requestId: string; remote: { material: { actor: string; lifecycleUid: string } } };
    check("a dead proofless consumer's name stays held with a next step and no grant change",
      replayed.error && !pendingOf(replayed.text) && /has no resume proof.*another name/.test(replayed.text) &&
      counts.issues === issuedBefore && counts.deletes === deletesBefore && record("recovery-live-ctl")?.requestId === before.requestId &&
      record("recovery-live-ctl")?.remote.material?.lifecycleUid === before.remote.material.lifecycleUid && await granted(before.remote.material.actor), replayed.text);
    await stopped(g6.child);
    await cliVia(["retire", "--dir", recordDir("recovery-live-ctl")]);
    assert(!await granted(before.remote.material.actor) && footprint(before.remote.material.actor) === "terminal");
    for (const holder of holders) await stopped(holder, "SIGKILL");
    for (const [session, at] of [["recovery-unknown-ctl", space], ["recovery-foreign-ctl", foreign], ["recovery-orphan-a", space], ["recovery-orphan-b", space]] as const)
      await cliVia(["retire", "--dir", recordDir(session, at)]);
    await cliVia(["retire", "--dir", recordDir("recovery-session-4")]);

    assert(!(await g5.call("cotal_disconnect", { connection_id: sixth.id })).error);
    await stopped(g5.child);
    for (const id of [recovered.id, live.id, again.id]) {
      const result = await g2.call("cotal_disconnect", { connection_id: id });
      assert(!result.error, result.text);
    }
    await stopped(g2.child);
    check("every fixture identity reached terminal retirement", [...authority.requests.values()].every((row) => row.phase === "terminal"), [...authority.requests.values()].map((row) => row.phase));
    console.log(`personal-native-recovery: ${checks} real-broker gateway checks passed; isolated HTTPS authority only, no hosted acceptance claimed`);
    }
  } finally {
    for (const child of [...gateways, ...holders]) await stopped(child, "SIGKILL");
    await renewalManager?.stop().catch(() => {});
    await filesService?.close().catch(() => {});
    for (const endpoint of endpoints.reverse()) await endpoint.stop().catch(() => {});
    await stopped(authService);
    await stopped(openBroker);
    releaseOpenBroker?.();
    await stopped(broker);
    releaseBroker?.();
    await authority.close();
    await new Promise<void>((resolve) => idp.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
  }
  if (restartChecks) {
    const { emitSentinel } = await import("@cotal-ai/smoke-kit");
    emitSentinel({ passed: restartChecks, failed: 0 });
  }
}
