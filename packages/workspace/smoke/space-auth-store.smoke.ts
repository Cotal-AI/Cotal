/**
 * SpaceAuth-through-the-seam gate (W3 increment 4). The space trust bundle — the SIGNING AUTHORITY,
 * whoever holds it mints any cred in the account — moves behind the SecretStore seam. This proves,
 * with `.cotal/auth/auth.json` NEVER on disk and the bundle only in an INJECTED (in-memory) store:
 *
 *   1. put/get roundtrip; `sys.signingSeed` STRIPPED at rest (put), never returned; the data-account
 *      signingSeed IS persisted (minting needs it). Local FS composition stays byte-for-byte.
 *   2. THE MANAGER'S SIGNER SOURCE: getSpaceAuth(store, space) yields a bundle that mints the exact
 *      creds manager.start() mints (supervisor + provisioner + agent) — while loadSpaceAuth(authDir)
 *      on the FS is undefined, i.e. the signer is NOT sourced from disk. (manager.ts calling that FS
 *      reader is the manager:479 trap the grep gate + this composition proof close.)
 *   3. THE RENEWAL SPLIT-AUTHORITY FIX (renewal:69): remintDaemonCreds(root, space, injectedStore) re-signs
 *      the daemon cred INTO the same store (identity preserved), with auth.json still absent — and
 *      with NO store passed and an empty disk it is `no-auth`, proving the disk is genuinely empty so
 *      only the injected store made the re-sign possible. Before the fix the signer came from FS and
 *      this remint would fail (or, worse, split authority against a stale disk bundle).
 *   4. NON-MATERIAL ERRORS: an expected-space mismatch and a corrupt/malformed store value fail loud
 *      without echoing seeds, JWTs, or the stored bytes.
 *
 * Pure in-memory + FS-absence; no broker. Complements smoke:lifecycle-e2e (the live manager mint on
 * the FS-default composition) and the manager.ts/renewal.ts grep gate (zero loadSpaceAuth in either).
 *
 * Run: pnpm smoke:space-auth-store
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSpaceAuth, identityFromCreds, mintCreds, mintLifecycleUid, newIdentity, stripSpaceAuth, type SecretStore, type SpaceAuth } from "@cotal-ai/core";
import { authDir, BROKER_AUTH_KEY, brokerAuthPath, deleteSpaceAuth, getSpaceAuth, loadSpaceAuth, putSpaceAuth, saveSpaceAuth, SPACE_AUTH_KEY, spaceAccountKey, spaceAccountPath } from "../src/auth-paths.js";
import { workspaceSecretStore } from "../src/secret-store-fs.js";
import { remintDaemonCreds } from "../src/renewal.js";
import { DELIVERY_CREDS_KIND, segmentedKey } from "../src/space-segmentation.js";
import { createSuite } from "@cotal-ai/smoke-kit";

// P7: the cred is per-space, so the STORE is addressed by the segmented key while a RESULT still
// reports the bare KIND (`RemintResult.file`). The two are deliberately different strings here — a
// suite that used one for both would pass against a renewal owner that read and wrote the same
// wrong one.
const DELIVERY_KEY = segmentedKey(DELIVERY_CREDS_KIND, "seam-space");

const { check, finish, passed, failed } = createSuite();
const rejects = async (name: string, fn: () => Promise<unknown> | unknown, mustInclude: string, mustNotInclude?: string) => {
  try {
    await fn();
    check(`${name} (did not throw)`, false);
  } catch (e) {
    const msg = (e as Error).message;
    check(name, msg.includes(mustInclude) && (mustNotInclude === undefined || !msg.includes(mustNotInclude)), msg);
  }
};

/** In-memory SecretStore double — the hosted composition's stand-in. Every value lives HERE, never
 *  on the workspace FS, so a disk read of the signer would be provably empty. */
class MemStore implements SecretStore {
  readonly map = new Map<string, string>();
  async get(k: string) { return this.map.get(k); }
  async put(k: string, v: string) { this.map.set(k, v); }
  async create(k: string, v: string) { if (this.map.has(k)) return false; this.map.set(k, v); return true; }
  async delete(k: string) { this.map.delete(k); }
}

const isCreds = (s: string | undefined): boolean => !!s && s.includes("BEGIN NATS USER JWT") && s.includes("BEGIN USER NKEY SEED");

const space = "seam-space";
const auth = await createSpaceAuth(space);
const root = mkdtempSync(join(tmpdir(), "cotal-spaceauth-store-")); // an EMPTY workspace root — no .cotal/auth
const authJson = join(authDir(root), "auth.json");
const signerOnDisk = () => existsSync(authJson) || existsSync(brokerAuthPath(authDir(root))) || existsSync(spaceAccountPath(authDir(root), space));
try {
  const mem = new MemStore();

  // ---- 1. put/get + strip + byte-for-byte local parity ----
  check("nothing on disk to begin with", !signerOnDisk());
  await putSpaceAuth(mem, auth);
  check("the trust records landed in the injected store (not on disk)", mem.map.has(BROKER_AUTH_KEY) && mem.map.has(spaceAccountKey(space)) && !mem.map.has(SPACE_AUTH_KEY) && !signerOnDisk());

  const storedBroker = JSON.parse(mem.map.get(BROKER_AUTH_KEY)!) as SpaceAuth;
  const storedAccount = JSON.parse(mem.map.get(spaceAccountKey(space))!) as SpaceAuth;
  check("createSpaceAuth carries sys.signingSeed in memory (pre-strip)", auth.sys.signingSeed !== undefined);
  check("putSpaceAuth STRIPS sys.signingSeed at rest (broker record)", storedBroker.sys.signingSeed === undefined);
  check("putSpaceAuth PERSISTS the data-account signingSeed (minting needs it)", typeof storedAccount.account.signingSeed === "string" && storedAccount.account.signingSeed.length > 0);

  const got = await getSpaceAuth(mem, space);
  check("getSpaceAuth returns the stored bundle", got?.space === space && got?.account.signingSeed === auth.account.signingSeed);
  check("getSpaceAuth never resurrects sys.signingSeed", got?.sys.signingSeed === undefined);

  // Local FS composition: putSpaceAuth via the workspace store == saveSpaceAuth, byte-for-byte.
  const fsA = mkdtempSync(join(tmpdir(), "cotal-spaceauth-fsA-"));
  const fsB = mkdtempSync(join(tmpdir(), "cotal-spaceauth-fsB-"));
  try {
    await putSpaceAuth(workspaceSecretStore(fsA), auth);
    saveSpaceAuth(authDir(fsB), auth);
    check("FS store keys map to the canonical split records", existsSync(brokerAuthPath(authDir(fsA))) && existsSync(spaceAccountPath(authDir(fsA), space)));
    check("putSpaceAuth (store) == saveSpaceAuth (FS) byte-for-byte (broker record)",
      readFileSync(brokerAuthPath(authDir(fsA)), "utf8") === readFileSync(brokerAuthPath(authDir(fsB)), "utf8"));
    check("putSpaceAuth (store) == saveSpaceAuth (FS) byte-for-byte (account record)",
      readFileSync(spaceAccountPath(authDir(fsA), space), "utf8") === readFileSync(spaceAccountPath(authDir(fsB), space), "utf8"));
  } finally {
    rmSync(fsA, { recursive: true, force: true });
    rmSync(fsB, { recursive: true, force: true });
  }

  // ---- 2. the manager's signer source: mint from the injected store, NOT the disk ----
  check("the disk signer is genuinely absent (loadSpaceAuth undefined)", loadSpaceAuth(authDir(root), space) === undefined);
  const signer = (await getSpaceAuth(mem, space))!;
  const supervisor = await mintCreds(signer, newIdentity(), "supervisor");
  const provisioner = await mintCreds(signer, newIdentity(), "provisioner");
  const agent = await mintCreds(signer, newIdentity(), "agent", { lifecycleUid: mintLifecycleUid() });
  check("manager mints its SUPERVISOR cred from the injected-store signer", isCreds(supervisor));
  check("manager mints a PROVISIONER cred from the injected-store signer", isCreds(provisioner));
  check("manager mints a per-agent cred from the injected-store signer", isCreds(agent));
  check("still no signer on disk after minting", !signerOnDisk());

  // ---- 2b. the STRIPPED signer projection (mint --signer / container form) is ACCEPTED ----
  // stripSpaceAuth keeps only space + account.pub + account.signingSeed (blank operator/account JWTs);
  // `cotal mint --signer` writes exactly that and the documented container mounts it at
  // /workspace/.cotal/auth/auth.json for `supervise`. Full-chain validation would REJECT it — getSpaceAuth
  // must accept it structurally and let the manager mint from it, or the container manager cannot boot.
  const stripMem = new MemStore();
  await stripMem.put(SPACE_AUTH_KEY, JSON.stringify(stripSpaceAuth(auth))); // exactly the mounted signer.json
  const strippedSigner = await getSpaceAuth(stripMem, space);
  check("the stripped container signer is ACCEPTED by getSpaceAuth", strippedSigner?.space === space);
  check("the manager mints a supervisor cred from the stripped signer", isCreds(await mintCreds(strippedSigner!, newIdentity(), "supervisor")));
  check("the manager mints a per-agent cred from the stripped signer", isCreds(await mintCreds(strippedSigner!, newIdentity(), "agent", { lifecycleUid: mintLifecycleUid() })));
  await rejects("a stripped signer whose label mismatches the caller's space is refused", () => getSpaceAuth(stripMem, "other-space"), "failed trust-chain validation");

  // ---- 3. renewal split-authority fix: re-sign INTO the injected store, disk stays empty ----
  const deliveryId = newIdentity();
  const initialDelivery = await mintCreds(auth, deliveryId, "delivery");
  await mem.put(DELIVERY_KEY, initialDelivery);
  const results = await remintDaemonCreds(root, space, mem, { recordUnread: true }); // root's disk is empty; the signer MUST come from `mem`
  const delivery = results.find((r) => r.file === DELIVERY_CREDS_KIND);
  check("remintDaemonCreds re-signed the delivery cred from the injected-store signer", delivery?.ok === true, delivery);
  const resigned = mem.map.get(DELIVERY_KEY)!;
  check("the re-signed cred was written back INTO the injected store", isCreds(resigned));
  check("the daemon identity is preserved across the re-sign", identityFromCreds(resigned).id === deliveryId.id);
  check("renewal NEVER wrote the signer to disk (still absent)", !signerOnDisk());

  // HIGH-2 regression: a store whose signer is for a DIFFERENT space must NOT re-sign — that would
  // overwrite the last-good daemon cred with one this space's broker rejects (looking freshly
  // renewed). remintDaemonCreds with the WRONG expected space fails every file and leaves the cred
  // byte-for-byte intact.
  const beforeWrong = mem.map.get(DELIVERY_KEY)!;
  const wrongSpace = await remintDaemonCreds(root, "not-this-space", mem, { recordUnread: true });
  check("cross-space signer is REFUSED (every file ok:false, none re-signed)", wrongSpace.every((r) => r.ok === false));
  check("the last-good delivery cred is NOT overwritten by a wrong-space signer", mem.map.get(DELIVERY_KEY) === beforeWrong);
  // ---- FINDING-6/6b/doctor regression: NEVER overwrite the last-good with an UNPROVEN cred ----
  // Proof = a broker PREFLIGHT (manager) OR AUTHORITY CONTINUITY (same account signer as the last-good).
  // A same-label ALTERNATE account (full OR stripped) is neither ⇒ refused — this is the availability
  // clobber the panel found (a re-minted, mis-mounted, or forged same-label chain B). A CONTINUOUS
  // signer re-signs WITHOUT a preflight (the offline local repair `doctor auth --fix` + the local FS path).
  const lastGoodA = await mintCreds(auth, newIdentity(), "delivery"); // chain A's broker-accepted last-good
  const authB = await createSpaceAuth(space); // same label, DIFFERENT account/operator than chain A
  const seed6 = async (signer: SpaceAuth) => {
    const st = new MemStore();
    await st.put(SPACE_AUTH_KEY, JSON.stringify(signer));
    await st.put(DELIVERY_KEY, lastGoodA);
    return st;
  };
  const deliveryOf = (r: Awaited<ReturnType<typeof remintDaemonCreds>>) => r.find((x) => x.file === DELIVERY_CREDS_KIND);

  // (1) CONTINUOUS signer (same account A), NO preflight → re-signs (offline authority continuity)
  for (const [label, signer] of [["full", auth], ["stripped", stripSpaceAuth(auth)]] as const) {
    const st = await seed6(signer);
    check(`a CONTINUOUS ${label} signer re-signs WITHOUT a preflight (offline authority continuity)`, deliveryOf(await remintDaemonCreds(root, space, st, { recordUnread: true }))?.ok === true);
  }
  // (2) same-label ALTERNATE account (chain B), NO preflight → REFUSED, last-good preserved (the clobber)
  for (const [label, signer] of [["full", authB], ["stripped", stripSpaceAuth(authB)]] as const) {
    const st = await seed6(signer);
    const r = await remintDaemonCreds(root, space, st, { recordUnread: true });
    check(`a same-label ALTERNATE-account ${label} signer WITHOUT a preflight is REFUSED`, deliveryOf(r)?.ok === false);
    check(`...and does NOT overwrite the last-good (${label})`, st.map.get(DELIVERY_KEY) === lastGoodA);
  }
  // (3) with a preflight, the BROKER proof is authoritative for every candidate (manager-hosted path)
  const stripB = await seed6(stripSpaceAuth(authB));
  const rej = await remintDaemonCreds(root, space, stripB, { recordUnread: true }, { preflight: async () => false });
  check("a preflight REFUSAL preserves the last-good", deliveryOf(rej)?.ok === false && stripB.map.get(DELIVERY_KEY) === lastGoodA);
  check("a preflight ACCEPT re-signs (broker-proven renewal)", deliveryOf(await remintDaemonCreds(root, space, stripB, { recordUnread: true }, { preflight: async () => true }))?.ok === true);

  // The negative: with NO store and an empty disk, the signer is genuinely unreachable → no-auth.
  const emptyRoot = mkdtempSync(join(tmpdir(), "cotal-spaceauth-empty-"));
  try {
    const noAuth = await remintDaemonCreds(emptyRoot, "any-space", undefined, { recordUnread: true }); // FS default over an empty root (no signer → no-auth before validation)
    check("no store + empty disk ⇒ no-auth (proves the disk path was truly empty)",
      noAuth.every((r) => r.skipped === "no-auth"), noAuth);
  } finally {
    rmSync(emptyRoot, { recursive: true, force: true });
  }

  // ---- 4. full trust-chain validation + non-material errors ----
  const seed = auth.account.signingSeed; // a real seed we must never see leak into an error string
  check("a space with no account record on a live broker reads as ABSENT (split store)",
    (await getSpaceAuth(mem, "some-other-space")) === undefined);
  const corrupt = new MemStore();
  await corrupt.put(SPACE_AUTH_KEY, "{ not json — SEED_LEAK_CANARY");
  await rejects("corrupt store value fails loud without echoing the bytes",
    () => getSpaceAuth(corrupt, space), "not valid JSON", "SEED_LEAK_CANARY");
  // HIGH-1 A: a bare `{space:"x"}` is NOT a valid bundle — the whole trust chain is validated.
  const shapeless = new MemStore();
  await shapeless.put(SPACE_AUTH_KEY, JSON.stringify({ space: "seam-space" }));
  await rejects("a bare {space} object fails trust-chain validation, is NOT returned as a signer",
    () => getSpaceAuth(shapeless, "seam-space"), "failed trust-chain validation");
  // HIGH-1 B: a REAL bundle for "seam-space", relabeled `space:"decoy-space"`, must be REJECTED — the
  // label check alone is forgeable; validateSpaceAuth catches it on the operator JWT name binding.
  // The error must also not echo any stored seed.
  const forged = new MemStore();
  const relabeled = JSON.parse(JSON.stringify(auth)) as SpaceAuth;
  relabeled.space = "decoy-space";
  await forged.put(SPACE_AUTH_KEY, JSON.stringify(relabeled));
  await rejects("a relabeled real bundle is rejected by trust-chain validation (label alone is forgeable)",
    () => getSpaceAuth(forged, "decoy-space"), "failed trust-chain validation", seed);

  const malformedSplit = new MemStore();
  await putSpaceAuth(malformedSplit, auth);
  const malformedKey = spaceAccountKey(space);
  const malformedAccount = JSON.parse(malformedSplit.map.get(malformedKey)!) as SpaceAuth;
  malformedAccount.account.jwt = "MALFORMED_JWT_LEAK_CANARY";
  await malformedSplit.put(malformedKey, JSON.stringify(malformedAccount));
  await rejects(
    "a malformed split account JWT reports an accurate generic trust failure without echoing stored bytes",
    () => getSpaceAuth(malformedSplit, space),
    "store values are corrupt, mismatched, or outside one broker/account trust chain",
    "MALFORMED_JWT_LEAK_CANARY",
  );
  // HIGH-1 C: the mismatch error echoes ONLY the caller's expected space, NEVER the attacker-controlled
  // STORED space. Store a canary stored-space; ask for a different expected space.
  const canary = new MemStore();
  const canaryBytes = JSON.parse(JSON.stringify(auth)) as SpaceAuth;
  canaryBytes.space = "STORED_SPACE_LEAK_CANARY";
  await canary.put(SPACE_AUTH_KEY, JSON.stringify(canaryBytes));
  await rejects("the error names the caller's expected space, NOT the stored one",
    () => getSpaceAuth(canary, "the-expected-space"), "the-expected-space", "STORED_SPACE_LEAK_CANARY");

  // ---- delete ----
  await deleteSpaceAuth(mem, space);
  check("deleteSpaceAuth removes the trust records from the store", (await getSpaceAuth(mem, space)) === undefined);
  await deleteSpaceAuth(mem, space); // idempotent
  check("deleteSpaceAuth is idempotent", true);

  // ---- grep gate (EXECUTABLE): the two hosted-reachable signer owners must read the signer only
  // through the store seam, never the sync FS `loadSpaceAuth`. A regression that reintroduces a
  // `loadSpaceAuth` in either would split authority on a hosted store (signer<-disk, cred<-store). ----
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  for (const rel of ["implementations/manager/src/manager.ts", "packages/workspace/src/renewal.ts"]) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    check(`${rel} reads the signer only through the store (no loadSpaceAuth)`, !src.includes("loadSpaceAuth"));
  }

  console.log(`\nSPACE-AUTH-STORE SMOKE ${failed() === 0 ? "OK ✅" : "FAILED ❌"}  (${passed()} passed, ${failed()} failed)`);
  finish();
} catch (e) {
  console.error("  ✗ scenario threw:", e);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
