/** Two personal native connections on a real isolated user-auth broker and auth service. Each new
 * connection waits for a person's approval at the mesh's HTTPS authority before anything is issued.
 * That authority, the person who decides there, native transcript/lifecycle inputs and the human
 * session are fixtures, not hosted acceptance. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { SMOKE_BROKER_TOKEN, teardownOnSignal, privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

if (["agent-bearer", "auth-service", "app-identity"].includes(process.argv[2] ?? "")) {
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
} else {
  const { execFile, spawn } = await import("node:child_process");
  const { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { createServer } = await import("node:http");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}personal-native-`));
  const root = join(home, "workspace");
  mkdirSync(root);
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  process.env.COTAL_HOME = home;
  const {
    CotalEndpoint, conversationSelection, createSpaceAuth, eventChannel, isReachable, mintCreds, mintLifecycleUid,
    newIdentity, openAclRegistry, principalKey, provisionAgent, provisionAgentDurables, readAcl, serverConfig, setupSpaceStreams, standaloneConnectOpts,
  } = await import("@cotal-ai/core");
  const { authDir, assertUserAuthInfo, recordMesh, resolveTargetOrThrow, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
  const { cotalAuthProvider, grantActor, grantManagedActor, loadCalloutAuth } = await import("@cotal-ai/auth");
  const { connect } = await import("@nats-io/transport-node");
  const { saveIdpSession } = await import("../src/login.js");
  const { createAppHost } = await import("../../../extensions/connector-claude-code/src/app-host.js");
  const { pickFreePort } = await import("./_free-port.js");
  const { EMPTY, startApprovalAuthority } = await import("./_approval-authority.js");
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const until = async (test: () => boolean | Promise<boolean>, message: string, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return; await wait(100); }
    throw new Error(message);
  };
  const space = `personal-${process.pid}`;
  const port = await pickFreePort();
  const publicPort = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const human = "isolated-human-session";
  const stateDir = userAuthStateDir(root, space);
  const store = workspaceSecretStore(root);
  const jwks = JSON.stringify({ keys: [generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" })] });
  const idp = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(jwks); });
  await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
  const idpUrl = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}/auth`;
  let broker: import("node:child_process").ChildProcess | undefined;
  let authService: import("node:child_process").ChildProcess | undefined;
  let releaseBroker: (() => void) | undefined;
  const endpoints: InstanceType<typeof CotalEndpoint>[] = [];
  const authority = await startApprovalAuthority({ home, human });
  const childEnv = { ...process.env, COTAL_HOME: home, NODE_EXTRA_CA_CERTS: authority.caFile };
  let host: ReturnType<typeof createAppHost> | undefined;
  let hermes: { close(): Promise<void> } | undefined;
  const notices = new Map<string, import("../../../extensions/connector-claude-code/src/app-host.js").ApprovalNotice>();
  let complete = false;
  const nativeAcceptance = process.argv.includes("--native-acceptance");
  let checks = 0;
  const check = (name: string, condition: unknown) => { assert(condition, name); checks++; console.log(`  ✓ ${name}`); };
  const stopped = (child: import("node:child_process").ChildProcess | undefined) => new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve()); child.kill("SIGTERM");
  });
  try {
    const auth = await createSpaceAuth(space);
    saveSpaceAuth(authDir(root), auth);
    const prepared = await cotalAuthProvider.prepareServer({ space, operatorSeed: auth.operator.seed,
      account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed }, store, dir: stateDir, idpUrl });
    const conf = join(root, "server.conf");
    writeFileSync(conf, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(home, "js"), extraAccounts: prepared.extraAccounts }));
    broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    releaseBroker = teardownOnSignal(broker, home);
    await until(async () => broker!.exitCode === null && await isReachable(servers), "owned user-auth broker did not bind");
    await setupSpaceStreams({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    recordMesh({ space, server: servers, root, mode: "user", policy: { events: "required" }, userAuth: assertUserAuthInfo(prepared.publicAuth), ts: new Date().toISOString() });
    saveIdpSession(home, idpUrl, { token: human, sub: "personal-fixture-human", expiresAt: Math.floor(Date.now() / 1000) + 600 });
    const owner = await cotalAuthProvider.ownerForLogin({ store, dir: stateDir, space });
    grantActor(stateDir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [`events.${owner}.>`], label: "isolated fixture operator" });
    authService = spawn(process.execPath, [...process.execArgv, import.meta.filename, "auth-service", "--space", space, "--server", servers,
      "--exchange-public-port", String(publicPort)], { cwd: root, env: childEnv, stdio: "ignore" });
    await until(async () => { try { return (await fetch(`http://127.0.0.1:${publicPort}/health`)).ok; } catch { return false; } }, "isolated real auth service did not become ready");
    check("actual user-auth service and broker are live", authService.exitCode === null && broker.exitCode === null);
    host = createAppHost({ cotal: () => [process.execPath, ...process.execArgv, import.meta.filename], cwd: root, env: childEnv,
      watch: { pollMs: 100, graceMs: 10_000 }, notify: (session, notice) => { notices.set(session, notice); return true; } });
    await assert.rejects(host.open("local", "unbound", "native-unbound"), /not bound/);
    check("unbound native connect refuses before identity creation", !existsSync(join(home, "app-identities")));
    const paths = new Map<string, string>();
    for (const session of ["native-a", "native-b"]) {
      const path = join(home, `${session}.jsonl`);
      paths.set(session, path);
      writeFileSync(path, JSON.stringify({ type: "user", uuid: `before-${session}`, message: { role: "user", content: "PRIVATE_BEFORE_CONNECT" }, timestamp: new Date().toISOString() }) + "\n");
      await host.nativeEvent({ hook_event_name: "SessionStart", session_id: session, transcript_path: path, source: "startup", cwd: root });
    }
    // This machine holds the mesh's authority, so it has no page where a person approves anything.
    await assert.rejects(host.open("local", "personal_a", "native-a"), /no human approval for a new conversation identity, so none was requested/);
    check("a mesh whose authority this machine holds opens no identity and saves no request", readdirSync(join(home, "app-identities")).length === 0);

    // What a source build of 22 October 2026 saved: an identity signed on this computer, before a person approved each connection.
    const provisioner = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), channels: [], consume: false,
      registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "fixture-provisioner", kind: "endpoint" } });
    endpoints.push(provisioner);
    provisioner.on("error", () => {});
    await provisioner.start();
    const saved = join(home, "app-identities", createHash("sha256").update(`${space}\0native-a`).digest("hex"));
    const team = conversationSelection({ channels: [{ channel: "team", access: "read" }] });
    const reader = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "provisioner"), tls: false }) });
    try {
      const acls = await openAclRegistry(reader, space), sentinelCreds = (await loadCalloutAuth(store, space))!.sentinelCreds;
      const signedHere = async (actor: string) => {
        const { root: at, server, tlsRequired, userAuth } = await resolveTargetOrThrow({ space }), token = randomBytes(32).toString("base64url");
        const local = { owner, actor, lifecycleUid: mintLifecycleUid() }, principal = principalKey(owner, actor).key;
        const grant = (allowSubscribe: string[]) => grantManagedActor(stateDir, { ...local, allowSubscribe, allowPublish: [eventChannel(local)], scope: [],
          tokenHash: createHash("sha256").update(token).digest("hex"), custody: { kind: "foreground" } });
        const reads = async () => (await readAcl(acls, principal, local.lifecycleUid))?.record.allowSubscribe;
        grant(["team"]);
        await provisionAgentDurables(provisioner, local, { subscribe: [], allowSubscribe: ["team"] });
        assert.deepEqual(await reads(), ["team"], "the fixture's read record");
        mkdirSync(saved, { mode: 0o700 });
        writeFileSync(join(saved, "identity.json"), JSON.stringify({ v: 1, space, root: at, session: "native-a", requestId: randomBytes(24).toString("base64url"), label: actor, token,
          trust: createHash("sha256").update(JSON.stringify({ space, root: at, server, tlsRequired, userAuth })).digest("hex"),
          state: "ready", consumer: { pid: process.pid }, selection: team, local: { ...local, sentinelCreds } }), { mode: 0o600 });
        return { reads, narrow: async () => { grant([]); await provisioner.reissueAcl(principal, local.lifecycleUid, []); } };
      };
      const disconnect = () => new Promise<{ ok: boolean; error?: string }>((resolve, reject) => execFile(process.execPath,
        [...process.execArgv, import.meta.filename, "app-identity", "retire-session", "--session", "native-a"], { cwd: root, env: childEnv },
        (error, stdout) => { try { resolve(JSON.parse(stdout.trim().split("\n").at(-1)!)); } catch { reject(error ?? new Error(`no answer: ${stdout}`)); } }));
      const ended = async (actor: string, reads: () => Promise<string[] | undefined>) => {
        const answer = await disconnect();
        assert.equal(answer.ok, true, answer.error);
        return !existsSync(saved) && await cotalAuthProvider.actorScope({ dir: stateDir, owner, actor }) === undefined && !(await reads())?.length;
      };

      const narrowed = await signedHere("signed_here_a");
      await narrowed.narrow();
      const answer = await host.open("local", "signed_here_a", "native-a", team).then(() => "connected", (e: unknown) => (e as Error).message);
      assert.deepEqual(await narrowed.reads(), [], "connecting an identity signed on this computer gives back a channel taken from it");
      check("an identity signed on this computer does not connect again, and its read record stays as it was narrowed", /no human approval .* disconnect it to remove/.test(answer));
      check("disconnecting it ends its grant and its read record and removes what was saved", await ended("signed_here_a", narrowed.reads));
      const revoked = await signedHere("signed_here_b");
      assert.equal(await cotalAuthProvider.revokeAgent({ dir: stateDir, owner, actor: "signed_here_b" }), true);
      check("disconnecting it works to the end also when its grant is already gone", await ended("signed_here_b", revoked.reads));
    } finally { await reader.close(); }

    // The same mesh signed in through its HTTPS authority, where a person approves each connection.
    authority.addMesh({ space, server: servers, root, owner, selection: true, userAuth: assertUserAuthInfo(prepared.publicAuth),
      sentinelCreds: (await loadCalloutAuth(store, space))!.sentinelCreds, exchange: `http://127.0.0.1:${publicPort}/exchange`,
      local: { stateDir, provisioner, auth, servers } });
    // The connector's ApprovalRequired, by name: this package does not depend on the connector.
    const proposal = conversationSelection({ channels: [{ channel: "team", access: "read" }] });
    const asking = async (name: string, session: string) => {
      const error = await host!.open("local", name, session, session === "native-b" ? proposal : undefined, undefined, space).then(() => undefined, (e: unknown) => e) as { name?: string; pending?: import("@cotal-ai/core").ConversationPending } | undefined;
      assert(error?.name === "ApprovalRequired" && error.pending, `expected the person's approval, got ${String(error)}`);
      return error.pending;
    };
    const pendingA = await asking("personal_a", "native-a");
    check("a new connection waits for the person, and nothing is issued or granted",
      pendingA.approval.url === `${authority.base}/approve/${pendingA.approval.id}` && pendingA.proposed === null &&
      authority.counts.issues === 0 && !authority.requests.get(pendingA.requestId)!.actor);
    // What the person types while deciding is not this connection's activity either.
    appendFileSync(paths.get("native-a")!, JSON.stringify({ type: "user", uuid: "during-approval", message: { role: "user", content: "PRIVATE_DURING_APPROVAL" }, timestamp: new Date().toISOString() }) + "\n");
    check("connecting again before the decision replays the same request", (await asking("personal_a", "native-a")).requestId === pendingA.requestId && authority.counts.issues === 0);
    authority.decide(pendingA.requestId, { approve: EMPTY });
    const finishNotice = async (session: string) => {
      await until(() => notices.get(session)?.status === "approved", "the bound conversation received its decision");
      const notice = notices.get(session)!;
      const before = authority.counts.posts;
      await assert.rejects(host!.open("local", notice.name, session, undefined, notice.id, "other_fixture"), /unchanged request/);
      await assert.rejects(host!.open("local", notice.name, session, conversationSelection({ capabilities: ["run"] }), notice.id), /unchanged request/);
      assert.equal(authority.counts.posts, before, "explicit changes never replay the saved request");
      return host!.open("local", notice.name, session, undefined, notice.id);
    };
    const a = await finishNotice("native-a");
    const pendingB = await asking("personal_b", "native-b");
    authority.decide(pendingB.requestId, { approve: EMPTY });
    const b = await finishNotice("native-b");
    check("the approval notification finishes each original named-mesh request with the person's edited grant",
      a.config.space === space && b.config.space === space && !b.config.allowSubscribe.length && authority.requests.size === 2 && authority.counts.issues === 2);
    check("two approved personal conversations join the real user-auth mesh", a.agent.connected && b.agent.connected && authority.counts.issues === 2);
    check("conversations have distinct actors and lifecycle UIDs", a.config.userAuth!.actor !== b.config.userAuth!.actor && a.config.lifecycleUid !== b.config.lifecycleUid);
    check("personal grants have no role, scope or ordinary channels", !a.config.role && !a.config.capabilities?.length && !a.config.subscribe.length && !a.config.allowSubscribe.length);
    const aChannel = eventChannel(a.config.userAuth!);
    const bChannel = eventChannel(b.config.userAuth!);
    check("required own-event grants are exact and distinct", a.config.allowPublish.length === 1 && a.config.allowPublish[0] === aChannel && aChannel !== bChannel);
    await assert.rejects(host.open("local", "another_name", "native-a"), /already has a connection/);
    check("one native session cannot acquire a second active path", a.agent.connected);
    await assert.rejects(host.nativeEvent({ hook_event_name: "Stop", session_id: "native-a", transcript_path: paths.get("native-b") }), /does not match/);
    check("foreign transcript binding is refused without stopping either conversation", a.agent.connected && b.agent.connected);
    const senderIdentity = newIdentity();
    const senderLifecycle = mintLifecycleUid();
    const senderCreds = await provisionAgent(provisioner, auth, senderIdentity, { lifecycleUid: senderLifecycle, subscribe: [], allowSubscribe: [] });
    const sender = new CotalEndpoint({ space, servers, creds: senderCreds, lifecycleUid: senderLifecycle, channels: [],
      card: { name: "fixture_sender", id: senderIdentity.id, kind: "agent" } });
    sender.on("error", () => {});
    endpoints.push(sender);
    await sender.start();
    await sender.unicast(a.agent.ep.card.id!, "PERSONAL_DM_A");
    await until(() => a.agent.peekInbox().some((item) => JSON.stringify(item).includes("PERSONAL_DM_A")), "roleless personal conversation did not receive its DM");
    check("roleless user-auth conversation receives its durable DM", !b.agent.peekInbox().some((item) => JSON.stringify(item).includes("PERSONAL_DM_A")));
    const frames: string[] = [];
    const observer = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "observer"), channels: [aChannel, bChannel],
      consume: false, registerPresence: false, card: { name: "fixture-event-observer", kind: "endpoint" } });
    observer.on("error", () => {});
    observer.on("message", (message) => frames.push(JSON.stringify(message)));
    endpoints.push(observer);
    await observer.start();
    const path = paths.get("native-a")!;
    const turn = [
      { type: "user", uuid: "after-user", origin: { kind: "human" }, timestamp: new Date().toISOString(), message: { role: "user", content: "FIXTURE_AFTER_CONNECT" } },
      { type: "assistant", uuid: "after-assistant", timestamp: new Date().toISOString(), message: { id: "fixture-response", role: "assistant", content: [{ type: "text", text: "PERSONAL_ASSISTANT_EVENT" }] } },
    ];
    appendFileSync(path, turn.map((entry) => JSON.stringify(entry) + "\n").join(""));
    await host.nativeEvent({ hook_event_name: "UserPromptSubmit", session_id: "native-a", transcript_path: path });
    await host.nativeEvent({ hook_event_name: "Stop", session_id: "native-a", transcript_path: path });
    await until(async () => {
      const messages = await observer.channelHistory(aChannel, { limit: 100 });
      frames.splice(0, frames.length, ...messages.map((message) => JSON.stringify(message)));
      return frames.some((frame) => frame.includes("PERSONAL_ASSISTANT_EVENT"));
    }, "native personal transcript did not publish its own required events");
    check("real event recorder publishes own assistant activity through the user-auth grant", frames.some((frame) => frame.includes("RUN_STARTED")));
    check("transcript content from before the approved connection is not published",
      frames.every((frame) => !frame.includes("PRIVATE_BEFORE_CONNECT") && !frame.includes("PRIVATE_DURING_APPROVAL")));
    await assert.rejects(a.agent.ep.multicast("SIBLING_MUST_NOT_PUBLISH", { channel: bChannel }));
    check("sibling event publication is denied", frames.every((frame) => !frame.includes("SIBLING_MUST_NOT_PUBLISH")));
    if (nativeAcceptance) {
      const { runPersonalNativeAcceptance } = await import("./_personal-native-driver.js");
      const evidence = process.argv.includes("--native-evidence") ? process.argv[process.argv.indexOf("--native-evidence") + 1] : undefined;
      // The fixture person approves each native conversation's request only after it asked, with
      // nothing optional. The conversation must stay off the mesh until then.
      const approve = async (name: string) => {
        await until(() => authority.pending(name).length === 1, `${name} did not ask the person for approval`, 120_000);
        assert(!(await b.agent.readRoster()).roster.some((row) => row.card.name === name), `${name} joined before the person approved it`);
        authority.decide(authority.pending(name)[0]!.requestId, { approve: EMPTY });
      };
      const options = { home, cwd: root, cli: [process.execPath, ...process.execArgv, import.meta.filename], sender, peer: b.agent, env: childEnv, approve,
        transitionRace: process.argv.includes("--native-transition-race"), longBoundary: process.argv.includes("--native-long-boundary"),
        traceInline: process.argv.includes("--native-inline-trace") };
      if (process.argv.includes("--native-concurrent")) {
        const connected = new Set<string>();
        let release!: () => void;
        let refuse!: (error: Error) => void;
        const ready = new Promise<void>((resolve, reject) => { release = resolve; refuse = reject; });
        const timer = setTimeout(() => refuse(new Error("both native conversations did not become live")), 60_000);
        const onConnected = async (principal: string) => { connected.add(principal); if (connected.size === 2) release(); await ready; };
        const result = await Promise.allSettled(["a", "b"].map((name) => runPersonalNativeAcceptance({ ...options, onConnected,
          evidence: evidence ? join(evidence, name) : undefined })));
        clearTimeout(timer);
        const failure = result.find((row) => row.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        const [left, right] = result.map((row) => (row as PromiseFulfilledResult<Awaited<ReturnType<typeof runPersonalNativeAcceptance>>>).value);
        check("two intended native conversations are live with separate principals", connected.size === 2 && left!.principal !== right!.principal);
        check("concurrent native conversations never see each other's private DM markers",
          left!.markers.every((marker) => !right!.stdout.includes(marker)) && right!.markers.every((marker) => !left!.stdout.includes(marker)));
      } else await runPersonalNativeAcceptance({ ...options, evidence });
    }
    await host.close("local", a.id);
    check("disconnect retires only one local identity", !await host.find("local", a.id) && b.agent.connected);
    const grant = await cotalAuthProvider.actorScope({ dir: stateDir, owner, actor: a.config.userAuth!.actor });
    check("disconnected actor has no remaining live grant", grant === undefined);
    await host.close("local", b.id);
    check("both personal connections can complete exact cleanup", !await host.find("local", b.id));
    if (process.argv.includes("--hermes-connected")) {
      const { connectedHermesHost } = await import("../../../extensions/connector-hermes/src/connected.js");
      const { provisionUserApp } = await import("../../cli/src/lib/app-user-identity.js");
      const { cliVersion } = await import("../../cli/src/lib/version.js");
      const { getCACertificates, setDefaultCACertificates } = await import("node:tls");
      const profile = join(home, "hermes");
      const journals = join(profile, "journals");
      mkdirSync(journals, { recursive: true });
      const priorRequests = authority.counts.posts;
      // The unarmed control calls the identity client in this process, as the conversation identity smoke does.
      const defaults = getCACertificates("default");
      setDefaultCACertificates([...defaults, readFileSync(authority.caFile, "utf8")]);
      try {
        const target = await resolveTargetOrThrow({ space });
        await assert.rejects(provisionUserApp(target, "hermes_fixture", "fixture-hermes", false), /real native conversation event source/);
      } finally { setDefaultCACertificates(defaults); }
      check("an events-required user-auth mesh refuses an unarmed Hermes identity before approval", authority.counts.posts === priorRequests);
      const connected = connectedHermesHost({ home: profile, journalDir: journals, argv: [process.execPath, ...process.execArgv, import.meta.filename],
        release: cliVersion() }, async (id, request) => {
        assert.equal(request.kind, "binding");
        if (id === "bad-directory") return { cwd: "relative", session_key: "fixture-route" };
        if (id === "no-route") return { cwd: root };
        assert.equal(id, "fixture-hermes");
        return { cwd: null, session_key: "fixture-route" };
      }, childEnv);
      hermes = connected;
      await assert.rejects(connected.host.open("bad-directory", "hermes_fixture"), /directory/);
      await assert.rejects(connected.host.open("no-route", "hermes_fixture"), /route/);
      check("Hermes rejects a relative directory or missing route before approval", authority.counts.posts === priorRequests);
      const pending = await connected.host.open("fixture-hermes", "hermes_fixture", undefined, undefined, undefined, space)
        .then(() => undefined, (e: unknown) => e) as { name?: string; pending?: import("@cotal-ai/core").ConversationPending } | undefined;
      assert(pending?.name === "ApprovalRequired" && pending.pending, "Hermes must request human approval");
      check("Hermes opens no event journal while approval is pending", readdirSync(journals).length === 0);
      const { requestId } = pending.pending;
      authority.decide(requestId, { approve: EMPTY });
      await until(() => authority.requests.get(requestId)?.actor !== undefined, "Hermes approval did not issue the fixture identity");
      const opened = await connected.host.open("fixture-hermes", "hermes_fixture", undefined, undefined, pending.pending.approval.id, space);
      const journal = readdirSync(journals).find((file) => file.endsWith(".jsonl"));
      assert(journal && opened.agent.connected && opened.config.eventsRequired, "Hermes must arm the required event source after approval");
      check("approved Hermes joins the required-events mesh and arms its journal", true);
      const channel = eventChannel(opened.config.userAuth!);
      const eventObserver = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "observer"), channels: [channel],
        consume: false, registerPresence: false, card: { name: "hermes-event-observer", kind: "endpoint" } });
      eventObserver.on("error", () => {});
      endpoints.push(eventObserver);
      await eventObserver.start();
      const rows = [{ k: "start" }, { k: "user", content: "fixture input" }, { k: "assistant", content: "HERMES_APPROVED_EVENT" }, { k: "done", outcome: "success" }];
      appendFileSync(join(journals, journal), rows.map((row, i) => JSON.stringify({ ...row, key: "fixture-turn", rid: `fixture-${i}`, ts: i + 1 })).join("\n") + "\n");
      await until(async () => JSON.stringify(await eventObserver.channelHistory(channel, { limit: 30 })).includes("HERMES_APPROVED_EVENT"), "Hermes did not publish the approved event");
      check("Hermes publishes its armed transcript on the real user-auth event channel", true);
      await connected.host.close("fixture-hermes", opened.id);
    }
    complete = true;
    console.log(`personal-native-auth: ${checks} focused real-broker checks passed; ${nativeAcceptance ? "intended native CLI also exercised" : "fixture lifecycle only"}; no hosted acceptance claimed`);
    if (process.argv.includes("--hermes-connected")) console.log(`COTAL_SMOKE_SENTINEL cells=${checks} passed=${checks} failed=0`);
  } finally {
    await hermes?.close().catch(() => {});
    await host?.closeAll().catch(() => {});
    for (const endpoint of endpoints.reverse()) await endpoint.stop().catch(() => {});
    await stopped(authService);
    await stopped(broker);
    releaseBroker?.();
    await authority.close();
    await new Promise<void>((resolve) => idp.close(() => resolve()));
    if (complete || !nativeAcceptance) rmSync(home, { recursive: true, force: true });
    else console.error(`native acceptance fixture retained for diagnosis: ${home}`);
  }
}
