/**
 * `cotal auth mint --provision`: an out-of-band identity that can CONSUME, not only publish.
 *
 * On an authed mesh the DM and TASK consumers are provisioner-pre-created and bind-only (SPEC
 * section 9), so a credential minted with `cotal auth mint` alone can publish within its post ACL but
 * its first consuming connect dies on the broker's "consumer not found" — measured live before
 * this flag existed. `--provision` performs the same pre-create `cotal spawn` does for its seats,
 * from a provisioner cred that is minted, used and dropped inside the command.
 *
 *   1. mint WITHOUT --provision, connect with consume on   → start fails on the missing inbox
 *      (the repro, kept as the negative control so cell 2 cannot green vacuously)
 *   2. mint WITH --provision --role board, connect          → starts; a DM from another peer arrives;
 *      an anycast to the role arrives on the svc_board queue; the provisioner connection the
 *      command opened is gone before it returns
 *   3. the receipt shows the principal and the lifecycle uid the credential actually carries
 *   4. --provision --allow-subscribe fix.x                  → the read grant is fix.x and NOT general
 *      (the pre-created filter rides the ACL, never widened to the launcher default), and the
 *      identity reads fix.x live but cannot join general
 *   5. --provision / --role / --allow-subscribe / --allow-publish off the agent profile, --signer on
 *      mint, and the footprint flags on `auth signer` → exit 1, one sentence, nothing written; `auth
 *      signer` into a missing folder → private directories and signer created; and
 *      the control that the same ACL flag on the agent profile still works
 *   6. --provision naming a mesh on another trust root; from a FRESH open root (no auth on disk, as
 *      `cotal up` leaves one), where mint and signer export refuse as unsupported; from a root holding
 *      its OWN auth for a mesh of the same name that runs on another trust root → refused (exit 2)
 *      each, naming why, nothing minted
 *   7. --expires-in bounds the credential: the JWT's exp is iat + the flag, within a second; a
 *      bare mint carries the 24-hour default; --no-expiry carries no exp and records the request
 *      beside its file
 *   8. --identity <creds> re-mints for the SAME nkey: the new credential's principal equals the
 *      original's; the seed file is read by core's own loader
 *   9. the refusals: incompatible lifetime flags; a zero lifetime with its minimum and retry;
 *      malformed lifetimes without echoing them; an expiry past the last representable date;
 *      --identity on a file with no seed or a missing path. Each refuses without writing anything.
 *  10. --replace: an existing label refuses CONFLICT, naming --replace; --replace swaps an expired
 *      standing credential and an unbounded one, whose no-expiry record goes with it; a still-valid
 *      one refuses CONFLICT naming its expiry and stays as it was; --replace with --out is refused
 *  11. an agent mint lists its grants; --identity keeps them unless a flag replaces one; doctor auth
 *      lists each --out file with its state, and an expired one's repair re-mints it in place
 *  12. a label whose persona file cannot be read as a persona, even with every grant flag, or sets
 *      a role that is not one word → refused (exit 1) naming the file and the persona command that
 *      says or fixes it, printing none of its values, nothing minted; a role flag mints past that role
 *
 * Every cell dispatches real argv through `runCli` (the binary's entry: spec parsing, then the
 * registered runner), never a hand-built ParsedArgs. It runs in a child, because the kernel writes a
 * refusal straight to the stderr descriptor and exits.
 * OS-assigned loopback port; needs `nats-server` on PATH. No cell dials the default broker address,
 * 127.0.0.1:4222: a root with no registration resolves to it, and on a shared host another broker can
 * be listening there and accept a provisioning attempt. The cell that mints from such a root names a
 * port this suite holds instead.
 * Run: pnpm smoke:mint-provision:auth
 */
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentGrants, codeSpan } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { shellWord } from "../src/lib/endpoint-errors.js";

// The child `runCotal` starts: the composition root as the binary imports it (the CLI and the
// `auth` command register themselves), one command line through `runCli`, then its exit code.
if (process.argv[2] === "cotal-child") {
  await import("../src/index.js");
  await import("@cotal-ai/auth");
  const { registry } = await import("@cotal-ai/core");
  const { runCli } = await import("../src/command.js");
  await runCli(registry, process.argv.slice(3));
  process.exit(process.exitCode ?? 0);
}

for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const home = mkdtempSync(join(tmpdir(), "cotal-mint-prov-home-"));
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "xdg");
process.env.COTAL_NO_PROMPT = "1";

const {
  CotalEndpoint, createSpaceAuth, jwtFromCreds, mintCreds, newIdentity, setupSpaceStreams,
  seedChannelRegistry, provisionAgent, mintLifecycleUid, principalKey, DEV_OWNER, dmStream,
} = await import("@cotal-ai/core");
type CotalMessage = import("@cotal-ai/core").CotalMessage;
const { agentSecretFilePaths, authDir, canonicalRoot, saveSpaceAuth, recordMesh } = await import("@cotal-ai/workspace");
const { credsClaims } = await import("@cotal-ai/core");
const { bootBroker } = await import("../../manager/smoke/_boot-broker.js");

let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, timeoutMs = 8000, stepMs = 50): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await wait(stepMs);
  return cond();
};

/** Run `cotal <words…>` THROUGH THE BINARY'S DISPATCH (`runCli`: the command's declared flag specs
 *  parse the argv, then its registered runner runs) in a child from the current folder: its stdout
 *  and stderr together, stderr alone as it was written, and the exit code the operator would get. */
async function runCotal(words: string[]): Promise<{ out: string; err: string; code: number }> {
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "cotal-child", ...words], { stdio: ["ignore", "pipe", "pipe"] });
  const chunks: Buffer[] = [], errors: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => void chunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => { chunks.push(chunk); errors.push(chunk); });
  const code = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve(status ?? -1));
  });
  // Colour codes stripped: the cells below read values off the lines, not decoration.
  return { out: Buffer.concat(chunks).toString("utf8").replace(/\x1b\[[0-9;]*m/g, ""), err: Buffer.concat(errors).toString("utf8"), code };
}
const runMint = (argv: string[]) => runCotal(["auth", "mint", ...argv]);

async function hasDurableMember(space: string, principal: string): Promise<boolean> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await wait(500)) {
    const census = await runCotal(["channel", "members", "general", "--space", space, "--json"]);
    const line = census.out.split("\n").find((text) => text.startsWith('{"schemaVersion"'));
    const report = line ? JSON.parse(line) as { result?: { members: { id: string; live: boolean; durable: boolean }[] } } : undefined;
    if (census.code === 0 && report?.result?.members.some((m) => m.id === principal && m.live && m.durable)) return true;
  }
  return false;
}

/** What a client recovers from the credential without connecting: the principal tag and the
 *  lifecycle uid its dm/dlv/chathist grants are named for (SPEC 13.1). */
function facts(creds: string): { principal?: string; uids: string[]; subAllow: string[] } {
  const jwt = jwtFromCreds(creds)!;
  const payload = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as {
    nats?: { tags?: string[]; pub?: { allow?: string[] }; sub?: { allow?: string[] } };
  };
  const principal = (payload.nats?.tags ?? []).find((t) => t.startsWith("principal:"))?.slice("principal:".length);
  const uids = new Set<string>();
  for (const s of payload.nats?.pub?.allow ?? []) {
    const m = /(?:^|\.)(?:dm|dlv|chathist)_([^.]+)/.exec(s);
    if (m) uids.add(m[1]!.split("-").pop()!);
  }
  return { principal, uids: [...uids], subAllow: payload.nats?.sub?.allow ?? [] };
}

/** Broker-side truth: the client names of every OPEN connection, off the monitoring endpoint. The
 *  endpoint connects as `cotal:<card.name>`, so a provisioner the command forgot to drop is an open
 *  connection named `cotal:mint-provisioner` — counted by the BROKER, not by this process's own
 *  socket bookkeeping (which a half-closed neighbour connection can mask either way). */
async function connNames(monitorUrl: string): Promise<string[]> {
  const r = await fetch(`${monitorUrl}/connz`);
  const body = (await r.json()) as { connections?: Array<{ name?: string }> };
  return (body.connections ?? []).map((c) => c.name ?? "");
}

const SPACE = "main";
const root = mkdtempSync(join(tmpdir(), "cotal-mint-prov-root-"));
mkdirSync(join(root, ".cotal"), { recursive: true });
const auth = await createSpaceAuth(SPACE);
const broker = await bootBroker(auth, { monitor: true });
if (!broker.monitorUrl) throw new Error("broker booted without its monitoring endpoint");
const cleanup: Array<() => Promise<void> | void> = [() => broker.stop()];
const cwd0 = process.cwd();

try {
  // The space, provisioned as `cotal up` leaves it: trust material in the root, streams and the
  // channel registry on the broker, and a registry entry so the target resolves to THIS broker.
  saveSpaceAuth(authDir(root), auth);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: broker.servers, space: SPACE, creds: provisioner });
  await seedChannelRegistry({ servers: broker.servers, space: SPACE, creds: provisioner, file: { channels: { general: {}, "fix.x": {} } } });
  recordMesh({ space: SPACE, server: broker.servers, root, mode: "auth", ts: new Date().toISOString(), origin: "manual" });
  process.chdir(root); // `auth mint` finds the root's `.cotal/` by walking up from cwd, like the binary
  cleanup.push(() => process.chdir(cwd0));

  // Signer output protection is independent of provisioning and its consuming-connect checks.
  {
    // Output names are filesystem paths, never shell commands, even with spaces and expansions.
    const missingParent = join(root, "signer parent $HOME 'quoted'"), missingFolder = join(missingParent, "nested");
    const missingSigner = join(missingFolder, "signer.json");
    const result = await runCotal(["auth", "signer", "--out", missingSigner, "--plain"]);
    check("auth signer creates missing nested output folders", result.code === 0 && existsSync(missingSigner), result.out);
    check("  new folders are private", [missingParent, missingFolder].every((p) => (statSync(p).mode & 0o777) === 0o700));
    const signer = JSON.parse(readFileSync(missingSigner, "utf8"));
    check("  signer is private and holds only the selected account signer", (statSync(missingSigner).mode & 0o777) === 0o600
      && signer.account.signingSeed === auth.account.signingSeed && signer.operator.seed === "");
    check("  no secret appears in output and no split path is created", !result.out.includes(auth.account.signingSeed) && !existsSync(join(root, "signer")));
    const linkedParent = join(root, "signer-link");
    symlinkSync(missingParent, linkedParent);
    const linked = await runCotal(["auth", "signer", "--out", join(linkedParent, "not-created", "signer.json")]);
    check("auth signer refuses a symlink ancestor before creating descendants", linked.code === 2 && /PERMISSION_DENIED/.test(linked.out)
      && !existsSync(join(missingParent, "not-created")), linked.out);
    chmodSync(missingFolder, 0o777);
    const unsafe = await runCotal(["auth", "signer", "--out", join(missingFolder, "unsafe.json")]);
    check("auth signer still refuses an unprotected existing folder", unsafe.code === 2 && !existsSync(join(missingFolder, "unsafe.json")), unsafe.out);
    chmodSync(missingFolder, 0o700);
  }

  // A second, ordinary peer that will DM and anycast the minted identity. Provisioned the launcher
  // way (the control): its footprint is what --provision must reproduce for the minted one.
  const peerIdent = newIdentity();
  const prov = new CotalEndpoint({
    space: SPACE, servers: broker.servers, creds: provisioner,
    card: { name: "prov", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false,
  });
  await prov.start();
  const peerCreds = await provisionAgent(prov, auth, peerIdent, {
    subscribe: ["general"], allowSubscribe: ["general", "fix.x"], allowPublish: ["general", "fix.x"], lifecycleUid: mintLifecycleUid(),
  });
  await prov.stop();
  const peerUid = facts(peerCreds).uids[0]!;
  const peer = new CotalEndpoint({
    space: SPACE, servers: broker.servers, creds: peerCreds, lifecycleUid: peerUid,
    card: { name: "peer", kind: "agent" }, channels: ["general"], watchPresence: false, registerPresence: false,
  });
  await peer.start();
  cleanup.push(() => peer.stop());

  // ── 1. the repro: creds only, then a consuming connect ───────────────────────────────────────
  {
    const out = join(root, "plain.creds");
    const r = await runMint(["plain", "--profile", "agent", "--out", out]);
    check("mint without --provision succeeds (creds only)", r.code === 0 && existsSync(out), r.out);
    check("  and says its broker footprint was not provisioned", /Broker footprint:\s+not provisioned by this command/.test(r.out), r.out);
    const creds = readFileSync(out, "utf8");
    const { uids } = facts(creds);
    check("  its grants name exactly one lifecycle uid", uids.length === 1, uids);
    const ep = new CotalEndpoint({
      space: SPACE, servers: broker.servers, creds, lifecycleUid: uids[0],
      card: { name: "plain", kind: "agent", role: "board" }, channels: [], watchChannels: false,
      watchPresence: false, registerPresence: false,
    });
    ep.on("error", () => {});
    let failure = "";
    try {
      await Promise.race([ep.start(), wait(15_000).then(() => { throw new Error("start hung 15s"); })]);
    } catch (e) {
      failure = (e as Error).message;
    }
    await ep.stop().catch(() => {});
    check("  a consuming connect FAILS: the inbox durable was never pre-created (the negative control)",
      /dm-durable-missing|consumer not found|not found/i.test(failure), failure);
  }

  // ── 2. --provision: the same mint, and the identity can consume ─────────────────────────────
  {
    const inboxCount = async () => {
      const url = `${broker.monitorUrl}/jsz?accounts=true&streams=true`;
      const data = await (await fetch(url)).json() as { account_details: { stream_detail: { name: string; state: { consumer_count: number } }[] }[] };
      const dm = data.account_details.flatMap((account) => account.stream_detail ?? []).find((stream) => stream.name === dmStream(SPACE));
      assert.ok(dm, "broker monitor must report the DM stream");
      return dm.state.consumer_count;
    };
    const before = await inboxCount();
    const shortPath = join(root, "too-short.creds");
    for (const lifetime of ["0", "1"]) {
      const short = await runMint(["too_short", "--provision", "--expires-in", lifetime, "--allow-subscribe", "general", "--out", shortPath, "--json"]);
      check(`a ${lifetime}-second provisioned mint refuses up front and names the two-second minimum`,
        short.code === 1 && short.out.includes("USAGE_INVALID") && short.out.includes("--expires-in 2"), short);
      check("the refused mint leaves neither a credential nor an inbox", !existsSync(shortPath) && await inboxCount() === before);
    }

    const out = join(root, "board.creds");
    const r = await runMint(["board", "--profile", "agent", "--provision", "--role", "board", "--out", out]);
    check("mint --provision --role board succeeds", r.code === 0 && existsSync(out), r.out);
    check("  it says so", /Broker footprint:\s+native provisioning acknowledged/.test(r.out), r.out);
    // Positive control for the connz reader first: it must SEE a named open connection (the peer's)
    // before its silence about the provisioner can mean anything — a broken reader returns [] for
    // both and would otherwise green the leak cell.
    check("  the broker's connz names the peer's open connection (the leak instrument sees connections)",
      (await connNames(broker.monitorUrl)).includes("cotal:peer"), await connNames(broker.monitorUrl));
    let leaked = await connNames(broker.monitorUrl);
    const gone = async () => { leaked = await connNames(broker.monitorUrl!); return !leaked.includes("cotal:mint-provisioner"); };
    const deadline = Date.now() + 2000;
    let dropped = await gone();
    while (!dropped && Date.now() < deadline) { await wait(50); dropped = await gone(); }
    check("  the provisioner connection the command opened is dropped before it returns (broker-side)", dropped, leaked);
    const creds = readFileSync(out, "utf8");
    const { principal, uids } = facts(creds);
    check("  the credential's grants name exactly one lifecycle uid", uids.length === 1 && principal !== undefined, { uids, principal });

    // ── 3. what the command printed is what the credential carries ────────────────────────────
    const printedUid = /^\s*Lifecycle:\s+(\S+)$/m.exec(r.out)?.[1];
    const printedPrincipal = /^\s*Principal:\s+(\S+)$/m.exec(r.out)?.[1];
    check("  it printed the lifecycle uid the grants are named for", printedUid === uids[0], { printedUid, uids });
    check("  it printed the principal stamped in the JWT", printedPrincipal === principal, { printedPrincipal, principal });

    const seenDm: CotalMessage[] = [];
    const seenAny: CotalMessage[] = [];
    const ep = new CotalEndpoint({
      space: SPACE, servers: broker.servers, creds, lifecycleUid: uids[0],
      card: { name: "board", kind: "agent", role: "board" }, channels: [], watchChannels: false,
      watchPresence: false, registerPresence: true,
    });
    ep.on("message", (m: CotalMessage, _d?: unknown, meta?: { kind?: string }) => {
      if (meta?.kind === "dm") seenDm.push(m);
      if (meta?.kind === "anycast") seenAny.push(m);
    });
    // Recorded, not thrown: a missing durable surfaces as an "error" event on the endpoint (a
    // permission refusal on the bind), and an unhandled one would crash the run before the cell
    // that names it. The cell reads both the throw and the events.
    const errors: string[] = [];
    ep.on("error", (e: Error) => void errors.push(e.message));
    let failure = "";
    try {
      await Promise.race([ep.start(), wait(15_000).then(() => { throw new Error("start hung 15s"); })]);
    } catch (e) {
      failure = (e as Error).message;
    }
    cleanup.push(() => ep.stop().catch(() => {}));
    check("  the consuming connect SUCCEEDS: dm inbox and svc_board queue were pre-created",
      failure === "" && errors.length === 0, { failure, errors });
    check("  the endpoint's wire id is the printed principal", ep.card.id === printedPrincipal, ep.card.id);

    await peer.unicast(ep.card.id, "task.update please");
    check("  a DM from another peer arrives on the minted identity's inbox",
      await until(() => seenDm.length === 1), seenDm.length);
    check("  the DM's from.id is the peer's principal (subject-verified, not the payload's word)",
      seenDm[0]?.from.id === peer.card.id, seenDm[0]?.from.id);
    await peer.anycast("board", "any board: hello");
    check("  an anycast to the role arrives on the role's task queue",
      await until(() => seenAny.length === 1), seenAny.length);
    // The identity is the mint's, end to end: the peer addressed the principal the command
    // derived at mint time, and the durable it consumed from is named for the uid it printed.
    check("  the principal is <owner>.<nkey> for this mint's identity",
      principalKey(DEV_OWNER, printedPrincipal!.split(".").slice(1).join(".")).key === printedPrincipal, printedPrincipal);
  }

  // ── 4. a SCOPED --provision stays scoped ────────────────────────────────────────────────────
  {
    // provisionAgent's `subscribe` defaults to `general` and must sit within the read ACL; a mint
    // that passed a scoped ACL without it would either widen the pre-created filter to general or
    // throw. The grant, the live read and the refused join are all read off the credential itself.
    const out = join(root, "scoped.creds");
    const r = await runMint(["scoped", "--profile", "agent", "--provision", "--allow-subscribe", "fix.x", "--allow-publish", "fix.x", "--out", out]);
    check("mint --provision --allow-subscribe fix.x succeeds", r.code === 0 && existsSync(out), r.out);
    const creds = readFileSync(out, "utf8");
    const { subAllow, uids } = facts(creds);
    check("  its live read grant names fix.x", subAllow.some((s) => /\.chat\.\*\.\*\.fix\.x$/.test(s)), subAllow);
    check("  and NOT general (the ACL was not widened to the launcher default)", !subAllow.some((s) => /\.chat\..*general/.test(s)), subAllow);
    const seen: CotalMessage[] = [];
    const errors: string[] = [];
    const ep = new CotalEndpoint({
      space: SPACE, servers: broker.servers, creds, lifecycleUid: uids[0],
      card: { name: "scoped", kind: "agent" }, channels: ["fix.x"], watchChannels: false,
      watchPresence: false, registerPresence: false,
    });
    ep.on("message", (m: CotalMessage) => void seen.push(m));
    ep.on("error", (e: Error) => void errors.push(e.message));
    await Promise.race([ep.start(), wait(15_000).then(() => { throw new Error("start hung 15s"); })]);
    cleanup.push(() => ep.stop().catch(() => {}));
    check("  a consuming connect on fix.x succeeds", errors.length === 0, errors);
    await peer.multicast("scoped: hello", { channel: "fix.x" });
    check("  a post on fix.x reaches it live", await until(() => seen.some((m) => m.channel === "fix.x")), seen.map((m) => m.channel));
    let joinErr = "";
    try { await ep.joinChannel("general"); } catch (e) { joinErr = (e as Error).message; }
    check("  and joining general is refused by the broker (not within its read ACL)", /not within this agent's read ACL/.test(joinErr), joinErr);
  }

  // ── 5. off the agent profile: refused, nothing written ──────────────────────────────────────
  {
    const out = join(root, "obs.creds");
    const r1 = await runMint(["obs", "--profile", "observer", "--provision", "--out", out]);
    check("--provision on the observer profile exits 1 with the reason", r1.code === 1 && /belong only to the agent profile/.test(r1.out), r1.out);
    check("  and mints nothing", !existsSync(out));
    const r2 = await runMint(["obs2", "--profile", "admin", "--role", "board", "--out", out]);
    check("--role on the admin profile exits 1 with the reason", r2.code === 1 && /belong only to the agent profile/.test(r2.out), r2.out);
    check("  and mints nothing", !existsSync(out));
    // Account-signing material is exported by `auth signer`, so `--signer` is no mint flag, and the
    // footprint flags must not slip past the signer export (an operator who typed --provision asked
    // for an identity, not a signer file).
    const signerOut = join(root, "signer.json");
    const r3 = await runMint(["obs5", "--signer", "--provision", "--role", "board", "--out", signerOut]);
    check("--signer on auth mint exits 1 as an unknown flag", r3.code === 1 && /Unknown option '--signer'/.test(r3.out), r3.out);
    check("  and writes no signer file", !existsSync(signerOut));
    const r3s = await runCotal(["auth", "signer", "--provision", "--role", "board", "--out", signerOut]);
    check("auth signer with --provision/--role exits 1 with the reason", r3s.code === 1 && /use auth signer --out <private-file>/.test(r3s.out), r3s.out);
    check("  and writes no signer file", !existsSync(signerOut));
    // THE TWO ACL FLAGS, WHICH USED TO BE IGNORED HERE RATHER THAN REFUSED, AND THAT COST AN
    // OPERATOR A CREDENTIAL. `permissionsFor`'s observer/admin arm emits a FIXED read set over the
    // whole chat plane, and the command read `--allow-subscribe` only inside its agent branch. So
    // `--profile observer --allow-subscribe <one channel>` exited 0, printed a success line, and
    // handed out a reader of every channel in the space: an operator asking to NARROW got the
    // opposite, silently. Found by running the command and decoding the credential, not by reading
    // it. These cells are the refusal, on the same footing as `--role` and `--provision` above.
    const aclOut = join(root, "acl.creds");
    const r4 = await runMint(["obs3", "--profile", "observer", "--allow-subscribe", "events.local.UVICTIM", "--out", aclOut]);
    check("--allow-subscribe on the observer profile exits 1 with the reason", r4.code === 1 && /belong only to the agent profile/.test(r4.out), r4.out);
    check("  and mints nothing, rather than a credential that reads the whole chat plane", !existsSync(aclOut));
    const r5 = await runMint(["obs4", "--profile", "admin", "--allow-publish", "general", "--out", aclOut]);
    check("--allow-publish on the admin profile exits 1 with the reason", r5.code === 1 && /belong only to the agent profile/.test(r5.out), r5.out);
    check("  and mints nothing", !existsSync(aclOut));
    // THE CONTROL. Every cell above is satisfied by a command that refuses these flags outright,
    // which would break the scoped reader the manager's own refusal text tells an operator to mint.
    const okOut = join(root, "agentacl.creds");
    const r6 = await runMint(["ag1", "--profile", "agent", "--allow-subscribe", "events.local.UVICTIM", "--out", okOut]);
    check("the SAME flag on the agent profile is accepted, which is the form the manager's refusal prints",
      r6.code === 0 && existsSync(okOut), r6.out);
  }

  // ── 6. the wrong mesh, a FRESH open mesh, and a same-named mesh on another trust root ────────
  {
    // None of these connects anywhere (every recorded server is a dead port on purpose): each
    // refusal fires before a provisioner is minted, let alone connected.
    const OPEN = "sandbox";
    const openRoot = mkdtempSync(join(tmpdir(), "cotal-mint-prov-open-"));
    mkdirSync(join(openRoot, ".cotal"), { recursive: true }); // as `cotal up` (open) leaves it: a root, NO auth on disk
    recordMesh({ space: OPEN, server: "nats://127.0.0.1:1", root: openRoot, mode: "open", ts: new Date().toISOString(), origin: "manual" });
    cleanup.push(() => rmSync(openRoot, { recursive: true, force: true }));

    // From the main root, naming the other space: the root's auth and the target disagree.
    const out = join(root, "wrong.creds");
    const r = await runMint(["x", "--profile", "agent", "--provision", "--space", OPEN, "--out", out]);
    // `--space` moves the persona/ACL/signing/storage root, not just the broker, so this is two
    // roots whose authorities disagree rather than one root holding auth for another space. The
    // refusal must name BOTH roots, or it does not describe the mix it refuses to make.
    check("--provision naming a mesh on another trust root is refused as a conflict naming both roots",
      r.code === 2
        && /^\s*Code:\s+CONFLICT$/m.test(r.out)
        && /disagree about the signing authority/.test(r.out)
        && /^\s*Space:\s+sandbox$/m.test(r.out)
        && (r.out.includes(openRoot) || r.out.includes(canonicalRoot(openRoot)))
        && (r.out.includes(root) || r.out.includes(canonicalRoot(root))),
      r.out);
    check("  and mints nothing", !existsSync(out));

    // From the fresh open root: a space registered as open issues no credentials, so mint and signer
    // export refuse as unsupported and say so (not "run cotal up first" to an operator whose open mesh
    // is up, and not a missing-trust refusal that reads as something to supply).
    process.chdir(openRoot);
    const out2 = join(openRoot, "open.creds");
    const r2 = await runMint(["x", "--profile", "agent", "--provision", "--out", out2]);
    const signerDir = mkdtempSync(join(tmpdir(), "cotal-mint-prov-signer-"));
    cleanup.push(() => rmSync(signerDir, { recursive: true, force: true }));
    const signerOut = join(signerDir, "signer.json");
    const r2s = await runCotal(["auth", "signer", "--out", signerOut]);
    process.chdir(root);
    check("--provision on a registered open mesh is refused as unsupported, saying it issues no credentials",
      r2.code === 2 && /^\s*Code:\s+UNSUPPORTED$/m.test(r2.out) && /this space is open: it authenticates no one and issues no credentials, so nothing was minted/.test(r2.out), r2.out);
    check("  and does not say to run cotal up", !/cotal up/.test(r2.out), r2.out);
    check("  and mints nothing", !existsSync(out2));
    check("auth signer on a registered open mesh is refused as unsupported, saying it has no signer to export",
      r2s.code === 2 && /^\s*Code:\s+UNSUPPORTED$/m.test(r2s.out) && /this space is open: it issues no credentials, so it has no signing authority to export; nothing was written/.test(r2s.out) && !existsSync(signerOut), r2s.out);

    // Two roots that each ran `cotal up` for a space called "same": root B's mesh is the registered
    // one, root A holds its OWN, independently generated trust material for the same label. Minting
    // under B's key from A's folder would silently move the authority `cotal mint` takes from the
    // folder it runs in.
    //
    // mint resolves like spawn and personas now, so a `--provision` that names no mesh stays local
    // to A: it signs with A's own authority and stops at the preflight of the broker it dials. A's
    // own default server is 127.0.0.1:4222, which this suite does not own, so the cell names a port
    // it holds: a listener that closes every connection, so the preflight is refused there. Resolving B instead would be the cross-root conflict below, naming B. The
    // operator never named B, and spawn from A would not reach B either. Naming the two roots is the
    // job of the case where the operator DOES name it, which is asserted separately below. Both
    // directions must mint nothing.
    const SAME = "same";
    const rootA = mkdtempSync(join(tmpdir(), "cotal-mint-prov-a-"));
    const rootB = mkdtempSync(join(tmpdir(), "cotal-mint-prov-b-"));
    for (const d of [rootA, rootB]) mkdirSync(join(d, ".cotal"), { recursive: true });
    saveSpaceAuth(authDir(rootA), await createSpaceAuth(SAME));
    saveSpaceAuth(authDir(rootB), await createSpaceAuth(SAME));
    recordMesh({ space: SAME, server: "nats://127.0.0.1:1", root: rootB, mode: "auth", ts: new Date().toISOString(), origin: "manual" });
    cleanup.push(() => { rmSync(rootA, { recursive: true, force: true }); rmSync(rootB, { recursive: true, force: true }); });
    const holder = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const held = `nats://127.0.0.1:${(holder.address() as AddressInfo).port}`;
    process.chdir(rootA);
    const out3 = join(rootA, "same.creds");
    const r3 = await runMint(["x", "--profile", "agent", "--provision", "--server", held, "--out", out3]);
    process.chdir(root);
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    check("--provision naming no mesh, from an unrecorded root, stays local and is refused at the preflight of the broker it dials",
      r3.code === 2 && r3.out.includes(`nothing answered at ${held}, the broker address --server named`) && /^\s*Space:\s+same$/m.test(r3.out) && !/CONFLICT/.test(r3.out) && !r3.out.includes(rootB), r3.out);
    check("  and mints nothing", !existsSync(out3));
    check("  and does not mint under the other root's authority", !r3.out.includes(rootB), r3.out);

    // Naming the other mesh IS the two-account case: the operator asked for B from A's folder, so
    // the refusal must name both roots rather than silently choosing one.
    process.chdir(rootA);
    const out4 = join(rootA, "same-named.creds");
    const r4 = await runMint(["x", "--profile", "agent", "--provision", "--space", SAME, "--out", out4]);
    process.chdir(root);
    check("--provision naming a same-named mesh on another trust root is refused as a conflict naming both roots",
      r4.code === 2
        && /^\s*Code:\s+CONFLICT$/m.test(r4.out)
        && (r4.out.includes(rootA) || r4.out.includes(canonicalRoot(rootA)))
        && (r4.out.includes(rootB) || r4.out.includes(canonicalRoot(rootB))),
      r4.out);
    check("  and mints nothing", !existsSync(out4));
  }

  // ── 7. --expires-in bounds the credential ─────────────────────────────────────────────────
  {
    // THE DEFAULT LIFETIME: a plain observer mint lasts 24 hours. The bounded cell below asks for a
    // different lifetime, so it cannot green against the default.
    const bareOut = join(root, "bare-obs.creds");
    const rb = await runMint(["bareobs", "--profile", "observer", "--out", bareOut]);
    const bare = existsSync(bareOut) ? credsClaims(readFileSync(bareOut, "utf8")) : undefined;
    const bareGap = typeof bare?.exp === "number" && typeof bare.iat === "number" ? bare.exp - bare.iat : undefined;
    check("a bare mint carries the 24-hour default lifetime",
      rb.code === 0 && bareGap !== undefined && bareGap <= 86_400 && bareGap >= 86_399 && /\(the 24-hour default\)/.test(rb.out), { out: rb.out, bare });
    check("  and writes no no-expiry record", !existsSync(`${bareOut}.no-expiry.json`));

    // --no-expiry: no exp at all, and the request recorded beside the file for doctor auth.
    const openOut = join(root, "open-obs.creds");
    const ro = await runMint(["openobs", "--profile", "observer", "--no-expiry", "--out", openOut]);
    const record = `${openOut}.no-expiry.json`;
    const recorded = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) as { kind?: string; credsSha256?: string } : undefined;
    check("mint --no-expiry carries no exp and says so",
      ro.code === 0 && existsSync(openOut) && credsClaims(readFileSync(openOut, "utf8")).exp === undefined && ro.out.includes(`no expiry claim, as --no-expiry asked; recorded in ${record}`), ro.out);
    check("  and records the request beside the file, naming its bytes",
      recorded?.kind === "credential-no-expiry" && recorded.credsSha256 === createHash("sha256").update(readFileSync(openOut)).digest("hex") && (statSync(record).mode & 0o777) === 0o600, recorded);

    const out = join(root, "bounded-obs.creds");
    const before = Math.floor(Date.now() / 1000);
    const r = await runMint(["bounded", "--profile", "observer", "--expires-in", "3600", "--out", out]);
    const after = Math.floor(Date.now() / 1000);
    check("mint --expires-in 3600 succeeds", r.code === 0 && existsSync(out), r.out);
    const { exp, iat } = credsClaims(readFileSync(out, "utf8"));
    // `exp` and `iat` are two clock reads and cannot be one: `userValidDates` computes
    // `Math.floor(Date.now() / 1000) + ttl` and the JWT library then stamps
    // `claim.iat = Math.floor(Date.now() / 1000)` itself, overwriting anything a caller passes. When
    // those two reads straddle a second boundary the difference is `ttl - 1`, which is what CI read
    // on 2026-09-30: exp 1790768729, iat 1790765130, before 1790765129. So an exact equality asserts
    // a property the mint cannot provide, and reds at whatever rate the boundary falls between them.
    // One second is the whole mechanism (two floors of reads a few statements apart), so a wider
    // tolerance would hide a real second of latency inside the mint. The flag-was-honoured claim is
    // carried by the `before`/`after` bounds, which pin exp to the command's own execution window and
    // would fail against any default from the lifetime matrix.
    const gap = typeof exp === "number" && typeof iat === "number" ? exp - iat : undefined;
    check("  the JWT's exp is iat + the flag, computed within the command's own second",
      gap !== undefined && gap <= 3600 && gap >= 3599 && exp! >= before + 3600 && exp! <= after + 3600,
      { exp, iat, gap, before, after });
    // --provision rides the same lifetime through the seam (the durable mint is bounded too). A label
    // is one owner token, so it carries no '-'.
    const pout = join(root, "bounded-agent.creds");
    const rp = await runMint(["bounded_agent", "--profile", "agent", "--provision", "--expires-in", "3600", "--out", pout]);
    check("mint --provision --expires-in succeeds and bounds the provisioned credential too",
      rp.code === 0 && existsSync(pout) && credsClaims(readFileSync(pout, "utf8")).exp !== undefined, rp.out);
  }

  // ── 8. --identity re-mints for the SAME nkey ──────────────────────────────────────────────
  {
    // The durable half of the issue: two plain mints churn the principal; --identity must not.
    const first = join(root, "id-first.creds");
    const r1 = await runMint(["idfirst", "--profile", "observer", "--out", first]);
    check("the first plain mint succeeds", r1.code === 0 && existsSync(first), r1.out);
    const sub1 = credsClaims(readFileSync(first, "utf8")).sub;

    const second = join(root, "id-second.creds");
    const r2 = await runMint(["idsecond", "--profile", "observer", "--out", second]);
    const sub2 = credsClaims(readFileSync(second, "utf8")).sub;
    check("  the control: a second plain mint is a DIFFERENT principal (the churn the flag removes)",
      r2.code === 0 && sub2 !== sub1, { sub1, sub2 });

    const remint = join(root, "id-remint.creds");
    const r3 = await runMint(["idremint", "--profile", "observer", "--identity", first, "--expires-in", "3600", "--out", remint]);
    check("re-mint --identity <creds> succeeds", r3.code === 0 && existsSync(remint), r3.out);
    const claims3 = credsClaims(readFileSync(remint, "utf8"));
    check("  the re-minted credential's principal IS the original's (same nkey, so every durable keyed to it survives)",
      claims3.sub === sub1, { sub1, sub3: claims3.sub });
    check("  and it is bounded, so the renewal seam's own remedy now has a CLI form",
      typeof claims3.exp === "number" && claims3.exp > (claims3.iat ?? 0), claims3);
  }

  // ── 9. the refusals ───────────────────────────────────────────────────────────────────────
  {
    const out = join(root, "refused.creds");
    const r1 = await runMint(["x", "--profile", "observer", "--expires-in", "3600", "--expires-at", "2000000000", "--out", out]);
    check("--expires-in with --expires-at exits 1 with the reason", r1.code === 1 && /choose --expires-in or --expires-at, not both/.test(r1.out), r1.out);
    check("  and mints nothing", !existsSync(out));
    // A label or role the grammar does not take is a value refusal: it names the character, the value
    // and the characters allowed, with its own Next and no command help, in text and in JSON.
    const labelTakes = "a label takes only letters, digits and _";
    for (const [words, said, next] of [
      [["p-agent"], `the credential label "p-agent" has "-", which a label cannot hold; ${labelTakes}`, "use letters, digits and _ only, such as p_agent"],
      [["team.lead"], `the credential label "team.lead" has ".", which a label cannot hold; ${labelTakes}`, "use letters, digits and _ only, such as team_lead"],
      [["a\nb"], `the credential label "a\\u000ab" has "\\u000a", which a label cannot hold; ${labelTakes}`, "use letters, digits and _ only, such as a_b"],
      [[""], "the credential label is empty; a label takes letters, digits and _", "use letters, digits and _ only"],
      [["ok1", "--role", "bad role!"], `the --role "bad role!" has " ", which a role cannot hold; a role takes only letters, digits, _ and -`, "use letters, digits, _ and - only, such as bad_role_"],
    ] as const) {
      const text = await runMint([...words, "--out", out]);
      check(`auth mint ${JSON.stringify(words)} names the character and the characters allowed, with its Next and no help`,
        text.code === 1 && text.out.includes(`✗ ${said}\n  ${next}\n`) && !/^Usage$/m.test(text.out) && !existsSync(out), text.out);
      const json = await runMint([...words, "--out", out, "--json"]);
      let envelope: { error?: { code?: string; message?: string; remedy?: string } } = {};
      try { envelope = JSON.parse(json.out); } catch { /* not one envelope; the check below shows it */ }
      check("  and --json carries the same message and Next", json.code === 1 && envelope.error?.code === "USAGE_INVALID" && envelope.error.message === said && envelope.error.remedy === next && !existsSync(out), json.out);
    }
    const dashRole = await runMint(["reader", "--role=-review!", "--out", out, "--json"]);
    const dashError = JSON.parse(dashRole.out).error;
    const roleOption = /such as `(--role=[^`]+)`/.exec(dashError?.remedy ?? "")?.[1];
    check("auth mint gives the corrected dash-leading role as one option word",
      dashRole.code === 1 && dashError?.code === "USAGE_INVALID" && roleOption === "--role=-review_" && !existsSync(out), dashRole.out);
    const dashOut = join(root, "dash-role.creds");
    const dashRetry = await runMint(["reader", roleOption!, "--out", dashOut, "--json"]);
    check("the printed role option mints a credential with the corrected role",
      dashRetry.code === 0 && JSON.parse(dashRetry.out).result?.grants?.role === "-review_" && existsSync(dashOut), dashRetry.out);
    for (const flag of [["--expires-in", "3600"], ["--expires-at", "2000000000"]]) {
      const r = await runMint(["x", "--profile", "observer", "--no-expiry", ...flag, "--out", out]);
      check(`--no-expiry with ${flag[0]} exits 1 with the reason and mints nothing`, r.code === 1 && /--no-expiry issues a credential with no expiry, so it takes no --expires-in or --expires-at/.test(r.out) && !existsSync(out) && !existsSync(`${out}.no-expiry.json`), r.out);
    }
    // A past or present expiry used to write a credential the broker already refuses.
    for (const at of ["1", String(Math.floor(Date.now() / 1000))]) {
      const r = await runMint(["x", "--profile", "observer", "--expires-at", at, "--out", out]);
      check(`--expires-at ${at === "1" ? "in the past" : "now"} exits 1 with the reason and mints nothing`, r.code === 1 && /--expires-at is not in the future/.test(r.out) && !existsSync(out), r.out);
    }
    // An expiry no date can show used to mint, and every use then overflowed a client timer.
    for (const flags of [["--expires-in", "99999999999999"], ["--expires-at", "8640000000001"]]) {
      const r = await runMint(["x", "--profile", "observer", ...flags, "--out", out]);
      check(`${flags[0]} past the last representable date exits 1 with the reason and mints nothing`,
        r.code === 1 && /the credential would expire after \+275760-09-13T00:00:00\.000Z, the last date Cotal can represent; nothing was written/.test(r.out) && !existsSync(out), r.out);
    }
    const zeroOut = join(root, "zero-lifetime", "refused.creds");
    const zero = await runMint(["zero_lifetime", "--expires-in", "0", "--out", zeroOut, "--json"]);
    const zeroReport = JSON.parse(zero.out);
    check("a zero file-only lifetime refuses before creating its output directory and names a valid retry",
      zero.code === 1 && zeroReport.outcome === "refused" && zeroReport.error?.code === "USAGE_INVALID"
      && zeroReport.error.message === "--expires-in must be at least 1 second for a file-only mint"
      && zeroReport.error.remedy === "use --expires-in 1 or a larger whole number, or use --no-expiry instead to mint without an expiry"
      && !existsSync(join(root, "zero-lifetime")), zero.out);
    const retry = await runMint(["zero_lifetime", "--expires-in", "1", "--out", zeroOut, "--json"]);
    check("retrying with --expires-in 1 mints the file", retry.code === 0 && existsSync(zeroOut), retry.out);
    for (const bad of ["-5", "1.5", "abc"]) {
      // A leading-dash value needs the `=` form to get past parseArgs' strict token parser; the
      // point is that it reaches THE COMMAND's validation and is refused there.
      const r = await runMint(["x", "--profile", "observer", bad.startsWith("-") ? `--expires-in=${bad}` : "--expires-in", ...(bad.startsWith("-") ? [] : [bad]), "--out", out]);
      check(`--expires-in ${bad} exits 1 without echoing the value (a TTL the seam would refuse)`,
        r.code === 1 && /credential expiry needs an integer in native seconds; the supplied value was not echoed/.test(r.out)
          && !r.out.includes(bad), r.out);
      check("  and mints nothing", !existsSync(out));
    }
    // Private, so the protected-reference check passes and the refusal is about the contents.
    const noSeed = join(root, "no-seed.txt");
    writeFileSync(noSeed, "just some text, no creds structure at all\n", { mode: 0o600 });
    const r2 = await runMint(["x", "--profile", "observer", "--identity", noSeed, "--out", out]);
    check("--identity on a file with no seed exits 1 refusing it without printing its contents",
      r2.code === 1 && /no matching native JWT subject and user nkey seed/.test(r2.out) && !r2.out.includes("just some text"), r2.out);
    check("  and mints nothing", !existsSync(out));
    const r3 = await runMint(["x", "--profile", "observer", "--identity", join(root, "missing.creds"), "--out", out]);
    check("--identity on a missing path is refused before anything is read, naming it",
      r3.code === 2 && r3.out.includes(`the referenced credential ${join(root, "missing.creds")} does not exist`), r3.out);
    check("  and mints nothing", !existsSync(out));
    // An --out folder that cannot hold the credential is named, with the cause and the step.
    const unsafe = join(root, "out-unsafe");
    mkdirSync(unsafe, { mode: 0o700 });
    chmodSync(unsafe, 0o777);
    const unsafeOut = join(unsafe, "newdir", "deeper", "x.creds");
    const unsafeMint = await runMint(["x", "--out", unsafeOut]);
    check("--out refuses an unsafe existing ancestor without creating missing folders",
      unsafeMint.code === 2 && /^\s*Code:\s+PERMISSION_DENIED$/m.test(unsafeMint.out) && unsafeMint.out.includes(`${unsafe} is writable by every local account`) && readdirSync(unsafe).length === 0, unsafeMint.out);
    chmodSync(unsafe, 0o700);
    const safeMint = await runMint(["x", "--out", unsafeOut]);
    check("--out creates missing folders and writes the credential after the ancestor is protected",
      safeMint.code === 0 && existsSync(unsafeOut), safeMint.out);
    const real = join(root, "out-real"), link = join(root, "out-link");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, link);
    const linked = await runMint(["x", "--profile", "observer", "--out", join(link, "sub", "x.creds")]);
    check("--out through a symbolic link exits 2 PERMISSION_DENIED, naming the link, where it points and the path without it",
      linked.code === 2 && /^\s*Code:\s+PERMISSION_DENIED$/m.test(linked.out) && linked.out.includes(`the --out path goes through ${link}, a symbolic link to ${real}`)
        && linked.out.includes(`such as ${codeSpan(shellWord(join(real, "sub", "x.creds")))} if that folder is yours`), linked.out);
    check("  and creates nothing through the link", readdirSync(real).length === 0);
    const file = join(root, "out-file");
    writeFileSync(file, "", { mode: 0o600 });
    const notFolder = await runMint(["x", "--profile", "observer", "--out", join(file, "x.creds")]);
    check("--out through a file exits 1, naming the file that is not a folder",
      notFolder.code === 1 && notFolder.out.includes(`the --out path goes through ${file}, which is not a folder; no credential was written`), notFolder.out);
    // An account that bypasses folder permissions cannot be refused this way.
    if (process.getuid?.() !== 0) {
      const locked = join(root, "out-locked");
      mkdirSync(locked, { mode: 0o500 });
      const noAccess = await runMint(["x", "--profile", "observer", "--out", join(locked, "sub", "x.creds")]);
      chmodSync(locked, 0o700);
      check("--out under a folder this account cannot create in exits 2 PERMISSION_DENIED, naming the folder",
        noAccess.code === 2 && /^\s*Code:\s+PERMISSION_DENIED$/m.test(noAccess.out) && noAccess.out.includes(`the --out folder ${join(locked, "sub")} could not be reached or made by this account (EACCES)`), noAccess.out);
      check("  and creates nothing there", readdirSync(locked).length === 0);
    }
  }

  // ── 10. --replace: an expired or unbounded label's standing credential ─────────────────────
  {
    const standing = (label: string) => agentSecretFilePaths(root, SPACE, label).creds;
    const short = await runMint(["kurz", "--expires-in", "1"]);
    check("a label minted to expire in a second", short.code === 0 && existsSync(standing("kurz")), short.out);
    await wait(2_100);
    const taken = await runMint(["kurz"]);
    check("minting that label again refuses CONFLICT and names --replace",
      taken.code === 2 && /^\s*Code:\s+CONFLICT$/m.test(taken.out) && taken.out.includes("replace it with --replace once it has expired, if it has no expiry or if its key was revoked"), taken.out);
    const expired = readFileSync(standing("kurz"), "utf8");
    const swapped = await runMint(["kurz", "--replace", "--expires-in", "3600"]);
    const fresh = credsClaims(readFileSync(standing("kurz"), "utf8"));
    check("--replace swaps the expired standing credential for a valid one and says what it replaced, with its key",
      swapped.code === 0 && new RegExp(`^\\s*Replaced:\\s+a credential that expired at \\S+Z, key ${credsClaims(expired).sub}$`, "m").test(swapped.out) && readFileSync(standing("kurz"), "utf8") !== expired && typeof fresh.exp === "number" && fresh.exp * 1000 > Date.now(), swapped.out);
    check("  and warns of no copy, since an expired credential no longer connects", !swapped.out.includes("stays valid until"), swapped.out);
    const kept = readFileSync(standing("kurz"), "utf8");
    const live = await runMint(["kurz", "--replace"]);
    check("--replace on a still-valid credential refuses CONFLICT, naming its expiry",
      live.code === 2 && /^\s*Code:\s+CONFLICT$/m.test(live.out) && /the standing credential "kurz" is valid until \S+Z, so --replace left it in place/.test(live.out), live.out);
    check("  and leaves it as it was", readFileSync(standing("kurz"), "utf8") === kept);
    const unbounded = await runMint(["ewig", "--no-expiry"]);
    const record = `${standing("ewig")}.no-expiry.json`;
    check("a label minted with --no-expiry records the request", unbounded.code === 0 && existsSync(record), unbounded.out);
    const ewig = credsClaims(readFileSync(standing("ewig"), "utf8")).sub;
    const bounded = await runMint(["ewig", "--replace"]);
    check("--replace bounds the unbounded credential with the 24-hour default, naming the key it replaced",
      bounded.code === 0 && bounded.out.split("\n").some((line) => /^\s*Replaced:\s+a credential with no expiry claim, key /.test(line) && line.endsWith(`key ${ewig}`)) && typeof credsClaims(readFileSync(standing("ewig"), "utf8")).exp === "number", bounded.out);
    check("  and removes the no-expiry record, which named the bytes it replaced", !existsSync(record));
    check("  and warns that a copy of the replaced credential stays valid, naming the revocation that stops it",
      bounded.out.includes(`! the credential this replaced has no expiry claim, so a copy of it stays valid until its key ${ewig} is revoked; to stop it, run \`cotal down --yes\`, then \`cotal auth revoke-credential ${ewig} --yes\`, then \`cotal up\``), bounded.out);
    await runMint(["ewig2", "--no-expiry"]);
    const ewig2 = credsClaims(readFileSync(standing("ewig2"), "utf8")).sub;
    const boundedJson = await runMint(["ewig2", "--replace", "--json"]);
    const replacedEnvelope = JSON.parse(boundedJson.out.split("\n").find((text) => text.startsWith('{"schemaVersion"')) ?? "{}") as { result?: { replaced?: { state?: string; publicKey?: string } }; warnings?: { code: string; target: { publicKey?: string } }[] };
    check("  --json reports the replaced key, and the warning with that key as its target",
      boundedJson.code === 0 && replacedEnvelope.result?.replaced?.state === "unbounded" && replacedEnvelope.result.replaced.publicKey === ewig2
        && replacedEnvelope.warnings?.length === 1 && replacedEnvelope.warnings[0]!.code === "REPLACED_CREDENTIAL_VALID" && replacedEnvelope.warnings[0]!.target.publicKey === ewig2, boundedJson.out);
    const out = join(root, "replace-out.creds");
    const withOut = await runMint(["kurz", "--replace", "--out", out]);
    check("--replace with --out exits 1 with the reason and writes nothing",
      withOut.code === 1 && /--replace replaces the label's standing credential, so it takes no --out/.test(withOut.out) && !existsSync(out), withOut.out);
    // --profile defaults to agent, so the receipt says when a replacement has another profile.
    await runMint(["blick", "--profile", "observer", "--no-expiry"]);
    const changedProfile = await runMint(["blick", "--replace"]);
    check("--replace of an observer credential without --profile observer warns that the profile changed",
      changedProfile.code === 0 && changedProfile.out.includes("! the credential this replaced was minted with --profile observer, and this one with --profile agent, so it holds that profile's grants instead"), changedProfile.out);
    await runMint(["blick2", "--profile", "observer", "--no-expiry"]);
    const sameProfile = await runMint(["blick2", "--replace", "--profile", "observer"]);
    check("  and warns no change when it names --profile observer again", sameProfile.code === 0 && !sameProfile.out.includes("minted with --profile"), sameProfile.out);
    // A replacement holds only the grants its persona file, --identity or grant flags name, so the receipt names
    // grants that differ from the replaced credential's, with the flags that name those.
    const grantFlags = ["--allow-subscribe", "general", "--allow-publish", "general", "--role", "board"];
    await runMint(["acl", ...grantFlags, "--no-expiry"]);
    const dropped = await runMint(["acl", "--replace", "--json"]);
    const droppedEnvelope = JSON.parse(dropped.out.split("\n").find((text) => text.startsWith('{"schemaVersion"')) ?? "{}") as { warnings?: { code: string; message: string; target: { replacedGrants?: unknown } }[] };
    const grantsWarning = droppedEnvelope.warnings?.find((warning) => warning.code === "REPLACED_GRANTS_CHANGED");
    check("--replace with no grant flag warns that the replaced credential's grants were not carried, naming them and the flags that name them",
      dropped.code === 0 && grantsWarning?.message === "the credential this replaced held read general, post general and role board, and this one holds read no channel, post no channel and no role: a replacement holds only the grants its persona file, --identity or its grant flags name, and `--allow-subscribe general --allow-publish general --role board --no-persona` names the replaced ones"
        && JSON.stringify(grantsWarning.target.replacedGrants) === JSON.stringify({ read: ["general"], post: ["general"], role: "board" }), dropped.out);
    await runMint(["acl2", ...grantFlags, "--no-expiry"]);
    const sameGrants = await runMint(["acl2", "--replace", ...grantFlags, "--json"]);
    check("  and warns no change when its flags name the same grants", sameGrants.code === 0 && sameGrants.out.includes('"credential-minted"') && !sameGrants.out.includes("REPLACED_GRANTS_CHANGED"), sameGrants.out);
    // No mint flag names a deny row, so a replacement never holds the ones an owner put into the credential it replaces.
    const team = ["--allow-subscribe", "team.>", "--allow-publish", "team.>"], closed = newIdentity();
    const lift = async (label: string, flags: string[]) => {
      writeFileSync(standing(label), await mintCreds(auth, closed, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: ["team.>"], allowPublish: ["team.>"], denyPublish: ["team.private"], denySubscribe: ["team.quiet"] }), { mode: 0o600 });
      const { out, code } = await runMint([label, "--replace", ...flags, "--json"]);
      const envelope = JSON.parse(out.split("\n").find((text) => text.startsWith('{"schemaVersion"')) ?? "{}") as { warnings?: { code: string; message: string; target: { missingDenyRows?: unknown } }[] };
      const { sub, nats = {} } = credsClaims(readFileSync(standing(label), "utf8")), { read, post, role } = agentGrants(nats, SPACE);
      // The standing file is the replacement: another key, none of the listed rows, and the grants its flags name.
      const replaced = sub !== closed.id && !nats.pub?.deny?.some((row) => rows.pub.includes(row)) && !nats.sub?.deny?.some((row) => rows.sub.includes(row));
      const warning = envelope.warnings?.find((warning) => warning.code === "REPLACED_GRANTS_CHANGED");
      return { out: `${out}\n${JSON.stringify({ replaced, read, post, role })}`, code, message: warning?.message, written: replaced && JSON.stringify(warning?.target.missingDenyRows) === JSON.stringify(rows), grants: JSON.stringify({ read, post, role }) };
    };
    const rows = { pub: [`cotal.${SPACE}.chat.local.${closed.id}.team.private`], sub: [`cotal.${SPACE}.chat.*.*.team.quiet`] };
    const lacks = `the credential this replaced had deny rows this one does not have: publish to ${rows.pub[0]}, subscribe to ${rows.sub[0]}`;
    const lifted = await lift("deny", team), both = await lift("deny2", []);
    check("--replace names each deny row the replacement does not have, also when its flags name the same grants",
      lifted.code === 0 && lifted.message === lacks && lifted.written && lifted.grants === JSON.stringify({ read: ["team.>"], post: ["team.>"], role: null }), lifted.out);
    check("  and beside the grants that changed", both.code === 0 && both.message?.startsWith("the credential this replaced held read team.>, post team.> and no role, ") === true && both.message.endsWith(`; ${lacks}`)
      && both.written && both.grants === JSON.stringify({ read: [], post: [], role: null }), both.out);
    // A folder in place of the no-expiry record can't be removed, so the step after the replacement fails.
    const partial = async (label: string, ...flags: string[]) => {
      await runMint([label, ...grantFlags, "--no-expiry"]);
      const minted = readFileSync(standing(label), "utf8"), jwt = jwtFromCreds(minted)!, record = `${standing(label)}.no-expiry.json`;
      // A deny row with a control character, which no terminal line may carry.
      const claims = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as { nats: { sub: { deny?: string[] } } };
      claims.nats.sub.deny = [...(claims.nats.sub.deny ?? []), "bell.\u0007"];
      const old = minted.replace(jwt, jwt.split(".").with(1, Buffer.from(JSON.stringify(claims)).toString("base64url")).join("."));
      writeFileSync(standing(label), old, { mode: 0o600 });
      rmSync(record); mkdirSync(record);
      const { out, err, code } = await runMint([label, "--replace", ...flags]);
      return { out, err, ended: code === 4 && readFileSync(standing(label), "utf8") !== old, key: credsClaims(old).sub };
    };
    const cut = await partial("halb", "--json"), cutText = await partial("halb2");
    check("--replace that fails after the replacement writes nothing on stderr under --json", cut.err === "", cut.err);
    // So this is the whole of stdout, read as the one document it has to be.
    const cutEnvelope = JSON.parse(cut.out) as { error: { code: string; message: string }; warnings: { code: string; target: { publicKey?: string; replacedGrants?: { read: string[] } } }[] };
    check("  and still names the old credential's key and the grants that changed",
      cut.ended && cutEnvelope.error.code === "OPERATION_PARTIAL" && cutEnvelope.error.message.includes("the credential was replaced, but the no-expiry record") && cutEnvelope.warnings.map((warning) => warning.code).join() === "REPLACED_CREDENTIAL_VALID,REPLACED_GRANTS_CHANGED"
        && cutEnvelope.warnings[0]!.target.publicKey === cut.key && cutEnvelope.warnings[1]!.target.replacedGrants?.read.join() === "general", cut.out);
    const printed = cutText.err.replace(/\s+/g, " ");
    check("  without --json it prints them on stderr, with control characters escaped", cutText.ended && !cutText.out.includes("\u0007") && printed.includes("subscribe to bell.\\u0007")
      && printed.includes(`a copy of it stays valid until its key ${cutText.key} is revoked`) && printed.includes("the credential this replaced held read general"), cutText.out);
    const unreplaced = await runMint(["neu", "--replace"]);
    check("--replace on a label with no standing credential mints one and warns that it replaced nothing",
      unreplaced.code === 0 && unreplaced.out.includes('! --replace found no standing credential named "neu", so this is a new standing credential and it replaced nothing') && existsSync(standing("neu")), unreplaced.out);
  }

  // ── 11. --identity keeps an agent credential's grants; doctor auth lists each --out file ─────
  {
    type Envelope = { result?: { grants?: unknown; exported?: { path: string; state: string; repair: string | null }[] | null }; warnings?: { code: string; message: string }[] };
    const envelope = (out: string): Envelope => {
      const line = out.split("\n").find((text) => text.startsWith('{"schemaVersion"'));
      try { return line ? JSON.parse(line) as Envelope : {}; } catch { return {}; }
    };
    // The credential's channel rows and TASK role row, which the grants are minted into.
    const grantRows = (path: string) => {
      const nats = credsClaims(readFileSync(path, "utf8")).nats;
      return [...(nats?.pub?.allow ?? []), ...(nats?.sub?.allow ?? [])].filter((row) => row.startsWith("cotal.") && row.includes(".chat.") || row.includes(".svc_")).sort();
    };
    const first = join(root, "grants-first.creds"), again = join(root, "grants-again.creds"), other = join(root, "grants-other.creds");
    const minted = await runMint(["grants", "--allow-subscribe", "general", "--allow-publish", "general", "--role", "board", "--expires-in", "1", "--out", first, "--json"]);
    check("an agent mint's JSON lists its grants",
      minted.code === 0 && JSON.stringify(envelope(minted.out).result?.grants) === JSON.stringify({ read: ["general"], post: ["general"], role: "board", fromIdentity: [] }), minted.out);
    const carried = await runMint(["grants", "--identity", first, "--out", again, "--json"]);
    check("a re-mint with --identity and no grant flag keeps the read, post and role grants and names them carried",
      carried.code === 0 && JSON.stringify(envelope(carried.out).result?.grants) === JSON.stringify({ read: ["general"], post: ["general"], role: "board", fromIdentity: ["read", "post", "role"] }), carried.out);
    check("  and the new credential holds the same channel and role rows", grantRows(again).length > 2 && JSON.stringify(grantRows(again)) === JSON.stringify(grantRows(first)), { first: grantRows(first), again: grantRows(again) });
    const flagged = await runMint(["grants", "--identity", first, "--allow-publish", "ops", "--out", other]);
    check("a grant flag replaces only its own grant, and the receipt marks the carried ones",
      flagged.code === 0 && /^\s*May read:\s+general \(carried from --identity\)$/m.test(flagged.out) && /^\s*May post:\s+ops$/m.test(flagged.out) && /^\s*Role:\s+board \(carried from --identity\)$/m.test(flagged.out), flagged.out);
    await wait(2100);
    const expired = await runCotal(["doctor", "auth", "--space", SPACE, "--json"]);
    const rows = envelope(expired.out).result?.exported ?? [];
    const row = rows.find((entry) => entry.path === first);
    check("doctor auth lists the files auth mint --out wrote, each with its state",
      row?.state === "expired" && rows.some((entry) => entry.path === again && entry.state === "healthy") && rows.some((entry) => entry.path === other), rows);
    check("  an expired one is a warning, and its repair mints the same key into the same file",
      row?.repair?.includes(`auth mint grants --identity ${first} --out ${first}\``) === true && envelope(expired.out).warnings?.some((warning) => warning.code === "EXPORTED_CREDENTIAL_EXPIRED" && warning.message.includes(first)) === true, { row, warnings: envelope(expired.out).warnings });
    const renewed = await runMint(["grants", "--identity", first, "--out", first]);
    const after = envelope((await runCotal(["doctor", "auth", "--space", SPACE, "--json"])).out).result?.exported ?? [];
    check("  following it renews the file with its grants, and doctor then reads it healthy",
      renewed.code === 0 && JSON.stringify(grantRows(first)) === JSON.stringify(grantRows(again)) && after.find((entry) => entry.path === first)?.state === "healthy", { renewed: renewed.out, after });
    // The label has only --out files, so --replace has no standing credential to replace.
    const exportedOnly = await runMint(["grants", "--replace", "--json"]);
    const nothing = envelope(exportedOnly.out).warnings?.find((warning) => warning.code === "NOTHING_REPLACED")?.message ?? "";
    check("--replace on a label with only --out files names doctor auth without prescribing a key re-sign",
      exportedOnly.code === 0 && nothing.endsWith(`exported files are unchanged; doctor auth reads the root it runs in, so inspect them with \`cotal doctor auth --space ${SPACE}\` run in the space's root: ${root}`) && !nothing.includes("--identity") && !nothing.includes("signs its key again"), exportedOnly.out);
  }

  // ── 12. a persona file the label cannot use is named, and its values stay unprinted ──────────
  {
    const agents = join(root, ".cotal", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "broken.md"), "---\nname: broken\nsubscribe: [geheim]\nallowSubscribe: [general]\n---\nReads outside its allow list.\n");
    writeFileSync(join(agents, "spaced.md"), "---\nname: spaced\nrole: bau meister\n---\nA role with a space.\n");
    const standing = (label: string) => agentSecretFilePaths(root, SPACE, label).creds;
    const unreadable = "/.cotal/agents/broken.md for this label could not be read as a persona, so no credential was minted; file values and secret material were not printed";
    const broken = await runMint(["broken"]);
    check("a persona file that cannot be read as a persona refuses the mint, naming the file and persona show",
      broken.code === 1 && broken.out.includes(unreadable) && broken.out.includes(`see what is wrong with it with \`cotal persona show broken --space ${SPACE}\`, then fix it and mint again`) && !broken.out.includes("geheim") && !existsSync(standing("broken")), broken.out);
    const flagged = await runMint(["broken", "--allow-subscribe", "general", "--allow-publish", "general", "--role", "ok"]);
    check("  every grant flag still reads the file, so the same refusal comes", flagged.code === 1 && flagged.out.includes(unreadable) && !existsSync(standing("broken")), flagged.out);
    const spaced = await runMint(["spaced"]);
    check("a persona role that is not one word refuses, naming the file and persona edit without the role",
      spaced.code === 1 && spaced.out.includes("/.cotal/agents/spaced.md for this label sets a role that is not one word of letters, digits, _ or -") && spaced.out.includes(`give it such a role with \`cotal persona edit spaced --space ${SPACE}\`, then mint again`) && !spaced.out.includes("bau meister") && !existsSync(standing("spaced")), spaced.out);
    const roled = await runMint(["spaced", "--role", "ok"]);
    check("  a --role flag replaces that role and mints", roled.code === 0 && existsSync(standing("spaced")), roled.out);
  }

  // ── 13. invalid channels in --allow-subscribe / --allow-publish fail USAGE_INVALID without touching disk (#7528)
  {
    const unwantedDir = join(home, "unwanted_mint_out_dir");
    const unwantedOut = join(unwantedDir, "alice.creds");
    const hashBad = await runMint(["alice_bad", "--allow-subscribe", "#general", "--out", unwantedOut]);
    check("#7528: --allow-subscribe '#general' exits 1 without creating --out parent folder or lock",
      hashBad.code === 1 && !existsSync(unwantedDir) && !existsSync(`${unwantedOut}.mint.lock`) &&
        hashBad.out.includes('--allow-subscribe channel "#general" starts with "#", which is not part of a channel name') &&
        hashBad.out.includes("`--allow-subscribe general`"), hashBad.out);
    const wildcardBad = await runMint(["alice_bad", "--allow-subscribe", "#team.>", "--out", unwantedOut]);
    check("#7528: wildcard correction is shell-quoted and creates no output folder",
      wildcardBad.code === 1 && !existsSync(unwantedDir) && wildcardBad.out.includes("`--allow-subscribe 'team.>'`"), wildcardBad.out);
    for (const [flag, val, hint] of [
      ["--allow-publish", "foo/bar", "`--allow-publish foo_bar`"],
      ["--allow-subscribe", "foo..bar", "`--allow-subscribe foo.bar`"],
      ["--allow-subscribe", "foo bar", "`--allow-subscribe foo_bar`"],
    ] as const) {
      const bad = await runMint(["alice_bad", flag, val, "--out", unwantedOut]);
      check(`#7528: ${flag} '${val}' exits 1 naming the flag and channel without creating folders`,
        bad.code === 1 && !existsSync(unwantedDir) && bad.out.includes(`${flag} channel "${val}" is not a valid channel pattern`) && bad.out.includes(hint), bad.out);
    }
  }

  {
    const openRoot = mkdtempSync(join(tmpdir(), "cotal-stopped-open-"));
    const openHome = mkdtempSync(join(tmpdir(), "cotal-stopped-open-home-"));
    const out = join(openRoot, "open.creds");
    cleanup.push(() => { for (const folder of [openRoot, openHome]) rmSync(folder, { recursive: true, force: true }); });
    const env = { ...process.env, COTAL_HOME: openHome, XDG_CONFIG_HOME: join(openHome, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1" };
    const anchor = recordSmokeSandbox({ root: openRoot, cotalHome: env.COTAL_HOME, xdgConfigHome: env.XDG_CONFIG_HOME });
    const options = { cwd: openRoot, env, encoding: "utf8" as const, timeout: 120_000 };
    const cli = (args: string[]) => {
      assertSmokeSandboxDown(anchor, args, options);
      return spawnSync(process.execPath, [join(import.meta.dirname, "../../../bin/dist/cotal.js"), ...args], options);
    };
    const prepared = cli(["space", "create", "stoppedopen"]);
    check("the open stack is prepared", prepared.status === 0, prepared.stdout + prepared.stderr);
    const server = `nats://127.0.0.1:${await freePort()}`;
    const started = cli(["up", "--open", "--no-manager", "--space", "stoppedopen", "--server", server]);
    try {
      check("the prepared stack starts open", started.status === 0 && started.stdout.includes("open, no authentication"), started.stdout + started.stderr);
    } finally {
      const stopped = cli(["down", "--yes"]);
      check("the prepared open stack stops", stopped.status === 0 && stopped.stdout.includes("Controller stack stopped"), stopped.stdout + stopped.stderr);
    }
    const refused = cli(["auth", "mint", "agentcase", "--space", "stoppedopen", "--out", out, "--plain"]);
    check("a stopped open space refuses minting without recommending a restart",
      refused.status === 2 && refused.stderr.includes("UNSUPPORTED") && refused.stderr.includes("connect to it without credentials") &&
      !refused.stderr.includes("cotal up") && !existsSync(out), refused.stdout + refused.stderr);
  }

  // A legacy down removes a registration unless the space is named after its folder.
  // File-only signing still belongs to the retained local authority, not the default broker.
  {
    const stoppedRoot = mkdtempSync(join(tmpdir(), "cotal-offline-signing-"));
    const exports = mkdtempSync(join(tmpdir(), "cotal-offline-exports-"));
    mkdirSync(join(stoppedRoot, ".cotal"), { mode: 0o700 });
    const anchor = recordSmokeSandbox({ root: stoppedRoot, cotalHome: home, xdgConfigHome: process.env.XDG_CONFIG_HOME! });
    const server = `nats://127.0.0.1:${await freePort()}`;
    process.chdir(stoppedRoot);
    const up = spawn(process.execPath, [join(import.meta.dirname, "../../../bin/dist/cotal.js"), "up", "--foreground", "--no-manager", "--space", "offlinecheck", "--server", server], { env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    up.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    up.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<number | null>((resolve, reject) => { up.on("close", resolve); up.on("error", reject); });
    const down = async () => {
      const args = ["down", "--yes"];
      assertSmokeSandboxDown(anchor, args, { cwd: stoppedRoot, env: process.env });
      return runCotal(args);
    };
    try {
      check("offline rig: foreground static up completes", await until(() => output.includes("--no-manager starts no local"), 30_000), output);
      const live = await runMint(["live", "--provision", "--allow-subscribe", "test", "--allow-publish", "test"]);
      check("offline rig: live provisioned mint succeeds", live.code === 0, live.out);

      // #7565: bare join with --expires-in retires cleanly at its requested lifetime instead of exiting 2 AUTH_REQUIRED.
      const timedJoin = await runCotal(["join", "--space", "offlinecheck", "--name", "alice", "--expires-in", "2"]);
      check("#7565: bare join --expires-in 2 exits 0 cleanly without AUTH_REQUIRED or doctor auth advice",
        timedJoin.code === 0 && /leaving/.test(timedJoin.out) && !/AUTH_REQUIRED|doctor auth|re-mint/i.test(timedJoin.out), timedJoin);

      const displayedJoin = await runCotal(["join", "--space", "offlinecheck", "--name", "displayed", "--channel", "#general", "--expires-in", "3"]);
      check("bare static join accepts the displayed channel name and retires cleanly",
        displayedJoin.code === 0 && /holding presence/.test(displayedJoin.out) && /leaving/.test(displayedJoin.out) && !/was not retired/.test(displayedJoin.out), displayedJoin);

      const absoluteJoin = await runCotal(["join", "--space", "offlinecheck", "--name", "absolute", "--expires-at", String(Math.floor(Date.now() / 1000) + 15)]);
      check("#7565: bare join --expires-at exits 0 without an authentication refusal",
        absoluteJoin.code === 0 && /leaving/.test(absoluteJoin.out) && !/AUTH_REQUIRED|doctor auth|re-mint/i.test(absoluteJoin.out), absoluteJoin);
      const longJoin = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "cotal-child", "join", "--space", "offlinecheck", "--name", "long_join", "--expires-in", "3000000"], { stdio: ["ignore", "pipe", "pipe"] });
      let longOut = "";
      longJoin.stdout.on("data", (c: Buffer) => { longOut += c.toString(); });
      longJoin.stderr.on("data", (c: Buffer) => { longOut += c.toString(); });
      const longClosed = new Promise<void>((resolve) => longJoin.once("close", () => resolve()));
      const longStarted = await until(() => longOut.includes("holding presence in offlinecheck"), 15_000);
      await wait(200);
      const longStillRunning = longJoin.exitCode === null && longJoin.signalCode === null;
      longJoin.kill("SIGTERM");
      await longClosed;
      check("#7565: a lifetime beyond Node's timer limit stays connected rather than overflowing to immediate expiry",
        longStarted && longStillRunning && !/TimeoutOverflowWarning/.test(longOut), longOut);

      // #7563: control commands refuse --creds before dialing as UNSUPPORTED (exit 2) with a remedy,
      // and status --help / bare status --creds do not advertise --creds as a working named-agent read.
      const admCreds = join(exports, "adm-ctrl.creds");
      const admMinted = await runMint(["adm_ctrl", "--profile", "admin", "--out", admCreds]);
      check("#7563 fixture: admin cred minted", admMinted.code === 0 && existsSync(admCreds), admMinted.out);
      const statusHelp = await runCotal(["status", "--help"]);
      check("#7563: status --help does not advertise --creds as a working named-agent credential",
        statusHelp.code === 0 && !/named agent: use an explicit connection credential/.test(statusHelp.out), statusHelp.out);
      const bareStatusCreds = await runCotal(["status", "--creds", admCreds]);
      check("#7563: bare status --creds exits 2 UNSUPPORTED with Next to remove only --creds and its value",
        bareStatusCreds.code === 2 && /Code:\s+UNSUPPORTED/.test(bareStatusCreds.out)
          && /Next\s+remove --creds and its value, then rerun the same command with the remaining arguments unchanged/.test(bareStatusCreds.out)
          && !/select a named agent read/.test(bareStatusCreds.out), bareStatusCreds);
      for (const [label, argv] of [
        ["status <agent>", ["status", "some_agent", "--space", "offlinecheck", "--creds", admCreds]],
        ["ps", ["ps", "--space", "offlinecheck", "--creds", admCreds]],
        ["stop", ["stop", "some_agent", "--space", "offlinecheck", "--creds", admCreds]],
        ["input", ["input", "some_agent", "hi", "--space", "offlinecheck", "--creds", admCreds]],
        ["attach", ["attach", "some_agent", "--space", "offlinecheck", "--creds", admCreds]],
        ["models", ["models", "--space", "offlinecheck", "--creds", admCreds]],
      ] as const) {
        const res = await runCotal([...argv]);
        check(`#7563: ${label} --creds exits 2 UNSUPPORTED with Next to drop --creds`,
          res.code === 2 && /Outcome:\s+refused/.test(res.out) && /Code:\s+UNSUPPORTED/.test(res.out) && /Next[\s\S]*without --creds/.test(res.out), res);
      }

      // Exported credentials carry a provisioning record. Standing credentials do not.
      const spacedJoinCreds = join(exports, "with space", "exp1s.creds");
      const provMinted = await runMint(["j_exp", "--expires-in", "2", "--provision", "--allow-subscribe", "general", "--allow-publish", "general", "--out", spacedJoinCreds, "--json"]);
      check("the two-second minimum still provisions and writes a credential", provMinted.code === 0 && existsSync(spacedJoinCreds), provMinted.out);
      const standingMint = await runMint(["standing_join", "--expires-in", "4", "--provision", "--allow-subscribe", "general", "--json"]);
      type MintReceipt = { result: { expiresAt: number; lifecycleUid: string; provisioned: boolean } };
      check("mint issues a short-lived standing join credential", standingMint.code === 0, standingMint.out);
      const { result: standing } = JSON.parse(standingMint.out) as MintReceipt;
      check("the standing credential was provisioned with an expiry", standing.provisioned && Number.isInteger(standing.expiresAt), standing);
      await wait(2100);
      await wait(Math.max(0, standing.expiresAt * 1000 - Date.now() + 100));
      const docExp = await runCotal(["doctor", "auth", "--space", "offlinecheck", "--json"]);
      const docExpLine = docExp.out.split("\n").find((t) => t.startsWith('{"schemaVersion"'));
      type DoctorRow = { label: string; path: string; state: string; repair: string | null };
      const docExpEnv = docExpLine ? JSON.parse(docExpLine) as { result?: { exported?: DoctorRow[]; items?: DoctorRow[] } } : {};
      const standingRow = docExpEnv.result?.items?.find((r) => r.label === "standing_join.creds");
      check("doctor auth distinguishes a file-only standing replacement from a join-ready one",
        docExp.code === 5 && standingRow?.state === "expired"
          && standingRow.repair?.includes("auth mint standing_join --replace --space offlinecheck --allow-subscribe general --allow-publish '' --no-persona`") === true
          && /file-only replacement.*join-ready replacement.*`--provision`.*broker.*lifecycle UID/.test(standingRow.repair), standingRow);
      const standingReplaced = await runMint(["standing_join", "--replace", "--space", "offlinecheck", "--provision", "--allow-subscribe", "general", "--allow-publish", "", "--no-persona", "--json"]);
      check("the join-ready standing replacement succeeds", standingReplaced.code === 0, standingReplaced.out);
      const { result: replacement } = JSON.parse(standingReplaced.out) as MintReceipt;
      check("the standing replacement provisions a fresh lifecycle",
        replacement.provisioned && /^[a-z0-9]{26,32}$/.test(replacement.lifecycleUid) && replacement.lifecycleUid !== standing.lifecycleUid, replacement);
      const expRow = (docExpEnv.result?.exported ?? []).find((r) => r.path === spacedJoinCreds);
      check("#7541: doctor auth expired repair includes --provision and shell-quotes the exported path",
        expRow?.state === "expired" && expRow.repair?.includes("--provision") === true && expRow.repair.includes(`'${spacedJoinCreds}'`), expRow);
      const remintedProv = await runMint(["j_exp", "--provision", "--identity", spacedJoinCreds, "--out", spacedJoinCreds, "--json"]);
      const remintLine = remintedProv.out.split("\n").find((t) => t.startsWith('{"schemaVersion"'));
      const remint = JSON.parse(remintLine ?? "{}").result as { lifecycleUid: string; principal: string } | undefined;
      const newUid = remint?.lifecycleUid ?? "";
      check("#7541: re-minting with --provision allocates and provisions a new lifecycleUid",
        remintedProv.code === 0 && /^[a-z0-9]{26,32}$/.test(newUid), remintedProv.out);
      const joinChild = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "cotal-child", "join", "--space", "offlinecheck", "--name", "alice", "--creds", spacedJoinCreds, "--lifecycle-uid", newUid, "--channel", "general"], { stdio: ["ignore", "pipe", "pipe"] });
      let joinOut = "";
      joinChild.stdout.on("data", (c: Buffer) => { joinOut += c.toString(); });
      joinChild.stderr.on("data", (c: Buffer) => { joinOut += c.toString(); });
      const joinClosed = new Promise<void>((resolve) => joinChild.once("close", () => resolve()));
      const joined = await until(() => joinOut.includes("holding presence in offlinecheck"), 15_000);
      const dm = await runCotal(["send", "--to", "alice", "renewed-inbox-proof"]);
      const received = await until(() => joinOut.includes("renewed-inbox-proof"), 10_000);
      const durable = remint !== undefined && await hasDurableMember("offlinecheck", remint.principal);
      joinChild.kill("SIGTERM");
      await joinClosed;
      check("#7541: renewed provisioned credential binds its new inbox and receives a DM",
        joined && dm.code === 0 && received && !/dm-durable-missing/i.test(joinOut), { joinOut, dm });
      check("the renewed credential establishes durable membership on general",
        durable && !/resolves to .* live lifecycle rows|boot durable self-join not yet established/.test(joinOut), joinOut);

      const complete = readFileSync(spacedJoinCreds, "utf8");
      const early = await runMint(["j_exp", "--provision", "--identity", spacedJoinCreds, "--out", spacedJoinCreds, "--json"]);
      check("renewing a provisioned credential before expiry leaves it in place and names a fresh-key alternative",
        early.code === 2 && /CONFLICT/.test(early.out) && /mint a fresh key/.test(early.out)
          && readFileSync(spacedJoinCreds, "utf8") === complete, early.out);
      const seedAt = complete.indexOf("-----BEGIN USER NKEY SEED-----");
      assert.ok(seedAt > 0, "minted credential must contain a user seed block");
      writeFileSync(spacedJoinCreds, complete.slice(0, seedAt));
      const truncatedJoin = await runCotal(["join", "--space", "offlinecheck", "--creds", spacedJoinCreds, "--lifecycle-uid", newUid, "--channel", "general"]);
      check("join refuses the provisioned export with no complete user seed block", truncatedJoin.code === 1 && truncatedJoin.out.includes("no complete user nkey seed block"), truncatedJoin.out);
      const docTruncated = await runCotal(["doctor", "auth", "--space", "offlinecheck", "--json"]);
      const docTruncatedLine = docTruncated.out.split("\n").find((line) => line.startsWith('{"schemaVersion"'));
      assert.ok(docTruncatedLine, docTruncated.out);
      const diagnostics = JSON.parse(docTruncatedLine) as { outcome: string; result: { findings: number; exported: { path: string; state: string; repair: string | null }[] } };
      const damaged = diagnostics.result.exported.find((row) => row.path === spacedJoinCreds);
      check("doctor flags a truncated export without turning it into a local-store finding",
        docTruncated.code === 0 && diagnostics.outcome === "ok" && diagnostics.result.findings === 0 && damaged?.state === "unreadable", diagnostics);
      check("doctor names the missing seed and offers restoration or a provisioned replacement with the original grants",
        damaged?.repair?.includes("no complete user nkey seed block") === true && damaged.repair.includes("Restore the complete credential file") && damaged.repair.includes("auth mint j_exp --provision --allow-subscribe general --allow-publish general") && !docTruncated.out.includes(jwtFromCreds(complete)!), damaged);

      const stopped = await down();
      check("offline rig: normal down and foreground up exit successfully", stopped.code === 0 && await exited === 0, stopped.out);

      const issued = await runMint(["example", "--json"]);
      const success = JSON.parse(issued.out.trim()) as { command: string; outcome: string };
      check("auth mint success names the operation in its JSON envelope",
        issued.code === 0 && success.command === "auth mint" && success.outcome === "ok", issued.out);
      for (const [args, status, code] of [
        [["--json"], 1, "USAGE_INVALID"],
        [["example", "--json"], 2, "CONFLICT"],
        [["example", "--json", "--out"], 1, "USAGE_INVALID"],
      ] as const) {
        const refused = await runMint([...args]);
        const failure = JSON.parse(refused.out.trim()) as { command: string; outcome: string; error?: { code: string } };
        check(`auth mint ${args.join(" ")} names the operation on refusal`,
          refused.code === status && failure.command === "auth mint" && failure.outcome === "refused" && failure.error?.code === code, refused.out);
      }

      for (const profile of ["agent", "observer", "admin"]) {
        const minted = await runMint([`offline_${profile}`, "--profile", profile, "--plain"]);
        const file = agentSecretFilePaths(stoppedRoot, "offlinecheck", `offline_${profile}`).creds;
        check(`stopped root mints ${profile} without repeating --server`, minted.code === 0 && existsSync(file) && /Broker footprint:\s+not provisioned by this command/.test(minted.out), minted.out);
        check(`offline ${profile} credential retains the original account`, credsClaims(readFileSync(file, "utf8")).nats?.issuer_account === credsClaims(readFileSync(agentSecretFilePaths(stoppedRoot, "offlinecheck", "live").creds, "utf8")).nats?.issuer_account);
      }
      const named = await runMint(["named_offline", "--space", "offlinecheck", "--plain"]);
      const namedFile = agentSecretFilePaths(stoppedRoot, "offlinecheck", "named_offline").creds;
      const liveFile = agentSecretFilePaths(stoppedRoot, "offlinecheck", "live").creds;
      check("#8302: naming the stopped local space mints from its original account without provisioning",
        named.code === 0 && existsSync(namedFile) && /Broker footprint:\s+not provisioned by this command/.test(named.out) &&
        credsClaims(readFileSync(namedFile, "utf8")).nats?.issuer_account === credsClaims(readFileSync(liveFile, "utf8")).nats?.issuer_account, named.out);
      const wrongName = await runMint(["wrong_name", "--space", "not_offlinecheck", "--plain"]);
      check("#8302: a different name does not mint from the stopped local account",
        wrongName.code === 2 && wrongName.out.includes("TARGET_NOT_FOUND") && !existsSync(agentSecretFilePaths(stoppedRoot, "offlinecheck", "wrong_name").creds), wrongName.out);
      const namedServer = await runMint(["named_offline_server", "--space", "offlinecheck", "--server", server, "--plain"]);
      const namedServerFile = agentSecretFilePaths(stoppedRoot, "offlinecheck", "named_offline_server").creds;
      check("naming the stopped local space with its recorded --server mints from its original account without provisioning",
        namedServer.code === 0 && existsSync(namedServerFile) && /Broker footprint:\s+not provisioned by this command/.test(namedServer.out) &&
        credsClaims(readFileSync(namedServerFile, "utf8")).nats?.issuer_account === credsClaims(readFileSync(liveFile, "utf8")).nats?.issuer_account, namedServer.out);
      const wrongServer = await runMint(["wrong_server", "--space", "offlinecheck", "--server", "nats://127.0.0.1:39999", "--plain"]);
      check("a different --server does not mint from the stopped local account",
        wrongServer.code === 2 && wrongServer.out.includes("TARGET_NOT_FOUND") && !existsSync(agentSecretFilePaths(stoppedRoot, "offlinecheck", "wrong_server").creds), wrongServer.out);
      const signer = join(exports, "signer.json");
      const exported = await runCotal(["auth", "signer", "--space", "offlinecheck", "--out", signer, "--plain"]);
      check("stopped root exports its signer without a broker", exported.code === 0 && existsSync(signer) && (statSync(signer).mode & 0o777) === 0o600, exported.out);
      for (const space of [[], ["--space", "offlinecheck"]]) {
        const provision = await runMint(["needsbroker", "--provision", ...space, "--plain"]);
        check(`stopped root ${space.length ? "with" : "without"} --space names the restart and publishes no provisioned credential`,
          provision.code === 2 && provision.out.includes("TARGET_UNAVAILABLE") && provision.out.includes("start it again with `cotal up`") &&
          !existsSync(agentSecretFilePaths(stoppedRoot, "offlinecheck", "needsbroker").creds), provision.out);
        check(`  #8379: ${space.length ? "with" : "without"} --space it says the mesh is not running and offers a file-only mint without --provision`,
          /the mesh "offlinecheck" in .* last ran at/.test(provision.out) && /omit --provision to mint only the private credential file/.test(provision.out), provision.out);
      }
      const provisionServer = await runMint(["needsbroker_server", "--provision", "--space", "offlinecheck", "--server", server, "--plain"]);
      check("stopped root with --space and its recorded --server still requires a live broker for --provision",
        provisionServer.code === 2 && provisionServer.out.includes("TARGET_UNAVAILABLE") && provisionServer.out.includes("start it again with `cotal up`") &&
        !existsSync(agentSecretFilePaths(stoppedRoot, "offlinecheck", "needsbroker_server").creds), provisionServer.out);
      check("  with --space and --server it says the mesh is not running and offers a file-only mint without --provision",
        /the mesh "offlinecheck" in .* last ran at/.test(provisionServer.out) && /omit --provision to mint only the private credential file/.test(provisionServer.out), provisionServer.out);
      const endpoint = await runMint(["caller", "--space", "offlinecheck", "--endpoint", "com.example.offline", "--out", join(exports, "caller.creds"), "--plain"]);
      check("stopped root still refuses named endpoint discovery and publishes no caller",
        endpoint.code === 2 && endpoint.out.includes("TARGET_UNAVAILABLE") && !existsSync(join(exports, "caller.creds")) && !endpoint.out.includes("omit --provision"), endpoint.out);
      check("offline signing started no stack process", !(await down()).out.includes("✓ stopped"));
    } finally {
      await down();
      if (up.exitCode === null) up.kill("SIGTERM");
      await exited;
      process.chdir(root);
      rmSync(stoppedRoot, { recursive: true, force: true });
      rmSync(exports, { recursive: true, force: true });
    }
  }

  console.log(`\nMINT-PROVISION SMOKE OK ✅  (${pass} passed)`);
} finally {
  for (const fn of cleanup.reverse()) await fn();
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
