/**
 * A standing authority connection that the broker client closes must not leave the auth service
 * answering while its operations fail.
 *
 * Standing authority clients reconnect without limit, yet nats-core still closes one after two
 * authorization errors in a row. The lever here is the broker's own: the data account claim is
 * re-pushed with the client's user key revoked, so the broker drops it and refuses every redial of
 * the same JWT. The JWT's renewal is minutes away, so it cannot recover inside the run.
 *
 * Cells: a plane mints before the lever; the mint writer's connection ends closed (the lever); the
 * plane then fences; a mint then refuses as unavailable rather than with the client's closed
 * connection error; an untouched plane in another account keeps minting; a closed service host
 * discovery connection, the accepted degraded state, does not fence; a deliberate close does not
 * fence; a hosted auth context whose mint writer ends closed leaves ready and stops answering
 * /health; a revoked scanner's fence names the protocol class, and a scanner its own client closed
 * names none; a standing connection that closes while the plane opens fails the open; an open that
 * fails for another reason fences nothing; an unrelated tenant keeps serving; a second loss after the
 * first fence writes no second fence line; corrupt native-issuance evidence read after another loss
 * fenced the plane writes no second fence line (the corrupt read is held until the fence is observed, and
 * fence lines are counted only after its reply reached the plane); control: the same evidence fences an
 * otherwise healthy plane with the cleanup's own reason. Failure details are labels, codes and counts only. When a lever does not close its connection, the cells behind it are NOT REACHED.
 *
 * Limit: the hosted context is the in-process `startAuthService`, the same context the daemon runs.
 * The daemon's exit on `ended` is not observed here.
 *
 * Run: pnpm smoke:auth-standing-connection-closed   (needs nats-server on PATH)
 */
import { decode, encodeAccount, encodeUser, type Account } from "@nats-io/jwt";
import { createUser, fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { connect as connectTcp, createServer, type Socket } from "node:net";
import { Kvm } from "@nats-io/kv";
import { connzRequestSubject, credsFromJwt, epAuthBucket, mintCreds, mintLifecycleUid, newIdentity, pushAccountClaim, setupSpaceStreams } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerToken, grantManagedActor, newActorToken, openAuthAuthorityPlane, startAuthService, type AuthAuthorityPlaneHandle, type AuthServiceHandle } from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { startHostedAuthFixture, type HostedAuthAccount } from "./_hosted-auth-fixture.js";

const CELLS = 17;
const LABELS = {
  control: "control: before the lever the plane mints a connect credential and is not fenced",
  lever: "lever: the mint writer's connection ends closed while the plane is open",
  fenced: "a closed mint writer fences the plane",
  refusal: "after that a mint refuses as unavailable, never with the client's closed connection error",
  untouched: "control: an untouched plane in another account stays unfenced and keeps minting",
  discovery: "control: a closed service host discovery connection does not fence and the plane keeps minting",
  deliberate: "control: a deliberate close does not fence the plane",
  hostedLever: "lever: the hosted context's mint writer ends closed",
  hostedDown: "a hosted context with a closed mint writer leaves ready and stops answering /health",
  scannerClass: "a revoked scanner's fence names the protocol class of the broker's revocation error",
  deliberateClass: "control: a scanner closed by its own client fences naming the none class",
  beforeReady: "a standing connection that closes while the plane is opening fails the open unavailable and leaves no connection",
  teardown: "an open that fails after its standing clients are watched unwinds them with no fence line and leaves no connection",
  neighbour: "control: an unrelated tenant's hosted context on the same broker stays ready and answers /health while another fences",
  firstWins: "a second standing loss after the first fence writes no second fence line and keeps the first reason",
  corruptAfterFence: "corrupt native-issuance evidence read after another loss fenced the plane writes no second fence line",
  corruptControl: "control: the same corrupt native-issuance evidence on a plane nothing else fenced fences it with the cleanup's own reason",
} as const;

// Three separate counts. A NOT REACHED cell is neither passed nor failed; the sentinel counts graded
// cells only and the not-reached count is printed beside it.
let passed = 0, failed = 0, unreached = 0;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.log(`  ✗ FAIL: ${label}`, detail ?? ""); }
};
const notReached = (label: string, why: string): void => { unreached++; console.log(`  - NOT REACHED: ${label} (${why})`); };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => Promise.race([p, wait(ms).then(() => undefined)]);
const until = async (probe: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  for (;;) { if (await probe()) return true; if (Date.now() >= end) return false; await wait(100); }
};
const bytes = (value: string) => new TextEncoder().encode(value);
const owner = deriveOwnerToken("s".repeat(32), "test|owner");

const fx = await startHostedAuthFixture("standing-closed", 12, { fullResolver: true, keepFiles: process.argv.includes("--keep-fixture") });
const planes: AuthAuthorityPlaneHandle[] = [], services: AuthServiceHandle[] = [];
let system: NatsConnection | undefined;
try {
  for (const a of fx.accounts) await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  const sys = fx.accounts[0]!.auth.sys, sysId = newIdentity(), sysSigner = fromSeed(bytes(sys.signingSeed!));
  let systemJwt: string;
  try {
    systemJwt = await encodeUser("standing-closed-system", fromPublic(sysId.id), fromPublic(sys.pub), {
      pub: { allow: ["$SYS.REQ.ACCOUNT.*.CLAIMS.UPDATE", "$SYS.REQ.ACCOUNT.*.CONNZ"] }, sub: { allow: [`_INBOX_${sysId.id}.>`] },
    }, { signer: sysSigner, exp: Math.floor(Date.now() / 1000) + 600 });
  } finally { sysSigner.clear(); }
  system = await connect({ servers: fx.servers, authenticator: credsAuthenticator(bytes(credsFromJwt(systemJwt, sysId))), inboxPrefix: `_INBOX_${sysId.id}`, reconnect: false });
  const sysNc = system;

  // The broker's own view of one named connection: its user key and its server.
  const connz = async (account: HostedAuthAccount, name: string) => {
    const reply = (await sysNc.request(connzRequestSubject(account.accountPublicKey), bytes(JSON.stringify({ auth: true, limit: 1024 })), { timeout: 2_000 }))
      .json<{ server?: { id?: string }; data?: { connections?: Array<{ cid: number; name?: string; authorized_user?: string }> } }>();
    const row = reply.data?.connections?.find((c) => c.name === name);
    return row === undefined ? undefined : { cid: row.cid, userNkey: row.authorized_user, serverId: reply.server?.id };
  };
  const connzCount = async (account: HostedAuthAccount): Promise<number | undefined> => {
    const reply = (await sysNc.request(connzRequestSubject(account.accountPublicKey), bytes(JSON.stringify({ limit: 1024 })), { timeout: 2_000 }))
      .json<{ data?: { connections?: unknown[] } }>();
    return reply.data?.connections?.length;
  };
  // The client's close destroys its socket before the open rejects (owned-connections.ts closeRemaining,
  // then owned.closed), but the broker drops the connection from CONNZ only once it reads the close.
  // So the count is polled for up to 10 s: a lagging broker reaches 0, a connection that outlived the
  // unwind never does. The first read and the time to zero are reported, so the two stay apart.
  const connzSettles = async (account: HostedAuthAccount) => {
    const started = Date.now(), first = await connzCount(account);
    let last = first;
    while (last !== 0 && Date.now() - started < 10_000) { await wait(100); last = await connzCount(account); }
    return { first, last, msToZero: last === 0 ? Date.now() - started : undefined };
  };
  // Revoke one user key in the account's claim and push it. Revocation covers JWTs issued at or
  // before the stamp, so the stamp waits for the next second after the client's JWT was signed.
  const revoked = new Map<string, Record<string, number>>();
  const revoke = async (account: HostedAuthAccount, userNkey: string, serverId: string, alsoNkey?: string): Promise<void> => {
    const start = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) <= start) await wait(20);
    const original = decode<Account>(account.auth.account.jwt), operator = fromSeed(bytes(account.auth.operator.seed));
    const stamp = Math.floor(Date.now() / 1000);
    const revocations = { ...(revoked.get(account.space) ?? {}), [userNkey]: stamp, ...(alsoNkey ? { [alsoNkey]: stamp } : {}) };
    revoked.set(account.space, revocations);
    let claim: string;
    try { claim = await encodeAccount(original.name, fromPublic(account.accountPublicKey), { ...original.nats, revocations }, { signer: operator }); }
    finally { operator.clear(); }
    await pushAccountClaim(sysNc, { accountJwt: claim, expectedServerIds: [serverId], maxWaitMs: 3_000 });
  };
  const options = (index: number) => {
    const a = fx.accounts[index]!;
    return { server: fx.servers, space: a.space, dir: a.stateDir, identityRoot: a.stateDir, identityStore: a.store,
      dataAccount: { pub: a.accountPublicKey, signingSeed: a.auth.account.signingSeed! }, log: () => {} };
  };
  const grant = (index: number) => {
    const lifecycleUid = mintLifecycleUid();
    grantManagedActor(fx.accounts[index]!.stateDir, { owner, actor: "worker", tokenHash: newActorToken().tokenHash, lifecycleUid, custody: { kind: "foreground" }, scope: [], allowSubscribe: [], allowPublish: [] });
    return { owner, actor: "worker", lifecycleUid };
  };
  type MintOutcome = { kind: "ok" } | { kind: "timeout" } | { kind: "error"; code?: string; message: string };
  const mint = async (plane: AuthAuthorityPlaneHandle, args: ReturnType<typeof grant>): Promise<MintOutcome> => {
    try { return (await within(plane.mintConnectCredential(args), 5_000)) === undefined ? { kind: "timeout" } : { kind: "ok" }; }
    catch (e) { return { kind: "error", code: (e as { code?: string }).code, message: e instanceof Error ? e.message : String(e) }; }
  };
  const settled = async (p: Promise<unknown>, ms: number) => (await within(p.then(() => true), ms)) === true;
  // Closed, not reconnecting: a reconnecting client keeps its row in the plane's custody.
  const ended = (plane: AuthAuthorityPlaneHandle, label: string) => {
    try { return !plane.nativeConnections().some((row) => row.label === label); } catch { return false; }
  };

  const a = fx.accounts[0]!, c = fx.accounts[2]!, d = fx.accounts[3]!;
  const planeA = await openAuthAuthorityPlane(options(0)); planes.push(planeA);
  const planeB = await openAuthAuthorityPlane(options(1)); planes.push(planeB);
  const planeC = await openAuthAuthorityPlane({ ...options(2), serviceEndpoints: { startup: { kind: "normal" } } }); planes.push(planeC);
  const grantA = grant(0), grantB = grant(1), grantC = grant(2);

  // Cell 1.
  const before = await mint(planeA, grantA);
  check(LABELS.control, before.kind === "ok" && !(await settled(planeA.fenced, 0)), { kind: before.kind });

  // Cell 2. An AuthorizationError from an earlier blip stays the client's lastError after it
  // reconnects (nats-core clears only an expiry error there), so a later single authorization
  // error can close it too. This cell does not test the library; it only reaches the closed state.
  const writerLabel = `cotal:auth-mint:${a.space}`;
  const writer = await connz(a, writerLabel);
  let leverReached = false;
  if (writer?.userNkey === undefined || writer.serverId === undefined) notReached(LABELS.lever, "the broker reports no mint writer connection");
  else {
    await revoke(a, writer.userNkey, writer.serverId);
    leverReached = await until(() => ended(planeA, writerLabel), 20_000);
    if (leverReached) check(LABELS.lever, true);
    else notReached(LABELS.lever, "the mint writer did not end closed within 20 s");
  }

  // Cells 3 and 4.
  if (!leverReached) {
    notReached(LABELS.fenced, "the lever did not close the mint writer");
    notReached(LABELS.refusal, "the lever did not close the mint writer");
  } else {
    const reason = await within(planeA.fenced, 10_000);
    check(LABELS.fenced, typeof reason === "string" && reason.length > 0, { fenced: reason === undefined ? "not within 10 s" : "yes" });
    const after = await mint(planeA, grantA);
    check(LABELS.refusal, after.kind === "error" && after.code === "unavailable" && !/closed connection/i.test(after.message), { kind: after.kind, code: after.kind === "error" ? after.code ?? "none" : "none", closedConnection: after.kind === "error" && /closed connection/i.test(after.message) });
  }

  // Cell 5.
  const other = await mint(planeB, grantB);
  check(LABELS.untouched, other.kind === "ok" && !(await settled(planeB.fenced, 0)), { kind: other.kind });

  // Cell 6. Discovery's closed state is the degraded state its renewal failure already chooses, so
  // the same state reached through the broker stays out of the fence.
  const discoveryLabel = `cotal:service-host-discovery:${c.space}`;
  const discovery = await connz(c, discoveryLabel);
  if (discovery?.userNkey === undefined || discovery.serverId === undefined) notReached(LABELS.discovery, "the broker reports no discovery connection");
  else {
    await revoke(c, discovery.userNkey, discovery.serverId);
    if (!(await until(() => ended(planeC, discoveryLabel), 20_000))) notReached(LABELS.discovery, "the discovery connection did not end closed within 20 s");
    else {
      const unfenced = !(await settled(planeC.fenced, 5_000));
      const still = await mint(planeC, grantC);
      check(LABELS.discovery, unfenced && still.kind === "ok", { unfenced, still: still.kind });
    }
  }

  // Cell 7.
  await planeB.close();
  planes.splice(planes.indexOf(planeB), 1);
  check(LABELS.deliberate, !(await settled(planeB.fenced, 2_000)));

  // Cells 8 and 9: the hosted context over its own account.
  const service = await startAuthService({ context: { accountPublicKey: d.accountPublicKey, lifecycleUid: "fixture-primary" }, space: d.space,
    servers: fx.servers, store: d.store, storeIdentity: d.store.identity, stateDir: d.stateDir });
  services.push(service);
  const n = fx.accounts[8]!;
  const neighbour = await startAuthService({ context: { accountPublicKey: n.accountPublicKey, lifecycleUid: "fixture-neighbour" }, space: n.space,
    servers: fx.servers, store: n.store, storeIdentity: n.store.identity, stateDir: n.stateDir });
  services.push(neighbour);
  const hostedLabel = `cotal:auth-mint:${d.space}`;
  const hostedWriter = await connz(d, hostedLabel);
  const health = async () => (await fetch(`${service.url}/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => undefined))?.status;
  if (hostedWriter?.userNkey === undefined || hostedWriter.serverId === undefined || (await service.readiness()).state !== "ready" || (await health()) !== 200) {
    notReached(LABELS.hostedLever, "the hosted context did not start ready with a mint writer");
    notReached(LABELS.hostedDown, "the hosted context did not start ready with a mint writer");
  } else {
    await revoke(d, hostedWriter.userNkey, hostedWriter.serverId);
    const closed = await until(() => service.connections().some((row) => row.label === hostedLabel && row.ended), 20_000);
    if (!closed) {
      notReached(LABELS.hostedLever, "the hosted mint writer did not end closed within 20 s");
      notReached(LABELS.hostedDown, "the hosted mint writer did not end closed within 20 s");
    } else {
      check(LABELS.hostedLever, true);
      const down = await until(async () => (await service.readiness()).state === "unavailable" && (await health()) !== 200, 15_000);
      check(LABELS.hostedDown, down, { readiness: (await service.readiness()).state, health: await health() ?? "no answer" });
    }
  }
  // Cell 14: only meaningful once D has fenced, so it is NOT REACHED otherwise.
  if ((await service.readiness()).state !== "unavailable") notReached(LABELS.neighbour, "the hosted context did not fence");
  else {
    const neighbourHealth = (await fetch(`${neighbour.url}/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => undefined))?.status;
    check(LABELS.neighbour, (await neighbour.readiness()).state === "ready" && neighbourHealth === 200, { readiness: (await neighbour.readiness()).state, health: neighbourHealth ?? "no answer" });
  }

  // Cells 10 and 11: the close class on the scanner fence. nats-core parses the broker's
  // "User Authentication Revoked" -ERR as neither of its authorization classes, so it is kept as a
  // protocol error, and a non-reconnecting scanner closes with it. The client's own close carries none.
  const classOf = (reason: string | undefined) => /Last connection error class: ([a-z:A-Z0-9_-]+)\.$/.exec(reason ?? "")?.[1];
  const e = fx.accounts[4]!;
  const planeE = await openAuthAuthorityPlane(options(4)); planes.push(planeE);
  const scanLabel = `cotal:auth-scan:${e.space}`, scan = await connz(e, scanLabel);
  if (scan?.userNkey === undefined || scan.serverId === undefined) notReached(LABELS.scannerClass, "the broker reports no scanner connection");
  else {
    await revoke(e, scan.userNkey, scan.serverId);
    const reason = await within(planeE.fenced, 20_000);
    if (reason === undefined) notReached(LABELS.scannerClass, "the plane did not fence within 20 s");
    else check(LABELS.scannerClass, reason.includes("lost its sealed auth-ledger scanner") && classOf(reason) === "protocol", { closeClass: classOf(reason) ?? "absent" });
  }
  const probe: { kill?: { ledger: () => Promise<void> } } = {};
  const planeF = await openAuthAuthorityPlane({ ...options(5), probePlaneDeath: (k) => { probe.kill = k; } }); planes.push(planeF);
  if (probe.kill === undefined) notReached(LABELS.deliberateClass, "the plane offered no scanner close");
  else {
    await probe.kill.ledger();
    const reason = await within(planeF.fenced, 10_000);
    check(LABELS.deliberateClass, classOf(reason) === "none", { closeClass: classOf(reason) ?? "absent" });
  }

  // Cell 12: the display-label writer is closed by the plane's own probe as it opens, before the
  // plane is returned. The open must fail, not return a plane serving without that connection.
  const g = fx.accounts[6]!;
  const opened = await openAuthAuthorityPlane({ ...options(6), probeDisplayLabelWriter: (nc) => { void nc.close(); } })
    .then((plane) => { planes.push(plane); return { kind: "opened" as const }; },
      (error: unknown) => ({ kind: "refused" as const, code: (error as { code?: string }).code, standing: error instanceof Error && error.message.includes(`standing cotal:display-labels:${g.space} connection`) }));
  const left = await connzSettles(g);
  check(LABELS.beforeReady, opened.kind === "refused" && opened.code === "unavailable" && opened.standing && left.last === 0, { ...opened, connectionsFirstRead: left.first, connectionsAfter10s: left.last, msToZero: left.msToZero ?? "never" });

  // Cell 13: an open that fails after the display-label and auth-admin clients are watched and before any
  // unwind entry that sets closing runs (in the reverse unwind those entries run after the two clients'
  // closes). An out-of-range nativeIssuancePruneMs is refused by its own validation, which buildAuthAuthorityPlane
  // runs after both clients are watched. Only the open's teardown flag then keeps their closes from fencing;
  // none of the closes may fence or log a fence line.
  const h = fx.accounts[7]!, hLogs: string[] = [];
  const failedOpen = await openAuthAuthorityPlane({ ...options(7), log: (line) => hLogs.push(line), nativeIssuancePruneMs: 50 })
    .then((plane) => { planes.push(plane); return "opened" as const; }, (error: unknown) => error instanceof Error && /nativeIssuancePruneMs must be an integer/.test(error.message) ? "option-refusal" as const : "other" as const);
  const hLeft = await connzSettles(h);
  const fenceLines = hLogs.filter((line) => line.startsWith("auth-plane: ")).length;
  check(LABELS.teardown, failedOpen === "option-refusal" && fenceLines === 0 && hLeft.last === 0, { outcome: failedOpen, fenceLines, connectionsFirstRead: hLeft.first, connectionsAfter10s: hLeft.last, msToZero: hLeft.msToZero ?? "never" });

  // Cell 15: two standing keys revoked in one claim; whichever closes first fences, the other is
  // a later closure on a fenced plane.
  const k = fx.accounts[9]!, kLogs: string[] = [];
  const planeK = await openAuthAuthorityPlane({ ...options(9), log: (line) => kLogs.push(line) }); planes.push(planeK);
  const kMint = await connz(k, `cotal:auth-mint:${k.space}`), kBarrier = await connz(k, `cotal:auth-barrier:${k.space}`);
  if (kMint?.userNkey === undefined || kBarrier?.userNkey === undefined || kMint.serverId === undefined) notReached(LABELS.firstWins, "the broker reports no mint writer or barrier connection");
  else {
    await revoke(k, kMint.userNkey, kMint.serverId, kBarrier.userNkey);
    const bothEnded = await until(() => ended(planeK, `cotal:auth-mint:${k.space}`) && ended(planeK, `cotal:auth-barrier:${k.space}`), 20_000);
    const reason = await within(planeK.fenced, 1_000);
    if (!bothEnded || reason === undefined) notReached(LABELS.firstWins, "both connections did not end closed within 20 s");
    else {
      await wait(1_000);
      const lines = kLogs.filter((line) => line.startsWith("auth-plane: "));
      check(LABELS.firstWins, lines.length === 1 && lines[0] === `auth-plane: ${reason}`, { fenceLines: lines.length });
    }
  }

  // Cells 16-17: corrupt native-issuance evidence. The history holds 30 live rows and then one corrupt row;
  // the open reads row 1 and the first background batch reads on. The plane dials through a local proxy
  // that sees the cleanup's history reads (each a request whose payload names next_by_subj on .natkey.>)
  // and the broker's replies to them.
  //  - Cell 16: when read 31, of the corrupt row, is sent, the proxy holds it. The barrier is revoked and
  //    the cell waits for the plane's fence (an event) before releasing the read, so the corrupt row is
  //    read after the fence whatever the timing. Then it waits until the proxy has written the broker's
  //    whole reply frame to read 31 to the plane's socket, with the write completing on an open socket. The cleanup ends the batch on corrupt evidence, so no read 32 follows; a read
  //    32 would mean the row was skipped. Only then are fence lines counted.
  //  - Cell 17, control: the same history on a plane nothing else fenced, with nothing held. The corrupt
  //    row fences it with the cleanup's own reason, so read 31's reply reaches the fence path in this build.
  // What is not observable: forwarding the reply does not prove the cleanup's handler accepted it, and on a
  // fenced plane the fence latch makes the cleanup's own fence do nothing, by design, so the cell cannot
  // tell a handler that reached the latch from one that returned before it.
  const ROWS_BEFORE_CORRUPT = 30, CORRUPT_READ = ROWS_BEFORE_CORRUPT + 1;
  /** A plane's broker connections through a proxy that counts history reads, can hold read 31, and records
   *  when the broker's reply to read 31 is handed to the plane. */
  const corruptProxy = async (hold: boolean) => {
    const state = { reads: 0, replyDelivered: false, forwardRefused: undefined as "closed" | "write-error" | undefined, release: undefined as (() => void) | undefined };
    let markHeld!: () => void, markDelivered!: () => void;
    const held = new Promise<void>((resolve) => { markHeld = resolve; });
    const delivered = new Promise<void>((resolve) => { markDelivered = resolve; });
    const sockets = new Set<Socket>();
    let corruptReply: string | undefined;
    const server = createServer((client) => {
      const upstream = connectTcp(Number(new URL(fx.servers).port), "127.0.0.1");
      for (const socket of [client, upstream]) { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {}); }
      let partial = "", previous = "", queued: Buffer[] | undefined;
      // Broker-to-plane bytes not yet forwarded: a frame is written only once it is complete.
      let pending = Buffer.alloc(0), clientClosed = false;
      client.on("close", () => { clientClosed = true; });
      client.on("data", (chunk: Buffer) => {
        if (queued) { queued.push(chunk); return; }
        const lines = (partial + chunk.toString("latin1")).split("\r\n");
        partial = lines.pop()!;
        let holdThis = false;
        for (const line of lines) {
          if (line.includes('"next_by_subj"') && line.includes(".natkey.>")) {
            state.reads++;
            // The request's header line comes just before its payload: PUB|HPUB <subject> <reply> ...
            if (state.reads === CORRUPT_READ) { corruptReply = /^H?PUB \S+ (\S+) /.exec(previous)?.[1]; holdThis = hold; }
          }
          previous = line;
        }
        if (holdThis) {
          queued = [chunk];
          state.release = () => { const parts = queued ?? []; queued = undefined; for (const part of parts) upstream.write(part); };
          markHeld();
          return;
        }
        upstream.write(chunk);
      });
      // The broker's bytes are forwarded one whole protocol frame at a time. The frame that answers read 31
      // is "delivered" only once its header line and its full payload (the header's byte count, plus CRLF)
      // were written to the plane's socket, which had not closed before the write, and the write's callback
      // reported no error. A partial frame waits for the rest of its bytes; a header without a usable count
      // is forwarded as its own line.
      const forwardFrames = (): void => {
        for (;;) {
          const eol = pending.indexOf("\r\n");
          if (eol < 0) return;
          const header = pending.subarray(0, eol).toString("latin1");
          const op = /^(H?MSG) (\S+) /.exec(header);
          let size = eol + 2;
          if (op) {
            // The last field of a MSG or HMSG header is the payload's total byte count.
            const total = Number(header.trim().split(" ").at(-1));
            if (Number.isSafeInteger(total) && total >= 0) {
              if (pending.length < eol + 2 + total + 2) return;
              size = eol + 2 + total + 2;
            }
          }
          const frame = pending.subarray(0, size);
          pending = pending.subarray(size);
          const answersCorrupt = op !== null && corruptReply !== undefined && op[2] === corruptReply && !state.replyDelivered;
          if (clientClosed || client.destroyed) { if (answersCorrupt) state.forwardRefused = "closed"; continue; }
          client.write(frame, (error) => {
            if (!answersCorrupt) return;
            if (error) { state.forwardRefused = "write-error"; return; }
            state.replyDelivered = true; markDelivered();
          });
        }
      };
      upstream.on("data", (chunk: Buffer) => { pending = Buffer.concat([pending, chunk]); forwardFrames(); });
      client.on("end", () => upstream.end());
      upstream.on("end", () => client.end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address !== "object") throw new Error("proxy did not bind");
    return { state, held, delivered, url: `nats://127.0.0.1:${address.port}`,
      close: async () => { state.release?.(); for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
  };
  const seedHistory = async (account: HostedAuthAccount) => {
    const harness = await openAuthorityClient({ server: fx.servers, space: account.space, dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! },
      label: `harness:${account.space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    try {
      const kv = await new Kvm(harness.nc).open(epAuthBucket(account.space));
      const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
      const liveExp = Math.floor(Date.now() / 1000) + 3600;
      for (let i = 0; i < ROWS_BEFORE_CORRUPT; i++) {
        await kv.create(`natkey.${createUser().getPublicKey()}`, enc({ v: 1, space: account.space, owner: `u_${"a".repeat(26)}`, actor: "fixture",
          lifecycleUid: mintLifecycleUid(), credentialId: mintLifecycleUid(), view: "agent", connId: "fixture", iat: 1, exp: liveExp }));
      }
      await kv.create(`natkey.${createUser().getPublicKey()}`, enc({ v: 1 }));
    } finally { await harness.close(); }
  };
  // A fence line by its fixed text. The cleanup's retry line shares the "auth-plane: " prefix but is not a fence.
  const fenceLinesOf = (lines: string[]) => lines.filter((line) => line.startsWith("auth-plane: ") && !line.includes("retrying with backoff"));
  const retryLogged = (lines: string[]) => lines.some((line) => line.startsWith("auth-plane: native-issuance cleanup failed (") && line.includes("retrying with backoff"));

  const m = fx.accounts[10]!, mLogs: string[] = [];
  await seedHistory(m);
  const proxyM = await corruptProxy(true);
  try {
    const planeM = await openAuthAuthorityPlane({ ...options(10), server: proxyM.url, log: (line) => mLogs.push(line) }); planes.push(planeM);
    const held = (await within(proxyM.held.then(() => true), 30_000)) === true;
    const barrierM = held ? await connz(m, `cotal:auth-barrier:${m.space}`) : undefined;
    if (!held) notReached(LABELS.corruptAfterFence, "the cleanup never sent its read of the corrupt row");
    else if (barrierM?.userNkey === undefined || barrierM.serverId === undefined) notReached(LABELS.corruptAfterFence, "the broker reports no barrier connection");
    else {
      await revoke(m, barrierM.userNkey, barrierM.serverId);
      const reason = await within(planeM.fenced, 20_000);
      const linesAtFence = fenceLinesOf(mLogs).length;
      proxyM.state.release?.();
      const delivered = (await within(proxyM.delivered.then(() => true), 5_000)) === true;
      // The reply is on the plane's socket; its handling is in-process and finishes well inside this wait.
      await wait(1_000);
      const fenceLines = fenceLinesOf(mLogs).length;
      if (reason === undefined || !reason.includes(`standing cotal:auth-barrier:${m.space} connection`) || linesAtFence !== 1) {
        notReached(LABELS.corruptAfterFence, "the barrier's loss did not fence the plane with one line while the corrupt read was held");
      } else if (!delivered) {
        notReached(LABELS.corruptAfterFence, proxyM.state.forwardRefused === undefined
          ? "the broker's complete reply to the corrupt read was not written to the plane within 5 s"
          : `the broker's reply to the corrupt read was not forwarded (${proxyM.state.forwardRefused})`);
      } else if (retryLogged(mLogs)) {
        notReached(LABELS.corruptAfterFence, "the corrupt read timed out before its reply arrived, so the row was not handled");
      } else {
        check(LABELS.corruptAfterFence, fenceLines === 1 && proxyM.state.reads === CORRUPT_READ, { fenceLines, reads: proxyM.state.reads });
      }
    }
  } finally { await proxyM.close(); }

  const q = fx.accounts[11]!, qLogs: string[] = [];
  await seedHistory(q);
  const proxyQ = await corruptProxy(false);
  try {
    const planeQ = await openAuthAuthorityPlane({ ...options(11), server: proxyQ.url, log: (line) => qLogs.push(line) }); planes.push(planeQ);
    const reason = await within(planeQ.fenced, 20_000);
    const delivered = proxyQ.state.replyDelivered;
    if (!delivered) notReached(LABELS.corruptControl, "the broker's complete reply to the corrupt read was not written to the plane within 20 s");
    else check(LABELS.corruptControl, reason !== undefined && reason.startsWith("native-issuance cleanup failed: ") && fenceLinesOf(qLogs).length === 1,
      { fenced: reason === undefined ? "no" : reason.startsWith("native-issuance cleanup failed: ") ? "cleanup" : "other", fenceLines: fenceLinesOf(qLogs).length });
  } finally { await proxyQ.close(); }
} catch (error) { check(`harness: ${error instanceof Error ? error.name : "non-error"}`, false); }
finally {
  // Cleanup failures are logged, not counted: a fenced or half-closed plane may refuse its close.
  for (const service of services.reverse()) await service.close().catch((e: unknown) => console.log(`  cleanup: hosted close refused (${e instanceof Error ? e.name : "non-error"})`));
  for (const plane of planes.reverse()) await plane.close().catch((e: unknown) => console.log(`  cleanup: plane close refused (${e instanceof Error ? e.name : "non-error"})`));
  await system?.close();
  await fx.close();
  const ran = passed + failed + unreached;
  if (ran !== CELLS) check(`cell count: ran ${ran}, expected ${CELLS}`, false);
  console.log(`auth-standing-connection-closed: passed=${passed} failed=${failed} not-reached=${unreached}`);
  emitSentinel({ cells: passed + failed, passed, failed });
  // This suite is gated and every cell is reachable on its fixture, so an unreached cell fails the run.
  if (unreached) console.log(`auth-standing-connection-closed: ${unreached} cell(s) were not reached, so this run does not grade them`);
  if (failed || unreached) process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
