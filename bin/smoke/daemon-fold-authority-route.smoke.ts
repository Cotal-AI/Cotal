/** Issue #11473: after the Cotal Cloud address fold (#11291) moves a space's registration from
 *  cloud.cotal.ai to cotal.cloud, the space's retained Manager authority route must move with it, or
 *  every Manager renewal refuses "changed remote manager-authority route". Drives the real account
 *  reconciler and the real retained route pin, with stub services and Managers so nothing is hosted.
 *  Each cell then asks the same retain step the daemon runs before it starts a Manager
 *  (`retainManagerAuthorityRoute`), which reads the retained route against the registration exactly
 *  as every renewal does. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(realpathSync(tmpdir()), "cotal-fold-route-"));
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });

const issuer = "https://cloud.cotal.ai", sub = "person-1";
const OLD = "https://cloud.cotal.ai/api/auth", CURRENT = "https://cotal.cloud/api/auth";
const keyOf = (idpUrl: string, who = sub) => createHash("sha256").update(`${new URL(idpUrl).origin}\0${who}`).digest("hex");
const account = (idpUrl: string, who = sub) => ({ idpUrl, issuer, sub: who, ownerKey: keyOf(idpUrl, who), catalogUrl: `${new URL(idpUrl).origin}/api/spaces` });
// The registration's endpoints base is the auth base `<origin>/api/auth`; the provider appends
// `/exchange` and derives `<base>/manager-service-authority` from it.
const row = (idpUrl: string, slug: string, opts: { exchange?: string; issuer?: string } = {}) => ({
  id: `stable-${slug}`, slug, name: slug, kind: "team", role: "member",
  registration: {
    space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: opts.issuer ?? issuer, audience: "cotal-cli" }, endpoints: { url: opts.exchange ?? `${new URL(idpUrl).origin}/api/auth` } },
  },
});
const authority = (origin: string) => ({ endpoint: `${origin}/api/auth/manager-service-authority`, idpUrl: `${origin}/api/auth` });

let checks = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks++;
  if (!ok) { console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail)); process.exitCode = 1; }
  else console.log(`ok   ${name}`);
};

const services = {
  register: async () => ({ outcome: "refused" }), connect: async () => ({ state: "not-requested" }),
  disconnect: async () => ({ state: "not-requested" }), status: () => ({ state: "not-requested" }),
  resume: async () => [], close: async () => {},
};
const managers = {
  status: () => ({ space: "", state: "stopped" }), startupFailure: () => undefined, hasLiveChild: () => false,
  refresh: async () => ({ space: "", state: "stopped" }), start: async () => ({ space: "", state: "stopped" }),
  disconnect: async () => ({}),
};

try {
  const { importAccountComputerSpace } = await import("@cotal-ai/cli");
  const { readMesh, recordMesh, userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
  const { retainManagerAuthorityRoute } = await import("@cotal-ai/auth");
  const { pinManagerAuthorityRoute, loadManagerAuthorityRoute } = await import("../../implementations/auth/src/manager-authority-route.js");
  const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
  const { daemonManagerRoot } = await import("../daemon/manager.js");

  const where = (slug: string) => { const entry = readMesh(slug)!; return { store: workspaceSecretStore(entry.root), dir: userAuthStateDir(entry.root, slug) }; };
  const pinned = (slug: string) => { const { store, dir } = where(slug); return loadManagerAuthorityRoute(store, dir, slug); };
  const pin = (slug: string, route: { endpoint: string; idpUrl: string }) => { const { store, dir } = where(slug); mkdirSync(dir, { recursive: true, mode: 0o700 }); pinManagerAuthorityRoute(store, dir, slug, route); };
  const renews = async (slug: string) => { const { store, dir } = where(slug); try { await retainManagerAuthorityRoute(store, dir, slug); return "ok"; } catch (error) { return error instanceof Error ? error.message : String(error); } };
  const saveCustody = (entries: Record<string, string>) => {
    const file = join(home, "daemon", "account-spaces.json");
    const saved = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return { v: 1, spaces: {} }; } })();
    for (const [slug, owner] of Object.entries(entries)) saved.spaces[slug] = { owner, id: `stable-${slug}`, revision: 1 };
    writeFileSync(file, JSON.stringify(saved));
  };
  const applyCurrent = async (slugs: string[], rows = slugs.map(slug => row(CURRENT, slug)), revision = 1) => {
    const reconciler = createAccountReconciler(home, services as never, managers as never);
    await reconciler.apply(account(CURRENT) as never, { v: 1, account: account(CURRENT), spaces: rows } as never, revision, Object.fromEntries(rows.map(item => [item.id, 1]))).then(() => reconciler.settled()).catch(() => undefined);
    return reconciler;
  };

  // 1. A computer before the fold: the space registered through the OLD address, with the
  //    Manager's route retained on the old address (the daemon retains it before the first start).
  importAccountComputerSpace(account(OLD), row(OLD, "alpha"));
  saveCustody({ alpha: keyOf(OLD) });
  pin("alpha", authority("https://cloud.cotal.ai"));
  check("before the fold the Manager's route renews", await renews("alpha") === "ok", await renews("alpha"));

  // 2. The person signs in through the CURRENT address: the fold moves the registration in this run.
  await applyCurrent(["alpha"]);
  check("the fold moved the registration to the current owner", readMesh("alpha")?.catalogOwner === keyOf(CURRENT) && readMesh("alpha")?.userAuth?.idp.url === CURRENT, readMesh("alpha")?.userAuth);
  check("the retained route moved with it, in the same run", JSON.stringify(pinned("alpha")) === JSON.stringify(authority("https://cotal.cloud")), pinned("alpha"));
  check("the Manager renews against the folded registration", await renews("alpha") === "ok", await renews("alpha"));

  // 3. A computer already folded by 0.186.0 to 0.188.0: registration and custody already on the
  //    current owner, the retained route still on the old address. The next poll recovers it. Two
  //    pins exist on a real computer: the daemon's under the registration root, and the hosted
  //    Manager's own under <home>/daemon/<space>/manager, which every renewal reads.
  importAccountComputerSpace(account(OLD), row(OLD, "stuck"));
  pin("stuck", authority("https://cloud.cotal.ai"));
  const managerRoot = daemonManagerRoot("stuck", home);
  mkdirSync(join(managerRoot, ".cotal"), { recursive: true, mode: 0o700 });
  const managerStore = workspaceSecretStore(managerRoot), managerDir = userAuthStateDir(managerRoot, "stuck");
  mkdirSync(managerDir, { recursive: true, mode: 0o700 });
  pinManagerAuthorityRoute(managerStore, managerDir, "stuck", authority("https://cloud.cotal.ai"));
  const managerRenews = async () => { try { await retainManagerAuthorityRoute(managerStore, managerDir, "stuck"); return "ok"; } catch (error) { return error instanceof Error ? error.message : String(error); } };
  importAccountComputerSpace(account(CURRENT), row(CURRENT, "stuck"));
  saveCustody({ stuck: keyOf(CURRENT) });
  check("the stuck state: folded registration, retained route on the old address", readMesh("stuck")?.catalogOwner === keyOf(CURRENT) && pinned("stuck")?.idpUrl === OLD, { owner: readMesh("stuck")?.catalogOwner, pin: pinned("stuck") });
  check("the stuck state refuses renewal, as a stuck computer does", /changed remote manager-authority route/.test(await renews("stuck")), await renews("stuck"));
  check("the hosted Manager's own renewal refuses too", /changed remote manager-authority route/.test(await managerRenews()), await managerRenews());
  await applyCurrent(["stuck"], undefined, 2);
  check("the next poll moves the retained route by itself", JSON.stringify(pinned("stuck")) === JSON.stringify(authority("https://cotal.cloud")), pinned("stuck"));
  check("and the hosted Manager's own retained route", JSON.stringify(loadManagerAuthorityRoute(managerStore, managerDir, "stuck")) === JSON.stringify(authority("https://cotal.cloud")), loadManagerAuthorityRoute(managerStore, managerDir, "stuck"));
  check("and the Manager renews again, with nobody pressing Remove or Add", await renews("stuck") === "ok" && await managerRenews() === "ok", { daemon: await renews("stuck"), manager: await managerRenews() });

  // 3b. Setup moved the registration's root to a project folder: a kept copy also sits under the
  //     catalog custody root (catalog/<old key>/<space>), as on a real computer. It moves too.
  importAccountComputerSpace(account(OLD), row(OLD, "moved-root"));
  const custodyRoot = readMesh("moved-root")!.catalogRoot!;
  const custodyStore = workspaceSecretStore(custodyRoot), custodyDir = userAuthStateDir(custodyRoot, "moved-root");
  mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
  pinManagerAuthorityRoute(custodyStore, custodyDir, "moved-root", authority("https://cloud.cotal.ai"));
  importAccountComputerSpace(account(CURRENT), row(CURRENT, "moved-root"));
  const project = join(home, "project-moved-root");
  mkdirSync(join(project, ".cotal"), { recursive: true, mode: 0o700 });
  recordMesh({ ...readMesh("moved-root")!, root: project });
  pin("moved-root", authority("https://cloud.cotal.ai"));
  saveCustody({ "moved-root": keyOf(CURRENT) });
  await applyCurrent(["moved-root"], undefined, 4);
  check("a project-folder registration: its own kept route moves", JSON.stringify(pinned("moved-root")) === JSON.stringify(authority("https://cotal.cloud")), pinned("moved-root"));
  check("and the copy under the catalog custody root moves too", JSON.stringify(loadManagerAuthorityRoute(custodyStore, custodyDir, "moved-root")) === JSON.stringify(authority("https://cotal.cloud")), loadManagerAuthorityRoute(custodyStore, custodyDir, "moved-root"));

  // 3c. A kept route file that is absent (moved aside by hand, or never written): nothing to move,
  //     and the next read pins exactly the registration's current route, as a first start does.
  importAccountComputerSpace(account(OLD), row(OLD, "absent"));
  importAccountComputerSpace(account(CURRENT), row(CURRENT, "absent"));
  saveCustody({ absent: keyOf(CURRENT) });
  const absentManagerRoot = daemonManagerRoot("absent", home);
  mkdirSync(join(absentManagerRoot, ".cotal"), { recursive: true, mode: 0o700 });
  const absentStore = workspaceSecretStore(absentManagerRoot), absentDir = userAuthStateDir(absentManagerRoot, "absent");
  mkdirSync(absentDir, { recursive: true, mode: 0o700 });
  await applyCurrent(["absent"], undefined, 5);
  check("an absent kept route is not invented by the fold", pinned("absent") === undefined && loadManagerAuthorityRoute(absentStore, absentDir, "absent") === undefined, { daemon: pinned("absent"), manager: loadManagerAuthorityRoute(absentStore, absentDir, "absent") });
  const absentRenews = async () => { try { await retainManagerAuthorityRoute(absentStore, absentDir, "absent"); return "ok"; } catch (error) { return error instanceof Error ? error.message : String(error); } };
  check("the next read pins the current route and renews", await renews("absent") === "ok" && await absentRenews() === "ok", { daemon: await renews("absent"), manager: await absentRenews() });
  check("both copies now name the current address", JSON.stringify(pinned("absent")) === JSON.stringify(authority("https://cotal.cloud")) && JSON.stringify(loadManagerAuthorityRoute(absentStore, absentDir, "absent")) === JSON.stringify(authority("https://cotal.cloud")), { daemon: pinned("absent"), manager: loadManagerAuthorityRoute(absentStore, absentDir, "absent") });

  // 3d. A damaged kept route file on a folding space: the fold leaves it byte-for-byte, the
  //     registration import and the custody save still happen, and renewal still refuses.
  importAccountComputerSpace(account(OLD), row(OLD, "damaged"));
  saveCustody({ damaged: keyOf(OLD) });
  const damagedFile = join(where("damaged").dir, "manager-authority-route.json");
  mkdirSync(where("damaged").dir, { recursive: true, mode: 0o700 });
  writeFileSync(damagedFile, "{ not json", { mode: 0o600 });
  const damagedRun = await applyCurrent(["damaged"], undefined, 6);
  const damagedRefusal = damagedRun.view().find(item => item.space === "damaged")?.lastRefusal;
  const custodyAfter = JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8")).spaces.damaged;
  check("a damaged kept route: the registration still folds", readMesh("damaged")?.catalogOwner === keyOf(CURRENT) && readMesh("damaged")?.userAuth?.idp.url === CURRENT, readMesh("damaged")?.catalogOwner);
  check("and custody is still saved under the current owner", custodyAfter?.owner === keyOf(CURRENT), custodyAfter);
  // The fixture hosts nothing, so every space here ends on a hosting refusal. A thrown fold would
  // instead end the run at the import with the generic refusal, before custody or hosting.
  check("and the run goes past the import to its hosting steps", damagedRefusal !== "space connection refused; inspect daemon status", damagedRefusal);
  check("and the damaged file is left byte-for-byte", readFileSync(damagedFile, "utf8") === "{ not json", readFileSync(damagedFile, "utf8"));
  check("and renewal still refuses it", (await renews("damaged")) !== "ok", await renews("damaged"));

  // 4. Negative cells. Every one is a folded registration whose retained route differs in a way the
  //    fold does not cover, or a registration that never folded. Each must still refuse.
  const stuckWith = async (slug: string, opts: { pinned: { endpoint: string; idpUrl: string }; reg?: Parameters<typeof row>[2]; regIdp?: string; custodyOwner?: string }) => {
    importAccountComputerSpace(account(OLD), row(OLD, slug));
    pin(slug, opts.pinned);
    importAccountComputerSpace(account(CURRENT), row(opts.regIdp ?? CURRENT, slug, opts.reg));
    saveCustody({ [slug]: opts.custodyOwner ?? keyOf(CURRENT) });
  };
  // A retained route on a host off the Cloud alias list.
  await stuckWith("off-list", { pinned: authority("https://cloud.evil.example") });
  // A retained route already on the current address while the registration names the old one (never runs back).
  importAccountComputerSpace(account(OLD), row(OLD, "reverse"));
  pin("reverse", authority("https://cotal.cloud"));
  saveCustody({ reverse: keyOf(OLD) });
  // A retained route whose path differs, not only its origin.
  await stuckWith("other-path", { pinned: { endpoint: "https://cloud.cotal.ai/v2/manager-service-authority", idpUrl: OLD } });
  // The old registration's issuer is another one: #11291's fold refuses it, so neither the registration
  // nor its retained route moves when the current address's snapshot arrives.
  importAccountComputerSpace(account(OLD), row(OLD, "other-issuer"));
  pin("other-issuer", authority("https://cloud.cotal.ai"));
  recordMesh({ ...readMesh("other-issuer")!, userAuth: { ...readMesh("other-issuer")!.userAuth!, idp: { ...readMesh("other-issuer")!.userAuth!.idp, issuer: "https://issuer.other.example" } } });
  saveCustody({ "other-issuer": keyOf(OLD) });
  // A registration created directly under the current address (custody root not from the old key),
  // with a hand-placed old-address pin: it never folded, so nothing moves.
  importAccountComputerSpace(account(CURRENT), row(CURRENT, "never-folded"));
  pin("never-folded", authority("https://cloud.cotal.ai"));
  saveCustody({ "never-folded": keyOf(CURRENT) });
  const negatives = ["off-list", "other-path", "other-issuer", "never-folded"];
  const before = Object.fromEntries([...negatives, "reverse"].map(slug => [slug, pinned(slug)]));
  await applyCurrent(negatives, undefined, 3);
  const reconciler = createAccountReconciler(home, services as never, managers as never);
  await reconciler.apply(account(OLD) as never, { v: 1, account: account(OLD), spaces: [row(OLD, "reverse")] } as never, 3, { "stable-reverse": 1 }).then(() => reconciler.settled()).catch(() => undefined);
  for (const slug of [...negatives, "reverse"]) {
    check(`${slug}: the retained route is left exactly as it was`, JSON.stringify(pinned(slug)) === JSON.stringify(before[slug]), { before: before[slug], after: pinned(slug) });
    // Where the registration and the retained route differ, renewal still refuses another authority.
    if (slug !== "other-issuer") check(`${slug}: renewal still refuses another authority`, /changed remote manager-authority/.test(await renews(slug)), await renews(slug));
  }
  check("other-issuer: the registration itself never folded", readMesh("other-issuer")?.catalogOwner === keyOf(OLD) && readMesh("other-issuer")?.userAuth?.idp.url === OLD, readMesh("other-issuer")?.catalogOwner);
} finally {
  if (previousHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
}
console.log(`${checks} checks, ${process.exitCode ? "FAILED" : "passed"}`);
