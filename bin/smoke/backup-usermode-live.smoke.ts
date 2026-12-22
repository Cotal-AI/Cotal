/**
 * Live USER-AUTH backup lifecycle (the plan's "user-mode live restore" row) — a REAL Better Auth
 * IdP, a REAL `up --user-auth` mesh, and the REAL `cotal` binary as subprocesses:
 *
 *   A. `cotal up --user-auth --idp <real IdP> --detach` brings up the broker + auth service.
 *   B. user-mode state: a device login, a granted `cli` actor, a retained managed AGENT principal,
 *      a seeded channel registry entry, and a user-mode CHAT message.
 *   C. `cotal down --preserve-state` → a ready journal.
 *   D. `cotal backup create` (full) → the artifact binds to USER authority (the provider-scheme
 *      fingerprint over the root chain + owner secret + IdP pin + issuer + ledger), not static.
 *   E. `cotal up --restore` → an `active` journal; the restored mesh serves a USER-MODE connect
 *      (the identity plane — callout + exchange — not just the broker); the seeded channel and the
 *      seeded message survive; the retained agent principal is adoptable under the SAME principal.
 *   F. drift: ONE mutated user-authority input (the owner secret) before a second restore must fail
 *      CLOSED — journal still ready byte-identical, preserved source dev/ino untouched.
 *
 * COTAL_HOME is sandboxed; a fresh temp root and a free high port; kills only what it starts.
 * Needs nats-server on PATH. Run: pnpm smoke:backup-usermode:live  (pnpm build first — the
 * subprocesses run built dist).
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox, privateUserHome } from "@cotal-ai/smoke-kit";
import { approveDevice } from "../../implementations/auth/smoke/_device-approval.js";
import { jetstream, jetstreamManager, JetStreamApiError, PubHeaders } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { signedConnector } from "../../packages/core/smoke/_snapshot-ack.js";
privateUserHome();

const worktree = resolve(import.meta.dirname, "..", "..");

// COTAL_HOME must be sandboxed BEFORE any @cotal-ai module loads (module-level state reads it).
const home = mkdtempSync(join(tmpdir(), "cotal-bum-home-"));
const configDir = join(home, "xdg");
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = configDir;
const root = mkdtempSync(join(tmpdir(), "cotal-bum-root-"));
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const childEnv: NodeJS.ProcessEnv = { ...process.env, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1" };
childEnv.COTAL_NAME = "cli";
childEnv.COTAL_ID = "cli_send";

// better-auth is a dependency of implementations/auth, not of this root package, so it does not
// resolve from bin/. Resolve it from the package that owns it rather than widen root deps.
const authRequire = createRequire(join(worktree, "implementations", "auth", "package.json"));
const fromAuth = async (spec: string): Promise<Record<string, any>> =>
  import(pathToFileURL(authRequire.resolve(spec)).href) as Promise<Record<string, any>>;

const { betterAuth } = await fromAuth("better-auth");
const { memoryAdapter } = await fromAuth("better-auth/adapters/memory");
const { jwt } = await fromAuth("better-auth/plugins/jwt");
const { deviceAuthorization } = await fromAuth("better-auth/plugins/device-authorization");
const { bearer } = await fromAuth("better-auth/plugins/bearer");
const { toNodeHandler } = await fromAuth("better-auth/node");

const { CotalEndpoint, channelBucket, displayLabelStreamConfig, isReachable, mintCreds, mintLifecycleUid, newIdentity, principalKey } = await import("@cotal-ai/core");
const { authDir, loadSoleSpaceAuth, spaceSegment, userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
const { cotalAuthProvider, establishIdpSession, findActorUnified } = await import("@cotal-ai/auth");
const { PLUGIN_CHANNEL_PROJECTION_KEY } = await import("../../packages/core/src/plugin-channel-projection.js");
type DeviceLoginPrompt = import("@cotal-ai/auth").DeviceLoginPrompt;
type CotalMessage = import("@cotal-ai/core").CotalMessage;

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = `bum_${Math.floor(Math.random() * 1e6)}`;
const CLIENT_ID = "cotal-cli";
const BIN = join(worktree, "bin", "cotal.ts");
const TSX = join(worktree, "node_modules", ".bin", "tsx");
const CHANNEL = "general";
const SEEDED_TEXT = "seeded before the user-mode backup";
const LABEL_BODY = '{"labels":["before-cut"],"audit":{"owner":"original","actor":"person","uid":"old-uid"}}';

/** Use the same exact fixture grant on both listeners, without a display label service. */
async function labelFixture() {
  const auth = loadSoleSpaceAuth(authDir(root));
  if (!auth) throw new Error("display label fixture requires the retained account");
  const config = displayLabelStreamConfig(SPACE);
  const subject = `$KV.cotal_display_labels_${SPACE}.channel.preserved`;
  const absent = `$KV.cotal_display_labels_${SPACE}.channel.absent`;
  const connect = await signedConnector(auth, "user_backup_label_fixture", {
    pub: { allow: ["$JS.API.INFO", subject, absent, ...["INFO", "CREATE", "UPDATE", "MSG.GET", "MSG.DELETE", "PURGE"].map((verb) => `$JS.API.STREAM.${verb}.${config.name}`)] },
    sub: { allow: ["_INBOX_user_backup_label_fixture.>"] },
  });
  return { connect, config, subject, absent };
}

async function checkLabelFixture(fixture: Awaited<ReturnType<typeof labelFixture>>, restored: boolean): Promise<void> {
  const { connect, config, subject, absent } = fixture;
  const nc = await connect(SERVER);
  try {
    const manager = await jetstreamManager(nc);
    const js = jetstream(nc);
    if (!restored) {
      await manager.streams.add(config);
      check("user-mode fixture writer can publish before the restore", (await js.publish(subject, Buffer.from(LABEL_BODY))).stream === config.name);
      return;
    }
    const observed = await manager.streams.info(config.name);
    const message = await manager.streams.getMessage(config.name, { seq: 1 });
    const cas = headers();
    cas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, "1");
    const refuses = async (label: string, operation: () => Promise<unknown>, reason = /sealed/i) => {
      try { await operation(); check(label, false, "broker accepted the request"); }
      catch (error) { check(label, error instanceof JetStreamApiError && reason.test(error.message), String(error)); }
    };
    check("user-mode restore seals the fixture stream", observed.config.sealed === true);
    await refuses("the sealed stream refuses the held credential's CAS edit", () => js.publish(subject, Buffer.from("delayed fixture edit"), { headers: cas }));
    cas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, "0");
    await refuses("the sealed stream refuses the held credential's CAS create", () => js.publish(absent, Buffer.from("delayed fixture create"), { headers: cas }));
    await refuses("the sealed stream refuses the held credential's purge", () => manager.streams.purge(config.name));
    await refuses("the sealed stream refuses the held credential's message delete", () => manager.streams.deleteMessage(config.name, 1));
    const unsealed = { ...config, sealed: false };
    await refuses("the broker refuses to unseal the stream", () => manager.streams.update(config.name, unsealed));
    await refuses("the broker refuses to create a writable stream over the sealed name", () => manager.streams.add(config), /stream name already in use with a different configuration|sealed/i);
    const readback = await manager.streams.getMessage(config.name, { seq: 1 });
    check("the restored user-mode label stream preserves the row byte-for-byte after refused writes",
      message?.subject === subject && readback?.subject === subject && Buffer.from(readback.data).toString() === LABEL_BODY &&
      (await manager.streams.info(config.name)).state.messages === 1);
  } finally { await nc.close(); }
}

type HeldWrite = { subject: string; data: Uint8Array; expected: string };
type LabelState = { config: string; state: string; row: string; absent: string };

/** The stream, its first row and the never-written key, as one comparable string set. */
async function labelState(manager: Awaited<ReturnType<typeof jetstreamManager>>, fixture: Awaited<ReturnType<typeof labelFixture>>): Promise<LabelState> {
  const info = await manager.streams.info(fixture.config.name);
  const message = await manager.streams.getMessage(fixture.config.name, { seq: 1 });
  const absent = await manager.streams.getMessage(fixture.config.name, { last_by_subj: fixture.absent })
    .then((found) => found ? "present" : "no row", (error) => error instanceof JetStreamApiError ? `no row ${error.code}` : String(error));
  return {
    config: JSON.stringify(info.config), state: JSON.stringify(info.state), absent,
    row: JSON.stringify({ subject: message?.subject, seq: message?.seq, time: message?.time.toISOString(), data: Buffer.from(message?.data ?? []).toString("base64") }),
  };
}

/** Prepare the held label writes while the stream is still writable: the revisions are read now. */
async function prepareHeldWrites(fixture: Awaited<ReturnType<typeof labelFixture>>) {
  const nc = await fixture.connect(SERVER);
  try {
    const manager = await jetstreamManager(nc);
    const row = await manager.streams.getMessage(fixture.config.name, { last_by_subj: fixture.subject });
    const before = await labelState(manager, fixture);
    check("the held writes are prepared against the pre-cut row revision and an absent key",
      row?.seq === 1 && before.absent.startsWith("no row"), { seq: row?.seq, absent: before.absent });
    const edit: HeldWrite = { subject: fixture.subject, data: Buffer.from("held edit prepared before the cut"), expected: String(row?.seq) };
    const create: HeldWrite = { subject: fixture.absent, data: Buffer.from("held create prepared before the cut"), expected: "0" };
    return { edit, create, before };
  } finally { await nc.close(); }
}

/** Release the held requests on a new connection that presents the pre-cut credential. */
async function releaseHeldWrites(fixture: Awaited<ReturnType<typeof labelFixture>>, held: Awaited<ReturnType<typeof prepareHeldWrites>>, restore: string): Promise<void> {
  let nc;
  try { nc = await fixture.connect(SERVER); }
  catch (error) {
    check(`the pre-cut credential no longer authenticates after ${restore} (${String(error).slice(0, 120)})`, /authorization|authentication|permission/i.test(String(error)), String(error));
    return;
  }
  try {
    check(`the pre-cut credential still authenticates after ${restore}`, true);
    const manager = await jetstreamManager(nc);
    const js = jetstream(nc);
    const before = await labelState(manager, fixture);
    for (const [name, write] of [["edit", held.edit], ["create of an absent key", held.create]] as const) {
      const cas = headers();
      cas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, write.expected);
      try { await js.publish(write.subject, write.data, { headers: cas }); check(`the held ${name} is refused after ${restore}`, false, "broker accepted the request"); }
      catch (error) { check(`the held ${name} is refused after ${restore}`, error instanceof JetStreamApiError && /sealed/i.test(error.message), String(error)); }
    }
    try { await manager.streams.purge(fixture.config.name); check(`the held purge is refused after ${restore}`, false, "broker accepted the request"); }
    catch (error) { check(`the held purge is refused after ${restore}`, error instanceof JetStreamApiError && /sealed/i.test(error.message), String(error)); }
    const after = await labelState(manager, fixture);
    check(`after ${restore} the held requests left the row, the stream state and the absent key unchanged`,
      JSON.stringify(after) === JSON.stringify(before) && after.absent.startsWith("no row"), { before, after });
    check(`after ${restore} the restored row is the pre-cut row`, JSON.parse(after.row).seq === 1 && JSON.parse(after.row).subject === fixture.subject
      && Buffer.from(JSON.parse(after.row).data, "base64").toString() === LABEL_BODY && JSON.parse(held.before.row).time === JSON.parse(after.row).time, { before: held.before.row, after: after.row });
  } finally { await nc.close(); }
}

/** Run the REAL binary in the sandboxed workspace. ASYNC on purpose: a sync child would block this
 *  process's event loop — and the in-process IdP with it — deadlocking every user-mode step. */
function cotal(args: string[], timeoutMs = 120_000): Promise<{ status: number | null; out: string }> {
  return new Promise((resolveRun) => {
    const options = { cwd: root, env: childEnv };
    assertSmokeSandboxDown(sandbox, args, options);
    const child = spawn(TSX, [BIN, ...args], options);
    let out = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { out += d.toString(); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => { clearTimeout(timer); resolveRun({ status, out }); });
  });
}
const must = async (label: string, args: string[], timeoutMs?: number) => {
  const result = await cotal(args, timeoutMs);
  check(label, result.status === 0, result.out);
  return result;
};

// ---------- the dev IdP (the bootstrap the user-mode live smokes use) ----------
let handler: ReturnType<typeof toNodeHandler> | undefined;
const idpSrv = createServer((req, res) => handler!(req, res));
await new Promise<void>((r) => idpSrv.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idpSrv.address() as AddressInfo).port}`;
const base = `${origin}/api/auth`;
const ba = betterAuth({
  baseURL: origin,
  secret: "smoke-only-better-auth-secret-0123456789",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [
    jwt({ jwt: { issuer: origin, audience: origin } }),
    deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id: string) => id === CLIENT_ID }),
    bearer(),
  ],
});
handler = toNodeHandler(ba);
const signup = await ba.api.signUpEmail({
  body: { email: "human@example.test", password: "correct-horse-battery", name: "Human 42" },
  returnHeaders: true,
});
const cookie = signup.headers.get("set-cookie")!.split(";")[0];
const userId = signup.response.user.id;
const approve = (userCode: string) => approveDevice({ base, cookie, origin }, userCode);

const stateDir = userAuthStateDir(root, SPACE);
const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
const sourcePath = join(root, ".cotal", "nats");
const artifact = join(root, "full-backup");
const readJournal = () => JSON.parse(readFileSync(journalPath, "utf8")) as {
  state: string;
  restore?: { attemptId: string };
};

/** Read the stored CHAT backlog back through a directly-minted static admin tap — the sanctioned
 *  witness on a user mesh (only the `cotal mint` VERB is retired, not in-process minting). The read
 *  rides the product's own ephemeral-consumer history path: the admin profile grants
 *  CONSUMER.CREATE on CHAT but NOT STREAM.MSG.GET, so a direct get would be denied. */
async function chatHistory(): Promise<CotalMessage[]> {
  const auth = loadSoleSpaceAuth(authDir(root))!;
  const witness = new CotalEndpoint({
    space: SPACE,
    servers: SERVER,
    creds: await mintCreds(auth, newIdentity(), "admin"),
    card: { name: "backup-witness", kind: "agent" },
    registerPresence: false, watchPresence: false, watchChannels: false, consume: false,
  });
  await witness.start();
  try {
    return await witness.channelHistory(CHANNEL, { limit: 100 });
  } finally {
    await witness.stop().catch(() => {});
  }
}
const textsOf = (msgs: CotalMessage[]): string[] =>
  msgs.flatMap((m) => (m.parts ?? []).map((p) => (p as { text?: string }).text).filter((t): t is string => typeof t === "string"));

try {
  // ---------- A. a real user-auth mesh ----------
  console.log("A) cotal up --user-auth --idp <real IdP> --detach");
  const up = await must("up --user-auth exits 0",
    ["up", "--user-auth", "--idp", base, "--detach", "--server", SERVER, "--space", SPACE]);
  check("up announces the user-auth service", up.out.includes("user-auth service up"), up.out);
  const mesh = JSON.parse(readFileSync(join(home, "meshes", `${spaceSegment(SPACE)}.json`), "utf8")) as { mode: string };
  check('mesh is recorded mode "user"', mesh.mode === "user", mesh);

  // ---------- B. user-mode state ----------
  console.log("B) login + grant + retained agent + seeded channel + a user-mode message");
  const { sub } = await establishIdpSession({
    dir: home, idpUrl: base, clientId: CLIENT_ID,
    onPrompt: (p: DeviceLoginPrompt) => approve(p.userCode),
  });
  check("device login established", sub === userId, { sub, userId });
  // The operator actor needs scope "admin": `channel set` rides the "channel-writer" view and the
  // preserve cut speaks ctl.admin. EVERY ledger write happens BEFORE the backup — the ledger is an
  // authority input, so a re-grant after the artifact would itself be trust drift.
  await must("actor grant cli (scope incl. admin)",
    ["actor", "grant", "cli", "--sub", sub, "--full", "--scope", "spawn,role:default,admin", "--label", "smoke human"]);
  const OWNER = await cotalAuthProvider.ownerForLogin({ store: workspaceSecretStore(root), dir: stateDir, space: SPACE });
  // A retained MANAGED agent principal: real user-mode agent authority (ledger row + sentinel +
  // actor token), the material a same-principal resume must reuse rather than replace.
  // The uid is minted into a NAMED value rather than inline, because the assertion below compares
  // against it. See the comment on that cell for why nothing weaker works.
  const RETAINED_UID = mintLifecycleUid();
  const retained = await cotalAuthProvider.grantAgent({ custody: { kind: "foreground" },
    store: workspaceSecretStore(root), dir: stateDir, space: SPACE, broker: { server: SERVER }, owner: OWNER, actor: "worker",
    scope: [], allowSubscribe: [CHANNEL], allowPublish: [CHANNEL], role: "worker", parent: `${OWNER}.cli`,
    lifecycleUid: RETAINED_UID,
  });
  check("retained managed agent principal provisioned", !!retained.actorToken && !!retained.sentinelCreds);
  // ...and the provisioning cell above CANNOT SEE the field the retention actually rests on. It
  // reads the grant's return value, which is `{ actorToken, sentinelCreds }` and carries no uid, so
  // it passes identically whether or not the grant was given one. `lifecycleUid` is what SPEC 13.1's
  // predecessor-bearer defence is built on: it is stamped into the bearer so a predecessor
  // incarnation's still-unexpired bearer can never be minted the successor's broker authority at
  // connect. A cell that provisions a retained principal and reports success without ever observing
  // that field proves nothing about the property the field exists for.
  //
  // Presence on the row is NOT the assertion either, and this is the trap worth naming: the ledger
  // writes `row.lifecycleUid ?? mintLifecycleUid()`, so a row ALWAYS carries one. Stripping the
  // field from the grant above would leave the row populated with a uid the ledger invented, and a
  // presence check would stay green while the caller's value was silently discarded. Only the uid
  // THIS caller minted can fail, so that is what is compared. `grantAgent`'s options do declare
  // `lifecycleUid` required and the `??` exists for the ledger's other writer, but that declaration
  // is not what makes this cell safe: no build type-checks this file, so a call that drops the
  // field still runs, and a review dropped it and watched it run. The runtime equality is the
  // enforcement; the signature is only where the intent is written down.
  const retainedRow = findActorUnified(stateDir, OWNER, "worker");
  check("the retained agent's ledger row carries the lifecycle uid THIS grant minted",
    retainedRow?.lifecycleUid === RETAINED_UID, { row: retainedRow?.lifecycleUid, minted: RETAINED_UID });
  await must("seed channel registry",
    ["channel", "set", "preserved", "--desc", "survives user-mode restore", "--space", SPACE]);
  await must("user-mode send seeds a CHAT message", ["send", "--channel", CHANNEL, SEEDED_TEXT, "--space", SPACE]);
  const seededTexts = textsOf(await chatHistory());
  check("the seeded message is on the wire before the cut", seededTexts.includes(SEEDED_TEXT), seededTexts);
  const heldLabels = await labelFixture();
  await checkLabelFixture(heldLabels, false);
  const heldWrites = await prepareHeldWrites(heldLabels);

  // ---------- C. the preserve cut ----------
  console.log("C) down --preserve-state");
  await must("preserve cut", ["down", "--preserve-state"]);
  const ready = readJournal();
  check("preserve cut reaches a ready journal", ready.state === "ready", ready);
  check("broker is offline after the cut", !(await isReachable(SERVER)));

  // ---------- D. the full backup ----------
  console.log("D) backup create (full)");
  await must("full backup on a user mesh", ["backup", "create", artifact]);
  const manifest = JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")) as {
    mode: string; selection: string; displayLabels: string; authority?: { mode: string; scheme: string; authoritySha256: string };
  };
  check("artifact records auth mode user + full selection", manifest.mode === "user" && manifest.selection === "full", manifest);
  check("user-mode full artifact snapshots display labels", manifest.displayLabels === "snapshot");
  // The artifact binds to USER authority: the provider scheme over the root chain AND the user
  // trust inputs (owner secret, IdP pin, issuer, callout/sentinel, ledger) — never the static scheme.
  check("artifact binds to the USER authority fingerprint (not static)",
    manifest.authority?.mode === "user" && /^cotal-user-authority\/v2:/.test(manifest.authority.scheme ?? ""),
    manifest.authority);
  check("the authority fingerprint is a sha256 value", /^[0-9a-f]{64}$/.test(manifest.authority?.authoritySha256 ?? ""));

  // ---------- E. restore ----------
  console.log("E) up --restore → active journal, live identity plane, surviving state");
  const receipt = await must("restore the user-mode artifact",
    ["up", "--restore", artifact, "--detach", "--server", SERVER, "--space", SPACE]);
  const sourceCut = JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")).sourceCutAt;
  check("user-mode receipt gives the stopped label cut and read-only state",
    typeof sourceCut === "string" && receipt.out.includes(`Restored display labels are read-only (cut: ${sourceCut}).`), receipt.out);
  const active = readJournal();
  check("restore completes to an active journal", active.state === "active", active);
  await checkLabelFixture(heldLabels, true);
  await releaseHeldWrites(heldLabels, heldWrites, "the first restore");

  // THE IDENTITY PLANE, not just the broker: a user-mode connect has to go login → exchange →
  // bearer → callout on the RESTORED mesh, and land on the wire as the derived principal.
  const afterText = "posted after the user-mode restore";
  await must("the restored mesh serves a USER-MODE connect", ["send", "--channel", CHANNEL, afterText, "--space", SPACE]);
  const restored = await chatHistory();
  const restoredTexts = textsOf(restored);
  check("the seeded message survived the restore", restoredTexts.includes(SEEDED_TEXT), restoredTexts);
  check("the post-restore user-mode message is on the restored wire", restoredTexts.includes(afterText), restoredTexts);
  // The identity plane, proven on the wire: the post-restore frame carries the DERIVED principal
  // (owner.actor), so the callout really minted a scoped user JWT — not just a reachable broker.
  const afterFrame = restored.find((m) => textsOf([m]).includes(afterText));
  check("the post-restore message lands as the derived u_….cli principal",
    /^u_[a-z2-7]{26}\.cli$/.test(afterFrame?.from.id ?? ""), afterFrame?.from);
  check("…and that principal is the logged-in owner's cli actor",
    afterFrame?.from.id === principalKey(OWNER, "cli").key, { got: afterFrame?.from.id, want: principalKey(OWNER, "cli").key });
  const listed = await must("the channel list on the restored mesh", ["channel", "--space", SPACE]);
  check("the seeded channel registry entry survived the restore", /#preserved/.test(listed.out), listed.out);

  // Same-principal resume of the retained agent's AUTHORITY: the preserved material must still
  // adopt the SAME principal with the SAME envelope, and never mint a replacement.
  const adopted = await cotalAuthProvider.validateRetainedAgent({
    store: workspaceSecretStore(root), dir: stateDir, space: SPACE, owner: OWNER, actor: "worker",
    actorToken: retained.actorToken, sentinelCreds: retained.sentinelCreds,
  }).then((a: any) => ({ ok: true as const, a }), (e: Error) => ({ ok: false as const, e }));
  check("retained agent material resumes under the SAME principal after the restore",
    adopted.ok && adopted.a.owner === OWNER && adopted.a.actor === "worker" && adopted.a.role === "worker" &&
      adopted.a.parent === `${OWNER}.cli`,
    adopted.ok ? adopted.a : adopted.e.message);
  check("…and the resumed principal is the derived owner.actor key",
    adopted.ok && principalKey(OWNER, "worker").key === `${OWNER}.worker`);

  // A user-mode artifact holds no workflow runs, so the store this restore set aside holds their only
  // copy: the preview names them, and the cleanup deletes that store only with --discard-history.
  const previousStore = (JSON.parse(readFileSync(journalPath, "utf8")) as { restore?: { previousSource?: { identity: { path: string } } } }).restore?.previousSource?.identity.path ?? "";
  const cleanupPreview = await cotal(["backup", "cleanup-fallback", active.restore!.attemptId, "--dry-run"]);
  check("the cleanup-fallback preview names the workflow runs only the previous store holds",
    cleanupPreview.status === 0 && cleanupPreview.out.includes(`the previous store at ${previousStore} holds the only copy of the workflow runs`), cleanupPreview.out);
  const unconsented = await cotal(["clean", "restore-fallback", "--attempt", active.restore!.attemptId, "--force"]);
  check("…and the cleanup refuses without --discard-history, keeping that store",
    unconsented.status !== 0 && previousStore !== "" && existsSync(previousStore) && unconsented.out.includes("--discard-history"), unconsented.out);

  // ---------- F. one drift refusal, on a second restore ----------
  console.log("F) owner-secret drift before a second restore must fail CLOSED");
  await must("retire the first restore's fallback",
    ["clean", "restore-fallback", "--attempt", active.restore!.attemptId, "--force", "--discard-history"]);
  await must("second preserve cut", ["down", "--preserve-state"]);
  check("the second cut is ready", readJournal().state === "ready");
  const journalBefore = readFileSync(journalPath, "utf8");
  const sourceBefore = lstatSync(sourcePath, { bigint: true });
  const ownerSecretPath = join(stateDir, "owner-secret.json");
  const ownerSecretText = readFileSync(ownerSecretPath, "utf8");
  try {
    // ONE user-authority input, drifted: a different owner secret re-derives every principal, so
    // the artifact's authority fingerprint can no longer match the current trust state.
    writeFileSync(ownerSecretPath, JSON.stringify({ ver: 1, secretB64: Buffer.alloc(32, 7).toString("base64") }, null, 2));
    const drifted = await cotal(["up", "--restore", artifact, "--detach", "--server", SERVER, "--space", SPACE]);
    check("owner-secret drift refuses the restore with exit 2, not an unknown outcome", drifted.status === 2, drifted.out);
    check("…naming the authority-fingerprint mismatch",
      /authority fingerprint does not match current trust state/.test(drifted.out), drifted.out);
    check("…leaving the ready journal byte-identical", readFileSync(journalPath, "utf8") === journalBefore);
    const sourceAfter = lstatSync(sourcePath, { bigint: true });
    check("…leaving the preserved source untouched (same dev/ino)",
      sourceAfter.dev === sourceBefore.dev && sourceAfter.ino === sourceBefore.ino,
      { before: `${sourceBefore.dev}/${sourceBefore.ino}`, after: `${sourceAfter.dev}/${sourceAfter.ino}` });
    check("…and no broker was exposed by the refused restore", !(await isReachable(SERVER)));
  } finally {
    writeFileSync(ownerSecretPath, ownerSecretText);
  }
  // The control: with the SAME artifact and the drift reverted, the restore passes — so the refusal
  // above was the mutated authority input alone, not incidental state.
  await must("the same restore passes once the drift is reverted",
    ["up", "--restore", artifact, "--detach", "--server", SERVER, "--space", SPACE]);
  check("the reverted restore reaches an active journal", readJournal().state === "active", readJournal());
  await releaseHeldWrites(heldLabels, heldWrites, "the second restore");

  // ---------- G. the two plugin channel switch records ----------
  // Needs nats-server 2.12 or newer on PATH, as the whole suite does.
  console.log("G) the plugin channel switch records on a user mesh");
  const serve = ["--detach", "--server", SERVER, "--space", SPACE];
  const retire = (label: string) => must(label, ["clean", "restore-fallback", "--attempt", readJournal().restore!.attemptId, "--force", "--discard-history"]);
  await retire("retire the second restore's fallback");
  await must("third preserve cut", ["down", "--preserve-state"]);
  const absentBackup = join(root, "absent-registry-backup");
  await must("an absent client record: the registry backup is published", ["backup", "create", absentBackup, "--only", "registry"]);
  await must("…and restores registry only", ["up", "--restore", absentBackup, "--restore-only", "registry", ...serve]);
  await retire("retire the registry restore's fallback");
  // No shipped code switches plugin channels yet, so the test writes the client record alone.
  const subject = `$KV.${channelBucket(SPACE)}.${PLUGIN_CHANNEL_PROJECTION_KEY}`;
  const writer = await (await signedConnector(loadSoleSpaceAuth(authDir(root))!, "user_backup_switch_writer", {
    pub: { allow: [subject] }, sub: { allow: ["_INBOX_user_backup_switch_writer.>"] },
  }))(SERVER);
  try { await jetstream(writer, { checkAPI: false }).publish(subject, JSON.stringify({ enabled: true, epoch: 0 })); }
  finally { await writer.close(); }
  await must("fourth preserve cut", ["down", "--preserve-state"]);
  const clientOn = /the client record says plugin channels are on/;
  const unpublished = join(root, "disagreeing-registry-backup");
  const refusedBackup = await cotal(["backup", "create", unpublished, "--only", "registry"]);
  check("a disagreeing pair: the registry backup refuses with exit 2 and publishes nothing", refusedBackup.status === 2 && !existsSync(unpublished), refusedBackup.out);
  check("…naming the client record", clientOn.test(refusedBackup.out), refusedBackup.out);
  const disagreeing = join(root, "disagreeing-full-backup");
  await must("…while a full backup is published", ["backup", "create", disagreeing]);
  const cut = lstatSync(sourcePath, { bigint: true });
  for (const [label, flags] of [["full", []], ["registry-only", ["--restore-only", "registry"]]] as const) {
    const refused = await cotal(["up", "--restore", disagreeing, ...flags, ...serve]);
    check(`…and its ${label} restore refuses with exit 2, naming the client record`, refused.status === 2 && clientOn.test(refused.out), refused.out);
    const after = lstatSync(sourcePath, { bigint: true });
    check(`…leaving the preserved store back and the journal ready after the ${label} restore`,
      readJournal().state === "ready" && after.dev === cut.dev && after.ino === cut.ino, readJournal());
  }

  console.log(`\nBACKUP USER-MODE SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
  if (fail || pass !== 77) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error("  ✗ scenario threw:", e);
  process.exitCode = 1;
} finally {
  await cotal(["down", "--yes"], 60_000); // idempotent — kills by ITS OWN pid files only
  idpSrv.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.exit(process.exitCode ?? 0);
