/**
 * An application that cannot start says why in the Manager's `models` reply (revision 66). A
 * connector whose `launchUnavailable` names a reason has every spawn refused before launch. Its
 * catalog row carries the same reason as `launchUnavailable` and still lists its models, so a
 * reader can show the application, say why it cannot start, and tell the person what to do. A
 * connector without a catalog reports its reason too, and one that would launch carries none.
 * Offline: a Manager that is never started; no broker or harness runs.
 *
 * Run: pnpm smoke:manager-models-launch-unavailable
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { registry, type ConnectorModelCatalog, type LaunchOpts } from "@cotal-ai/core";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS, managerShippedSurface } from "../src/manager-service-contract.js";

let passed = 0;
let failed = 0;
function check(name: string, condition: unknown, detail?: unknown): void {
  if (condition) { passed++; console.log(`PASS ${name}`); return; }
  failed++;
  console.log(`FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-models-launch-")));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
process.env.XDG_CONFIG_HOME = join(root, "xdg");
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\nrole: worker\n---\nYou work.\n");

const REASON = "You are signed out of the fixture app. Run `fixture login`, then launch again.";
const asked: (Pick<LaunchOpts, "cwd" | "resume"> | undefined)[] = [];
let launched = 0;
/** A connector whose launch preflight answers `refusal`, with a one-model catalog when `catalog`. */
function fixture(name: string, refusal: string | undefined, catalog: boolean): void {
  registry.register({
    kind: "connector", name,
    ...(catalog ? { listModels: async () => ({ models: [{ id: "fixture-model" }] }) } : {}),
    launchUnavailable: (opts) => { asked.push(opts); return refusal; },
    buildLaunch: () => { launched++; return { command: "true", args: [], env: {} }; },
  });
}
fixture("signed-out", REASON, true);
fixture("signed-out-blind", REASON, false);
fixture("signed-in", undefined, true);

const manager = new Manager({ space: "models-launch-smoke", runtime: "pty", workspaceRoot: root });
type Reply = { ok: boolean; error?: string; data?: unknown };
const readModels = (args: Record<string, unknown>) => (manager as unknown as { opModels(a: Record<string, unknown>): Promise<Reply> }).opModels(args);
const rowOf = (reply: Reply, agent: string) => (reply.data as ConnectorModelCatalog[]).find((row) => row.agent === agent);

try {
  check("the Manager cluster is at revision 66", managerShippedSurface().revision === 66, managerShippedSurface().revision);

  const spawn = await manager.startAgent({ name: "worker", agent: "signed-out", events: false }) as Reply;
  check("a spawn on the signed-out connector is refused with its reason before launch", !spawn.ok && spawn.error === REASON && launched === 0, { spawn, launched });

  asked.length = 0;
  const all = await readModels({});
  const out = rowOf(all, "signed-out");
  const blind = rowOf(all, "signed-out-blind");
  const ready = rowOf(all, "signed-in");
  check("the all-catalog read answers", all.ok && Array.isArray(all.data), all);
  check("the signed-out row carries the reason a spawn is refused with", out?.launchUnavailable === REASON, out);
  check("the signed-out row still lists its models", out?.supported === true && out.models.some((m) => m.id === "fixture-model") && out.error === undefined, out);
  check("a connector without a catalog reports its reason beside supported: false", blind?.supported === false && blind.launchUnavailable === REASON, blind);
  check("a connector that would launch carries no launch refusal", ready !== undefined && !("launchUnavailable" in ready) && ready.models.length === 1, ready);
  check("the read asks each connector as a supervised launch in this workspace, as a spawn does",
    asked.length === 3 && asked.every((opts) => opts?.cwd === root && opts.resume === undefined), asked);

  const one = await readModels({ agent: "signed-out" });
  check("a one-application read carries the reason with the models", one.ok && (one.data as ConnectorModelCatalog).launchUnavailable === REASON && (one.data as ConnectorModelCatalog).models.length === 1, one);
  const oneBlind = await readModels({ agent: "signed-out-blind" });
  check("a one-application read of a connector without a catalog carries the reason", oneBlind.ok && (oneBlind.data as ConnectorModelCatalog).launchUnavailable === REASON, oneBlind);

  const output = MANAGER_CONTRACTS.models!.output;
  check("the served models output takes the reasoned rows", output.validate({ catalogs: all.data }) === true);
  check("the served models output refuses an empty reason",
    output.validate({ catalogs: [{ agent: "a", supported: true, models: [], launchUnavailable: "" }] }) === false);
  check("the served models output refuses a reason that is not a string",
    output.validate({ catalogs: [{ agent: "a", supported: true, models: [], launchUnavailable: true }] }) === false);
} finally {
  rmSync(root, { recursive: true, force: true });
}

emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
