/**
 * ELEVATED-VIEWS smoke — the exchange-gated per-connection profiles (`act.view`) pinned
 * broker-free at every layer:
 *
 *   A. ordinary issuer ↔ validator inverse, with service-only issuance refused; an unknown
 *      view is rejected at MINT and (via a hand-signed token) at VALIDATE — the enum is closed on
 *      both sides;
 *   B. the central policy table: `deployer` is spawn-gated (own-team deploys are spawn-grade),
 *      every other view is admin-gated;
 *   C. the callout profile switch: no view → agent profile (ACL resolver consulted); a view mints
 *      its profile WITHOUT the channel resolver; a view whose capability list lacks its required
 *      scope refuses to mint (defense in depth); the deployer view's control grant is the
 *      PRIVILEGED tier, never admin;
 *   D. the bridge (synthetic EdDSA IdP): a view exchange is authorized against the FRESH ledger
 *      grant — under-scoped refuses naming the re-grant, granted mints `act.view` lifecycle-BOUND
 *      to the grant row's uid, unknown views refuse, and a uid-less grant cannot mint at all;
 *   E. the connect boundary (`ledgerAuthorizeConnect`, real ledger dir): a VIEW bearer rides the
 *      same lifecycle-equality gate as every other bearer — claimless refuses, and a predecessor
 *      incarnation's still-live view bearer is DENIED after the alias's re-grant rotates the row
 *      (the elevated stale-lifecycle crossover, security HIGH).
 *
 * Run: pnpm smoke:views
 */
import { SignJWT, decodeJwt, generateKeyPair } from "jose";
import type { CryptoKey } from "jose";
import {
  chatStream,
  spacePrefix, mintLifecycleUid, mintSessionId, mintGeneration, permissionsFor, type MintOpts, type Profile } from "@cotal-ai/core";
// One lifecycle for the smoke's minted agent grants (SPEC 13.1: grants are lifecycle-keyed).
const smokeUid = mintLifecycleUid();
import {
  USER_TOKEN_VIEWS,
  VIEW_REQUIRED_SCOPE,
  calloutPermissions,
  createIdpBridge,
  createUserTokenIssuer,
  deriveOwnerForIdpSubject,
  generateSigningKey,
  validateUserToken,
  type UserTokenView,
  type ValidatedUserToken,
} from "../src/index.js";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish, passed, failed } = createSuite();
async function rejects(name: string, fn: () => Promise<unknown> | unknown, needle?: string) {
  try {
    await fn();
    check(`${name} (expected rejection)`, false);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    check(needle && !msg.includes(needle) ? `${name} (wrong reason: ${msg})` : name, !needle || msg.includes(needle));
  }
}

const SPACE = "demo";
const OWNER = "u_" + "a".repeat(26);

// ---------- A. issuer ↔ validator inverse ----------
console.log("A. issuer ↔ validator view inverse");
const signing = await generateSigningKey();
const issuer = createUserTokenIssuer({ issuer: "https://views.test", key: signing });
// The one session a session-caller bearer is bound to (#2312). In production the exchange stamps
// what the identity plane read from the session row; here the issuer's own claim check is the gate.
const SESSION = { endpoint: "manager", sessionId: mintSessionId(), epoch: 1, exp: Math.floor(Date.now() / 1000) + 300 };
// The one object a transfer-writer bearer may upload (#1499).
const TRANSFER = { instanceId: "m".repeat(26), hex: "a".repeat(64) };
for (const view of USER_TOKEN_VIEWS) {
  if (view === "service-endpoint") {
    await rejects("service-endpoint refuses ordinary issuer", () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view }), "dedicated service authority");
    continue;
  }
  const required = VIEW_REQUIRED_SCOPE[view];
  const token = await issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", scope: required ? [required] : [], view, lifecycleUid: smokeUid, ...(view === "manager-caller" ? { managerInstanceId: "m".repeat(26) } : {}), ...(view === "session-caller" ? { session: SESSION } : {}), ...(view === "transfer-writer" ? { transferWriter: TRANSFER } : {}) });
  const v = await validateUserToken(token, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE });
  const s = v.act.session;
  const sessionIntact = view === "session-caller"
    ? s !== undefined && s.endpoint === SESSION.endpoint && s.sessionId === SESSION.sessionId && s.epoch === SESSION.epoch && s.exp === SESSION.exp
    : s === undefined;
  check(`view "${view}" round-trips mint → validate (lifecycle${view === "session-caller" ? " and session" : ""} claim intact)`,
    v.act.view === view && v.act.lifecycleUid === smokeUid && sessionIntact, v.act);
}
{
  const plain = await issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", scope: ["spawn"] });
  const v = await validateUserToken(plain, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE });
  check("a view-less bearer stays view-less (agent profile default)", v.act.view === undefined);
}
await rejects("manager-caller refuses to mint without managerInstanceId",
  () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view: "manager-caller", lifecycleUid: smokeUid }), "requires managerInstanceId");
await rejects("managerInstanceId refuses to mint without manager-caller",
  () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view: "admin", scope: ["admin"], lifecycleUid: smokeUid, managerInstanceId: "m".repeat(26) }), "valid only with view");
await rejects("session-caller refuses to mint without a session claim",
  () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view: "session-caller", lifecycleUid: smokeUid }), "come together or not at all");
{
  // The serving instance is optional on the claim: a bearer minted before the field existed carries
  // none, and one that carries it round-trips with the same instance.
  const scoped = { ...SESSION, sessionId: mintSessionId(), instanceId: "i".repeat(26) };
  const token = await issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view: "session-caller", scope: [], lifecycleUid: smokeUid, session: scoped });
  const v = await validateUserToken(token, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE });
  check("a session claim that names the serving instance round-trips mint → validate",
    v.act.session?.instanceId === scoped.instanceId && v.act.session.sessionId === scoped.sessionId, v.act.session);
  await rejects("a session claim whose instance is not a lifecycle token refuses to mint",
    () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view: "session-caller", scope: [], lifecycleUid: smokeUid, session: { ...SESSION, instanceId: "Not-A-Token" } }),
    "serving instance");
}
await rejects("a session claim refuses to mint with another view",
  () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", view: "admin", scope: ["admin"], lifecycleUid: smokeUid, session: SESSION }), "come together or not at all");
await rejects(
  "an unknown view is rejected at MINT",
  () => issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", scope: ["admin"], view: "root" as UserTokenView }),
  "not a known view",
);
{
  // Hand-sign a structurally-valid token carrying an unknown view with the ISSUER's own key — the
  // validator must reject it (the closed enum holds even against a compromised/buggy minter).
  const now = Math.floor(Date.now() / 1000);
  const crafted = await new SignJWT({
    scope: ["admin"],
    ver: 1,
    act: { owner: OWNER, actor: "cli", scope: ["admin"], view: "root" },
  })
    .setProtectedHeader({ alg: "EdDSA", kid: signing.kid })
    .setSubject(OWNER)
    .setIssuer("https://views.test")
    .setAudience(SPACE)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 60)
    .sign(signing.privateKey);
  await rejects(
    "an unknown view is rejected at VALIDATE (fail-closed, never a profile fallback)",
    () => validateUserToken(crafted, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE }),
    "not a known view",
  );
}

// ---------- B. the central policy table ----------
console.log("B. view → required-scope policy table");
check('deployer is spawn-gated (own-team deploys are spawn-grade)', VIEW_REQUIRED_SCOPE.deployer === "spawn");
check('manager-service is supervise-gated (remote manager authority is distinct)', VIEW_REQUIRED_SCOPE["manager-service"] === "supervise");
for (const view of USER_TOKEN_VIEWS.filter((v) => v !== "deployer" && v !== "manager-service" && v !== "manager-caller" && v !== "session-caller" && v !== "service-endpoint" && v !== "dm-reader"))
  check(`${view} is admin-gated (operator authority)`, VIEW_REQUIRED_SCOPE[view] === "admin");
check("manager-caller adds no capability requirement", VIEW_REQUIRED_SCOPE["manager-caller"] === undefined);
check("session-caller adds no capability requirement (the redeemed session grant is the authority)", VIEW_REQUIRED_SCOPE["session-caller"] === undefined);
check("dm-reader adds no capability requirement (the purpose-bound IdP proof is the authority)", VIEW_REQUIRED_SCOPE["dm-reader"] === undefined);
check(
  "backup/restore are not name-only views (exact stream/session confinement needs operation-bound credentials)",
  !USER_TOKEN_VIEWS.some((view) => view === ("backup" as UserTokenView) || view === ("restore" as UserTokenView)),
);

// ---------- C. the callout profile switch ----------
console.log("C. callout profile switch");
const CONN = "ibx" + "c".repeat(32);
/** The connection's server-assigned history-reader id (core's `calloutReaderId`). */
const READER = `N${"A".repeat(55)}_7`;
// `uid: null` (an explicit sentinel, not undefined - a default parameter would silently refill it)
// builds the CLAIMLESS bearer shape for the refusal probes.
const MANAGER_IID = "m".repeat(26);
const tok = (view: UserTokenView | undefined, caps: string[], uid: string | null = smokeUid): ValidatedUserToken => ({
  owner: OWNER,
  space: SPACE,
  scope: caps,
  act: { owner: OWNER, actor: "cli", scope: caps, ...(uid !== null ? { lifecycleUid: uid } : {}), ...(view ? { view } : {}), ...(view === "manager-caller" ? { managerInstanceId: MANAGER_IID } : {}) },
  ver: 1,
  exp: Math.floor(Date.now() / 1000) + 60,
});
let aclConsulted = 0;
// The fake ledger row the resolver serves: the CURRENT grant. `rowScope` is mutated by the
// narrowed-grant probes below, exactly like an operator revoke landing between the connect
// gate's read and the mint.
let rowScope = ["spawn", "admin", "role:default"];
const forView = calloutPermissions(() => {
  aclConsulted++;
  return { allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: smokeUid, scope: rowScope };
});
let managerGate: "open" | "closed" | "foreign" = "open";
const forManagerView = calloutPermissions(
  () => ({ allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: smokeUid, scope: rowScope }),
  async (owner, instanceId) => {
    if (managerGate === "closed") throw new Error(`manager instance ${instanceId} is not open at the permission mint`);
    if (managerGate === "foreign") throw new Error(`manager instance ${instanceId} is not this owner's at the permission mint`);
    if (owner !== OWNER || instanceId !== MANAGER_IID) throw new Error("manager gate fixture mismatch");
  },
);
type Perms = { sub?: { allow?: string[] }; pub?: { allow?: string[] } };
{
  const listing = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 600), acceptedToken: "a".repeat(32) };
  const principal = { owner: OWNER, actor: "cli", connId: CONN, readerId: READER, lifecycleUid: smokeUid };
  const project = calloutPermissions(
    () => ({ allowPublish: ["general"], allowSubscribe: ["general"], lifecycleUid: smokeUid, scope: rowScope }),
    async () => {}, undefined, undefined, undefined,
    async ({ mint, seeActivation }) => {
      if (seeActivation !== "not-activated") throw new Error("production callout must be dormant");
      return mint(listing);
    },
  );
  const cases: Array<[UserTokenView | undefined, string[], Profile, MintOpts]> = [
    [undefined, ["spawn"], "agent", { allowPublish: ["general"], allowSubscribe: ["general"], capabilities: ["spawn"], listing }],
    ["deployer", ["spawn"], "deployer", { controlTier: "privileged" }],
    ["manager-caller", ["spawn"], "manager-caller", { capabilities: ["spawn"], lifecycleUid: smokeUid, managerInstanceId: MANAGER_IID, listing }],
    ["channel-purger", ["admin"], "channel-purger", { listing }],
  ];
  for (const [view, scope, profile, opts] of cases) {
    const bytes = JSON.stringify(await project(tok(view, scope), CONN, READER));
    check(`${profile} callout retains the incumbent permission bytes`, bytes === JSON.stringify(permissionsFor(profile, SPACE, principal, opts)));
  }
}
{
  const manager = await forManagerView(tok("manager-caller", ["spawn"]), CONN, READER) as Perms;
  const pub = manager.pub?.allow ?? [];
  const sub = manager.sub?.allow ?? [];
  check("manager-caller emits manager instance rows only",
    pub.some((s) => s.includes(`.ep.inst.manager.${MANAGER_IID}.describe.`))
    && !pub.some((s) => s.includes(".ep.one.manager.") || s.includes(".ep.all.manager."))
    && !pub.some((s) => /\.ep\.inst\.manager\.[*>]\./.test(s)), pub);
  check("manager-caller retains contract reads, its reply rail, goal progress, and its own inbox",
    pub.some((s) => s.includes("$JS.API.DIRECT.GET.EPC_"))
    && sub.some((s) => s === `_INBOX_${CONN}.>`)
    && sub.some((s) => s.includes(".ep.reply."))
    && sub.some((s) => s.includes(".epe.manager.")), { pub, sub });
  rowScope = ["spawn", "run", "admin", "role:default"];
  const widened = await forManagerView(tok("manager-caller", ["spawn"]), CONN, READER) as Perms;
  check("widening the row after exchange adds no run or admin rows to the bearer",
    !(widened.pub?.allow ?? []).some((s) => s.includes(".run-start.") || s.includes(".purge.")), widened.pub);
  rowScope = ["agent-skills"];
  const skillsOnly = await forManagerView(tok("manager-caller", ["agent-skills"]), CONN, READER) as Perms;
  const requests = (skillsOnly.pub?.allow ?? []).filter((s) => /\.ep\./.test(s));
  check("a skills-only row carries no person or baseline command", requests.length > 0 && requests.every((s) => s.includes(`.ep.inst.manager.${MANAGER_IID}.describe.`)), requests);
  for (const view of [undefined, "deployer", "admin", "dm-reader"] as const)
    await rejects(`a skills-only row refuses the ${view ?? "agent"} sign-in`, async () => forView(tok(view, ["agent-skills"]), CONN, READER), 'whole scope is "agent-skills"');
  for (const signed of [[], ["spawn"]])
    await rejects(`a row narrowed to skills refuses a view signed before with ${JSON.stringify(signed)}`,
      () => forManagerView(tok("manager-caller", signed), CONN, READER), "re-exchange for a fresh bearer");
  rowScope = ["agent-skills", "spawn"];
  check("a wider row that also holds agent-skills keeps its ordinary commands",
    ((await forManagerView(tok("manager-caller", ["agent-skills", "spawn"]), CONN, READER) as Perms).pub?.allow ?? []).some((s) => s.includes(".ps.")));
  rowScope = ["spawn", "admin", "role:default"];
  managerGate = "closed";
  await rejects("manager-caller refuses when the gate is not open at the permission mint",
    () => forManagerView(tok("manager-caller", ["spawn"]), CONN, READER), "not open");
  managerGate = "foreign";
  await rejects("manager-caller refuses when the gate no longer belongs to the bearer's owner",
    () => forManagerView(tok("manager-caller", ["spawn"]), CONN, READER), "not this owner's");
  managerGate = "open";
}
{
  const before = aclConsulted;
  const agent = forView(tok(undefined, ["spawn"]), CONN, READER) as Perms;
  check("no view → agent profile (channel ACL resolver consulted)", aclConsulted === before + 1 && (agent.sub?.allow ?? []).length > 0);
}
{
  // On a user mesh the token is delegation authority only; the bearer binds its row's own role.
  rowScope = ["spawn", "role:worker"];
  const agent = forView(tok(undefined, ["spawn", "role:worker"]), CONN, READER) as Perms;
  check("a role:<r> scope token mints no task-queue row for that role on a user mesh",
    (agent.pub?.allow ?? []).length > 0 && !(agent.pub?.allow ?? []).some((s) => s.includes("svc_worker")), agent.pub);
  rowScope = ["spawn", "admin", "role:default"];
}
{
  const before = aclConsulted;
  const admin = forView(tok("admin", ["spawn", "admin"]), CONN, READER) as Perms;
  // The god-view is the enumerated MESSAGING plane (SPEC 13.9/13.11): chat/inst/svc, never the
  // space-wide `>` (it would plain-subscribe every v0.4 endpoint request rail).
  check("admin view subscribes the messaging plane (chat/inst/svc), never the space-wide tap",
    ["chat", "inst", "svc"].every((pl) => (admin.sub?.allow ?? []).includes(`${spacePrefix(SPACE)}.${pl}.>`))
    && !(admin.sub?.allow ?? []).includes(`${spacePrefix(SPACE)}.>`), admin.sub);
  check("admin view RE-READS the current row at the mint (the mint trusts the fresh read, not the connect gate's)", aclConsulted === before + 1);
  check(
    "admin view carries NO chat publish (read-only by ACL)",
    !(admin.pub?.allow ?? []).some((s) => s.includes(".chat.") && !s.startsWith("$JS")),
    admin.pub,
  );
}
{
  const purger = forView(tok("channel-purger", ["spawn", "admin"]), CONN, READER) as Perms;
  check("channel-purger view holds the filtered CHAT purge grant", (purger.pub?.allow ?? []).includes(`$JS.API.STREAM.PURGE.${chatStream(SPACE)}`), purger.pub);
}
{
  // 1d: the deployer view carries the v0.4 ep PRIVILEGED instrument rows (the manager `ctl` tiers
  // are deleted). Its grant includes an ep `spawn` request row (privileged set) but NEVER the
  // any-mode `despawn` row (the admin instrument set — the owner-equality bypass it must not get).
  const dep = forView(tok("deployer", ["spawn"]), CONN, READER) as Perms;
  const pub = dep.pub?.allow ?? [];
  check("deployer view control grant carries the PRIVILEGED ep set (an ep `spawn` request row)",
    pub.some((s) => s.includes(".ep.one.manager.spawn.")), dep.pub);
  check("…and NEVER the admin ep set (no any-mode `despawn` row → no owner-equality bypass)",
    !pub.some((s) => s.includes(".despawn.any.")), dep.pub);
}
for (const [view, caps] of [
  ["admin", ["spawn", "role:default"]],
  ["purger", ["spawn"]],
  ["channel-writer", ["spawn"]],
  ["deployer", ["role:default"]],
] as Array<[UserTokenView, string[]]>) {
  try {
    forView(tok(view, caps), CONN, READER);
    check(`view "${view}" without its required scope refuses to mint`, false);
  } catch (e) {
    check(`view "${view}" without its required scope refuses to mint`, String(e).includes("without capability"));
  }
}
{
  // The view arm's same-depth lifecycle re-assert (the agent arm's resolver refuses claimless;
  // the elevated arm must too): a CLAIMLESS view bearer mints NOTHING, even in a composition
  // that never ran the connect gate.
  try {
    forView(tok("admin", ["spawn", "admin"], null), CONN, READER);
    check("a CLAIMLESS view bearer refuses to mint the elevated profile", false);
  } catch (e) {
    check("a CLAIMLESS view bearer refuses to mint the elevated profile", String(e).includes("no lifecycle claim"));
  }
}
{
  // THE MINT-TIME TOCTOU (freelance, D7 round): the connect gate's ledger read is NOT the final
  // read before the elevated mint. The mint re-reads the CURRENT row and trusts THAT.
  // (a) The alias was re-granted mid-connect: the bearer's uid is no longer the row's.
  try {
    forView(tok("admin", ["spawn", "admin"], "y".repeat(26)), CONN, READER);
    check("a bearer for a re-granted alias refuses AT THE MINT (view arm)", false);
  } catch (e) {
    check("a bearer for a re-granted alias refuses AT THE MINT (view arm)", String(e).includes("re-granted during connect"));
  }
  // (b) The grant was NARROWED mid-connect (operator revoked "admin"): the elevated mint refuses.
  rowScope = ["spawn", "role:default"];
  try {
    forView(tok("admin", ["spawn", "admin"]), CONN, READER);
    check("a grant narrowed mid-connect refuses the elevated mint (view arm)", false);
  } catch (e) {
    check("a grant narrowed mid-connect refuses the elevated mint (view arm)", String(e).includes("no longer in the actor's CURRENT grant"));
  }
  // (c) The AGENT arm re-contains its capabilities against the current row too (same class:
  // `capabilities: caps` gates spawn grants and must not ride a stale bearer past a revoke).
  try {
    forView(tok(undefined, ["spawn", "admin"]), CONN, READER);
    check("a grant narrowed mid-connect refuses stale capabilities (agent arm)", false);
  } catch (e) {
    check("a grant narrowed mid-connect refuses stale capabilities (agent arm)", String(e).includes("no longer in the actor's CURRENT grant"));
  }
  rowScope = ["spawn", "admin", "role:default"];
}

// ---------- D. the bridge authorizes views against the fresh grant ----------
console.log("D. bridge view authorization (synthetic EdDSA IdP)");
const idpKeys = await generateKeyPair("EdDSA", { extractable: true });
const IDP_ISS = "https://idp.views.test";
const idpToken = async (sub: string) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA" })
    .setSubject(sub)
    .setIssuer(IDP_ISS)
    .setAudience(IDP_ISS)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(idpKeys.privateKey);
};
const SECRET = "s".repeat(32);
let grantScope: string[] = ["spawn", "role:default"];
const grantUid = mintLifecycleUid();
const bridge = createIdpBridge({
  space: SPACE,
  spaceSecret: SECRET,
  issuer,
  idp: { issuer: IDP_ISS, audience: IDP_ISS, key: idpKeys.publicKey as CryptoKey },
  authorizeActor: () => ({ scope: grantScope, lifecycleUid: grantUid }),
  mintConnectCredential: async () => "root0001", // R1: the v0.4 bridge requires the mint hook
});
{
  // The MINT boundary refuses a uid-less grant (a pre-cut row cannot mint a bearer of ANY shape,
  // view or plain — the connect gate would refuse it anyway; fail at the earlier boundary).
  const uidless = createIdpBridge({
    space: SPACE,
    spaceSecret: SECRET,
    issuer,
    idp: { issuer: IDP_ISS, audience: IDP_ISS, key: idpKeys.publicKey as CryptoKey },
    authorizeActor: () => ({ scope: ["spawn", "admin"] }),
    mintConnectCredential: async () => "root0001", // R1: the v0.4 bridge requires the mint hook
  });
  await rejects(
    "a grant row without a lifecycleUid cannot mint (view exchange)",
    async () => uidless.exchange(await idpToken("u1"), { actor: "cli", view: "admin" }),
    "no lifecycleUid",
  );
  await rejects(
    "a grant row without a lifecycleUid cannot mint (plain exchange)",
    async () => uidless.exchange(await idpToken("u1"), { actor: "cli" }),
    "no lifecycleUid",
  );
}
await rejects(
  'an under-scoped admin-view exchange refuses, naming scope "admin" + the ADD re-grant',
  async () => bridge.exchange(await idpToken("u1"), { actor: "cli", view: "admin" }),
  'needs scope "admin"',
);
{
  // This bridge's authorizeActor supplies scope and a uid and NO ACLs, which is the shape a custom
  // IdP integration can legitimately have. The refusal has no row to render, so it must not promise
  // one: "run exactly the line below" is only true on the branch that was handed the real read and
  // post sets. Naming a remedy that is not at the render site is the same defect as printing a
  // command with values it invented.
  let noAcl = "";
  try {
    await bridge.exchange(await idpToken("u1"), { actor: "cli", view: "admin" });
  } catch (e) {
    noAcl = (e as Error).message;
  }
  check(
    "the no-ACL view refusal promises no line to run, and prints no grant command at all",
    /no ready-to-run line/.test(noAcl) && !/line below/.test(noAcl) && !/cotal actor grant/.test(noAcl),
    noAcl,
  );
}
await rejects(
  "an unknown view refuses at the bridge",
  async () => bridge.exchange(await idpToken("u1"), { actor: "cli", view: "root" as UserTokenView }),
  "not a known view",
);
{
  const dep = await bridge.exchange(await idpToken("u1"), { actor: "cli", view: "deployer" });
  check("a spawn-scoped deployer-view exchange passes (no admin needed)", (decodeJwt(dep.token).act as { view?: string }).view === "deployer");
}
{
  grantScope = ["spawn", "role:default", "admin"];
  const adm = await bridge.exchange(await idpToken("u1"), { actor: "cli", view: "admin" });
  const claims = decodeJwt(adm.token);
  check("an admin-scoped admin-view exchange mints act.view", (claims.act as { view?: string }).view === "admin");
  check("…bound to the derived owner", claims.sub === deriveOwnerForIdpSubject(SECRET, IDP_ISS, "u1"));
  check(
    "…and lifecycle-BOUND to the grant row's uid (views carry the claim like every bearer)",
    (claims.act as { lifecycleUid?: string }).lifecycleUid === grantUid,
    claims.act,
  );
}

// ---------- E. the connect boundary: views ride the SAME lifecycle-equality gate ----------
console.log("E. connect-boundary lifecycle equality for views (real ledger dir)");
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: pathJoin } = await import("node:path");
  const { grantActor, ledgerAuthorizeConnect } = await import("../src/ledger.js");
  const { NO_AGENT_LINKS } = await import("../src/agent-link-reader.js");
  const dir = mkdtempSync(pathJoin(tmpdir(), "views-lc-"));
  try {
    const authorize = ledgerAuthorizeConnect(dir, NO_AGENT_LINKS);
    // Incarnation A: grant the interactive row, mint an ADMIN VIEW bearer stamped with A's uid
    // (exactly what the bridge mints), and validate it — the connect gate must PASS it.
    const rowA = grantActor(dir, { owner: OWNER, actor: "cli", scope: ["spawn", "admin"], allowSubscribe: ["general"], allowPublish: ["general"] });
    const bearerA = await issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", scope: ["spawn", "admin"], view: "admin", lifecycleUid: rowA.lifecycleUid });
    const vA = await validateUserToken(bearerA, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE });
    let okA = true;
    try { await authorize(vA); } catch { okA = false; }
    check("incarnation A's admin-view bearer connects while A IS the current row", okA);
    // Re-grant (upsert) rotates the row's lifecycle uid to incarnation B. A's STILL-UNEXPIRED
    // view bearer must now be DENIED at connect — the elevated stale-lifecycle crossover: row
    // existence + scope alone would mint A's bearer the full admin profile under B.
    const rowB = grantActor(dir, { owner: OWNER, actor: "cli", scope: ["spawn", "admin"], allowSubscribe: ["general"], allowPublish: ["general"] });
    check("the re-grant rotated the row's lifecycle uid", rowB.lifecycleUid !== rowA.lifecycleUid, { a: rowA.lifecycleUid, b: rowB.lifecycleUid });
    await rejects(
      "incarnation A's still-live ADMIN-VIEW bearer is DENIED after the re-grant (no view carve-out)",
      () => authorize(vA),
      "not the actor's current incarnation",
    );
    // And a CLAIMLESS view bearer (hand-signed shape - the bridge can no longer mint one) is
    // refused outright: no missing-claim fallback on the elevated path either.
    const claimless = await issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", scope: ["spawn", "admin"], view: "admin" });
    const vClaimless = await validateUserToken(claimless, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE });
    await rejects(
      "a CLAIMLESS admin-view bearer is refused at connect (no missing-claim fallback)",
      () => authorize(vClaimless),
      "no lifecycle claim",
    );
    // The fresh incarnation's own bearer still connects (the gate denies staleness, not views).
    const bearerB = await issuer.issue({ owner: OWNER, space: SPACE, actor: "cli", scope: ["spawn", "admin"], view: "admin", lifecycleUid: rowB.lifecycleUid });
    const vB = await validateUserToken(bearerB, { key: issuer.localKeySet(), issuer: "https://views.test", audience: SPACE });
    let okB = true;
    try { await authorize(vB); } catch { okB = false; }
    check("incarnation B's own admin-view bearer connects (the gate denies STALENESS, not views)", okB);

    // Revocation of the actor record denies subsequent connect authorization at the ledger:
    const { revokeActor } = await import("../src/ledger.js");
    revokeActor(dir, OWNER, "cli");
    await rejects(
      "ledger connect authorization after revoke is refused",
      () => authorize(vB),
      'no longer) granted',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\nviews smoke: ${passed()} passed, ${failed()} failed`);
finish();
if (failed()) process.exit(1);
