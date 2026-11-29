/** Issue #11269 on the daemon side: the account reconciler, the repair door's custody scope and
 *  account-spaces.json agree that one person through two Cotal Cloud addresses is one owner.
 *  Drives the real createAccountReconciler with stub services and Managers, so nothing is hosted:
 *  only the owner decisions made before any hosting step are asserted. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(realpathSync(tmpdir()), "cotal-one-owner-daemon-"));
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;
mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });

const issuer = "https://cloud.cotal.ai", sub = "person-1";
const OLD = "https://cloud.cotal.ai/api/auth", CURRENT = "https://cotal.cloud/api/auth";
const keyOf = (idpUrl: string, who = sub) => createHash("sha256").update(`${new URL(idpUrl).origin}\0${who}`).digest("hex");
const account = (idpUrl: string, who = sub) => ({ idpUrl, issuer, sub: who, ownerKey: keyOf(idpUrl, who), catalogUrl: `${new URL(idpUrl).origin}/api/spaces` });
const row = (idpUrl: string, slug: string, id = `stable-${slug}`) => ({
  id, slug, name: slug, kind: "team", role: "member",
  registration: {
    space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "cotal-cli" }, endpoints: { url: `${new URL(idpUrl).origin}/exchange` } },
  },
});

let checks = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks++;
  if (!ok) { console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail)); process.exitCode = 1; }
  else console.log(`ok   ${name}`);
};

// Nothing is ever hosted: every service and Manager answer is "not here", so apply stops after its
// owner decisions with a recorded refusal. That is what this cell needs, and nothing reaches a network.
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
  const { readMesh } = await import("@cotal-ai/workspace");
  const { createAccountReconciler } = await import("../daemon/account-reconcile.js");

  // The owner's state: two spaces saved and registered under the OLD Cloud address's owner key.
  const SPACES = ["alpha", "beta"];
  for (const slug of SPACES) importAccountComputerSpace(account(OLD), row(OLD, slug));
  writeFileSync(join(home, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: Object.fromEntries(SPACES.map(slug => [slug, { owner: keyOf(OLD), id: `stable-${slug}`, revision: 1 }])) }));
  // A space saved under the same subject on a NON-Cloud provider. The current Cloud account asserts
  // the same issuer and sub, but that provider is not a Cloud alias, so it must never be taken.
  const FOREIGN = "https://evil.example/api/auth";
  importAccountComputerSpace(account(FOREIGN), row(FOREIGN, "gamma"));
  const saved = JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8"));
  saved.spaces.gamma = { owner: keyOf(FOREIGN), id: "stable-gamma", revision: 1 };
  writeFileSync(join(home, "daemon", "account-spaces.json"), JSON.stringify(saved));

  const reconciler = createAccountReconciler(home, services as never, managers as never);
  const owners = () => JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8")).spaces as Record<string, { owner: string }>;

  check("before: the current owner holds none of the person's spaces", reconciler.custody(keyOf(CURRENT)).size === 0, [...reconciler.custody(keyOf(CURRENT))]);

  // The same person's snapshot, through the CURRENT address. A failure after the owner decision
  // (nothing is hosted here) is expected and not what this cell asserts.
  const snapshot = { v: 1, account: account(CURRENT), spaces: [...SPACES, "gamma"].map(slug => row(CURRENT, slug)) };
  const revisions = { "stable-alpha": 1, "stable-beta": 1, "stable-gamma": 1 };
  await reconciler.apply(account(CURRENT) as never, snapshot as never, 1, revisions).catch(() => undefined);

  const after = owners();
  check("account-spaces.json re-keys the same person's spaces to the current owner", SPACES.every(slug => after[slug]?.owner === keyOf(CURRENT)), after);
  check("their catalog registrations are re-keyed with them", SPACES.every(slug => readMesh(slug)?.catalogOwner === keyOf(CURRENT)), SPACES.map(slug => readMesh(slug)?.catalogOwner));
  check("each space is still recorded once, with nothing disconnected", SPACES.every(slug => readMesh(slug) !== undefined && after[slug] !== undefined), Object.keys(after));
  const scope = reconciler.custody(keyOf(CURRENT));
  check("the repair door's custody scope for the account names its spaces", SPACES.every(slug => scope.has(slug)), [...scope]);
  check("a space saved under the same subject on a non-Cloud provider is never taken", after.gamma?.owner === keyOf(FOREIGN) && readMesh("gamma")?.catalogOwner === keyOf(FOREIGN), { saved: after.gamma, reg: readMesh("gamma")?.catalogOwner });
  check("that space is not in this account's scope", !scope.has("gamma"), [...scope]);

  // Both sessions stay in space-catalogs.json, so the OLD address's snapshot is applied too. The
  // spaces already moved to the current address: they are left alone, never held against the person.
  const oldSnapshot = { v: 1, account: account(OLD), spaces: SPACES.map(slug => row(OLD, slug)) };
  await reconciler.apply(account(OLD) as never, oldSnapshot as never, 1, { "stable-alpha": 1, "stable-beta": 1 }).catch(() => undefined);
  const again = owners(), view = reconciler.view();
  check("the old address's apply never moves the spaces back", SPACES.every(slug => again[slug]?.owner === keyOf(CURRENT) && readMesh(slug)?.catalogOwner === keyOf(CURRENT)), again);
  check("the old address's apply never says another account holds them, and offers no custody move", SPACES.every(slug => { const item = view.find(entry => entry.space === slug); return item && !/is held by/.test(item.lastRefusal ?? "") && !item.custodyRecovery; }), view);
  const oldFailures = reconciler.managerStartFailures(account(OLD) as never, oldSnapshot.spaces);
  check("the old address reports no start failure for a space served under the current one", oldFailures.length === 0, oldFailures);
  const foreignFailures = reconciler.managerStartFailures(account(FOREIGN) as never, [row(FOREIGN, "alpha")]);
  check("any other account still sees that space as held elsewhere", foreignFailures.length === 1, foreignFailures);
} finally {
  if (previousHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previousHome;
}
console.log(`${checks} checks, ${process.exitCode ? "FAILED" : "passed"}`);
