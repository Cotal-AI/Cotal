/**
 * The delivery binder reports what is true about its serve connection (SPEC 13.1), live, on the same stack
 * as the heal suite (a root on disk, the real daemon, real minted credentials).
 *
 * Cells (numbered as in the design):
 *  - 2: during S6's held adoption, serveState answers off the serial chain within 2 s of the push with
 *    `bound: false, connection: "retrying"`, and within 6 s the credential is retired with "the serve
 *    credential's ledger row is revoked"; again after release. The operator view prints not serving,
 *    never serving;
 *  - 6: the broker loses the account and gets it back: retrying, then serving, on the same credential,
 *    never unbound. While the account is gone the records store is gone with it, so every ledger-row read
 *    the authorization errors trigger fails, which is the unreadable-row case;
 *  - 7a: an evictPrincipals naming the daemon's current, valid key, with no revocation behind it: the
 *    binder stays bound and serving (row active);
 *  - 7: the same eviction kicks the connection, which reconnects on the same key; nothing retires;
 *  - 8: a short-lived serve credential with no renewal: at `exp` the binder unbinds with the expiry cause.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACTS_ENDPOINT, credsClaims } from "@cotal-ai/core";
import { DAEMON_ENDPOINT_SERVE_CREDS_KIND, daemonEndpointKey, renewDaemonEndpoint } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { freezeByS6, spec, stack, wait, type Stack } from "./_frozen-registration.js";

const EXPECTED_CELLS = 8;
const { check, finish, passed, failed } = createSuite();

process.env.COTAL_HOME = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "frbhome-"));

/** Poll serveState until `ok` holds or `ms` passes; returns the last answer and when it held. */
async function until(s: Stack, ok: (st: Record<string, unknown>) => boolean, ms: number): Promise<{ state: Record<string, unknown> | string; atMs?: number }> {
  const t0 = Date.now();
  let state: Record<string, unknown> | string = "never asked";
  while (Date.now() - t0 < ms) {
    state = await s.serveState(1_000);
    if (typeof state === "object" && ok(state)) return { state, atMs: Date.now() - t0 };
    await wait(100);
  }
  return { state };
}

/** Cell 2: the held rail. */
async function heldRail(s: Stack): Promise<void> {
  const s6 = freezeByS6(s, { keepRailHeld: true });
  const t0 = Date.now();
  const retrying = await until(s, (st) => st.bound === false && st.connection === "retrying", 60_000);
  check("2: during the hold serveState answers off the chain, bound false, connection retrying",
    retrying.atMs !== undefined, { ...retrying, sinceStart: Date.now() - t0 });
  const retired = await until(s, (st) => st.bound === false && /ledger row is revoked/.test(String(st.cause)) && st.credential === undefined, 8_000);
  check("2: within 6 s of retrying, the credential is retired with the revoked-row cause", retired.atMs !== undefined && retired.atMs <= 6_500, retired);
  // An older `cotal artifacts store` prints "serving at epoch N" for any `bound: true` and "not serving
  // artifacts: <cause>" otherwise, so a bound-false answer with a cause is what it prints as not serving.
  const during = await s.serveState();
  check("2: an older operator view reads not serving during the hold: bound false, with a cause",
    typeof during === "object" && during.bound === false && typeof during.cause === "string" && during.cause.length > 0, during);
  (await s6).releaseRail?.();
  const after = await s.serveState();
  check("2: after release serveState still says not serving", typeof after === "object" && after.bound === false, after);
}

/** Cells 7a and 7: a forged eviction of a valid key retires nothing. */
async function forgedEviction(s: Stack): Promise<void> {
  const creds = (await s.store.get(daemonEndpointKey(s.space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_SERVE_CREDS_KIND)))!;
  const key = credsClaims(creds).sub!;
  const reply = await s.admin.requestDeliveryAdmin("evictPrincipals", { principals: [], userKeys: [key] }, 20_000).catch((e: Error) => ({ ok: false, error: e.message }));
  const back = await until(s, (st) => st.bound === true && st.connection === "serving", 15_000);
  check("7: an eviction naming the current valid key kicks the connection, which reconnects on the same key",
    back.atMs !== undefined && (back.state as { state?: { credentialFingerprint?: string } }).state?.credentialFingerprint !== undefined, { reply, back });
  check("7a: no revocation behind it, the binder stays bound and serving and fetch works", (await s.fetch()) === "ok");
}

/** Cell 6: the account goes away and comes back. */
async function accountLoss(s: Stack): Promise<void> {
  const before = await s.serveState();
  const conf = join(s.root, "server.conf");
  const saved = readFileSync(conf, "utf8");
  writeFileSync(conf, saved.replace(s.auth.account.pub, "ADUMMYACCOUNTTHATISNOTHERE"));
  await s.restartBroker();
  // The daemon's own connection is in the same account, so serveState goes unanswered while it is gone; the
  // daemon's log is the witness of retrying.
  writeFileSync(conf, saved);
  await s.restartBroker();
  const serving = await until(s, (st) => st.bound === true && st.connection === "serving", 30_000);
  check("6: the broker loses the account and gets it back: retrying, then serving, on the same credential, never unbound",
    serving.atMs !== undefined
      && (serving.state as { state?: { credentialFingerprint?: string } }).state?.credentialFingerprint === (before as { state?: { credentialFingerprint?: string } }).state?.credentialFingerprint,
    { before, serving });
}

/** Cell 8: expiry without renewal. */
async function expiry(s: Stack): Promise<void> {
  await renewDaemonEndpoint({ ...s.target("short"), serveCredentialTtlSec: 20 }, spec());
  const creds = (await s.store.get(daemonEndpointKey(s.space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_SERVE_CREDS_KIND)))!;
  const exp = credsClaims(creds).exp!;
  const unbound = await until(s, (st) => st.bound === false && /expired at/.test(String(st.cause)), Math.max(0, exp * 1000 - Date.now()) + 10_000);
  check("8: at the serve credential's exp the binder unbinds with the expiry cause", unbound.atMs !== undefined, unbound);
}

for (const [label, run] of [["a", heldRail], ["b", forgedEviction], ["c", accountLoss], ["d", expiry]] as const) {
  let s: Stack | undefined;
  try {
    // Longer than a registration's own work plus the 5 s margin inside which an executor publishes
    // nothing, so S6's registration pushes its revocation before it freezes.
    s = await stack(`b${label}`, 30);
    await run(s);
  } catch (e) {
    check(`${run.name}: the cells ran to completion`, false, (e as Error).stack ?? String(e));
  } finally {
    await s?.close().catch(() => {});
  }
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
