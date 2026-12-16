/**
 * An application that cannot start says why in the Manager's `models` reply (revision 66). A
 * connector whose `launchUnavailable` names a reason has every spawn refused before launch. Its
 * catalog row carries the same reason as `launchUnavailable` and still lists its models, so a
 * reader can show the application, say why it cannot start, and tell the person what to do. A
 * connector without a catalog, or whose catalog cannot be read, reports its reason too, and one that
 * would launch carries none. A preflight that throws fails every spawn before launch, so its row
 * names that failure the same way and keeps its catalog. An application that is not installed and
 * also refused keeps both: the PATH reason in `unavailable` and the refusal a spawn meets first.
 * Offline: a Manager that is never started; no broker or harness runs.
 *
 * Run: pnpm smoke:manager-models-launch-unavailable
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { registry, type Connector, type ConnectorModelCatalog, type LaunchOpts } from "@cotal-ai/core";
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
const THROWN = "fixture preflight could not run";
const ABSENT = "cotal-models-smoke-absent-program";
const asked: (Pick<LaunchOpts, "cwd" | "resume"> | undefined)[] = [];
let launched = 0;
/** A connector whose launch preflight answers `refusal` (or throws it, given an Error), with a one-model
 *  catalog, none, or one whose read fails, needing the programs in `requires`. */
function fixture(name: string, refusal: string | Error | undefined, catalog: "listed" | "none" | "unreadable" | "unreadable.", requires?: string[]): void {
  const connector: Connector = {
    kind: "connector", name, ...(requires ? { requires } : {}),
    ...(catalog === "listed" ? { listModels: async () => ({ models: [{ id: "fixture-model" }] }) } : {}),
    ...(catalog === "unreadable" || catalog === "unreadable." ? { listModels: async () => { throw new Error(`fixture catalog is ${catalog}`); } } : {}),
    launchUnavailable: (opts) => {
      asked.push(opts);
      if (refusal instanceof Error) throw refusal;
      return refusal;
    },
    buildLaunch: () => { launched++; return { command: "true", args: [], env: {} }; },
  };
  registry.register(connector);
}
fixture("signed-out", REASON, "listed");
fixture("signed-out-blind", REASON, "none");
fixture("signed-out-unreadable", REASON, "unreadable");
fixture("signed-out-unreadable-sentence", REASON, "unreadable.");
fixture("signed-in", undefined, "listed");
fixture("preflight-throws", new Error(THROWN), "listed");
fixture("signed-out-absent", REASON, "listed", [ABSENT]);

const manager = new Manager({ space: "models-launch-smoke", runtime: "pty", workspaceRoot: root });
type Reply = { ok: boolean; error?: string; data?: unknown };
const readModels = (args: Record<string, unknown>, deadlineMs?: number, receivedAt?: number) =>
  (manager as unknown as { opModels(a: Record<string, unknown>, d?: number, r?: number): Promise<Reply> }).opModels(args, deadlineMs, receivedAt);
const rowOf = (reply: Reply, agent: string) => (reply.data as ConnectorModelCatalog[]).find((row) => row.agent === agent);

try {
  check("the Manager cluster is at revision 66", managerShippedSurface().revision === 66, managerShippedSurface().revision);

  const spawn = await manager.startAgent({ name: "worker", agent: "signed-out", events: false }) as Reply;
  check("a spawn on the signed-out connector is refused with its reason before launch", !spawn.ok && spawn.error === REASON && launched === 0, { spawn, launched });
  const thrownSpawn = await manager.startAgent({ name: "worker", agent: "preflight-throws", events: false }).then(
    (reply) => ({ reply }), (e: unknown) => ({ error: (e as Error).message }));
  check("a spawn on a connector whose preflight throws fails with that failure before launch",
    "error" in thrownSpawn && thrownSpawn.error === THROWN && launched === 0, { thrownSpawn, launched });
  const absentSpawn = await manager.startAgent({ name: "worker", agent: "signed-out-absent", events: false }) as Reply;
  check("a spawn on an application that is not installed and refused meets the refusal first, before launch",
    !absentSpawn.ok && absentSpawn.error === REASON && launched === 0, { absentSpawn, launched });

  asked.length = 0;
  const all = await readModels({});
  const out = rowOf(all, "signed-out");
  const blind = rowOf(all, "signed-out-blind");
  const unreadable = rowOf(all, "signed-out-unreadable");
  const ready = rowOf(all, "signed-in");
  const thrown = rowOf(all, "preflight-throws");
  const absent = rowOf(all, "signed-out-absent");
  check("the all-catalog read answers", all.ok && Array.isArray(all.data), all);
  check("the signed-out row carries the reason a spawn is refused with", out?.launchUnavailable === REASON, out);
  check("the signed-out row still lists its models", out?.supported === true && out.models.some((m) => m.id === "fixture-model") && out.error === undefined, out);
  check("a connector without a catalog reports its reason beside supported: false", blind?.supported === false && blind.launchUnavailable === REASON, blind);
  check("a connector whose catalog read fails keeps the reason beside the read's error",
    unreadable?.launchUnavailable === REASON && unreadable.error === "fixture catalog is unreadable" && unreadable.models.length === 0, unreadable);
  check("a connector that would launch carries no launch refusal", ready !== undefined && !("launchUnavailable" in ready) && ready.models.length === 1, ready);
  check("a connector whose preflight throws keeps its catalog and names the failure as its launch refusal",
    thrown?.supported === true && thrown.models.length === 1 && thrown.launchUnavailable === THROWN && thrown.error === undefined, thrown);
  check("an application that is not installed and refused keeps the PATH reason and the refusal side by side",
    absent?.supported === false && absent.models.length === 0 && absent.unavailable?.includes(ABSENT) === true &&
    absent.launchUnavailable === REASON && absent.error === undefined, absent);
  check("the read asks each connector as a supervised launch in this workspace, as a spawn does",
    asked.length === 7 && asked.every((opts) => opts?.cwd === root && opts.resume === undefined), asked);

  const one = await readModels({ agent: "signed-out" });
  check("a one-application read carries the reason with the models", one.ok && (one.data as ConnectorModelCatalog).launchUnavailable === REASON && (one.data as ConnectorModelCatalog).models.length === 1, one);
  const oneBlind = await readModels({ agent: "signed-out-blind" });
  check("a one-application read of a connector without a catalog carries the reason", oneBlind.ok && (oneBlind.data as ConnectorModelCatalog).launchUnavailable === REASON, oneBlind);
  const oneThrown = await readModels({ agent: "preflight-throws" });
  check("a one-application read of a connector whose preflight throws keeps its catalog and names the failure",
    oneThrown.ok && (oneThrown.data as ConnectorModelCatalog).launchUnavailable === THROWN && (oneThrown.data as ConnectorModelCatalog).models.length === 1, oneThrown);
  const oneAbsent = await readModels({ agent: "signed-out-absent" });
  check("a one-application read of an application that is not installed and refused names the PATH reason and the refusal",
    !oneAbsent.ok && oneAbsent.error?.includes(ABSENT) === true && oneAbsent.error.includes(REASON), oneAbsent);
  const oneUnreadable = await readModels({ agent: "signed-out-unreadable" });
  check("a one-application read whose catalog read fails names the read's error and the refusal",
    !oneUnreadable.ok && oneUnreadable.error?.includes("fixture catalog is unreadable") === true && oneUnreadable.error.includes(REASON), oneUnreadable);
  const oneSentence = await readModels({ agent: "signed-out-unreadable-sentence" });
  check("a read error that ends its sentence is joined to the refusal with one period",
    oneSentence.error === `fixture catalog is unreadable. A spawn there is also refused: ${REASON}`, oneSentence);

  const exhausted = await readModels({}, 1_000, performance.now());
  check("with no time left to read catalogs, the rows still name the reason a spawn is refused with",
    rowOf(exhausted, "signed-out-blind")?.launchUnavailable === REASON && rowOf(exhausted, "signed-out-blind")?.supported === false &&
    rowOf(exhausted, "signed-out")?.launchUnavailable === REASON && rowOf(exhausted, "signed-out")?.error !== undefined, exhausted);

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
