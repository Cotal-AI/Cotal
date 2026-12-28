/**
 * A spawn's variant and modes against the connector's model catalog (Manager revision 60). The
 * served `spawn` input takes `modes`. The Manager refuses a variant or mode the catalog does not list
 * for the launched model, and a value that turns on a mode it marks unavailable, before anything is
 * minted or launched, and reads each catalog once. A value that sets such a mode off launches. A
 * project folder that is not trusted refuses its spawn.env before the catalog is read.
 * Offline: an open-mesh Manager with a fake endpoint and runtime; no broker or harness runs.
 *
 * Run: pnpm smoke:manager-spawn-catalog-choice
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { DEV_OWNER, principalKey, registry, type AgentHandle, type Connector, type EpCommandDef, type EpServeContext, type LaunchOpts, type ModelCatalog } from "@cotal-ai/core";
import { trustProject } from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS, managerShippedSurface } from "../src/manager-service-contract.js";

let passed = 0;
let failed = 0;
function check(name: string, condition: unknown, detail?: unknown): void {
  if (condition) { passed++; console.log(`PASS ${name}`); return; }
  failed++;
  console.log(`FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
}

// --- The served schema -------------------------------------------------------------------------
const spawnInput = MANAGER_CONTRACTS.spawn!.input;
  check("the Manager cluster is at revision 73", managerShippedSurface().revision === 73, managerShippedSurface().revision);
check("spawn takes a toggle and a choice in modes", spawnInput.validate({ name: "worker", modes: { fast: true, agent: "plan" } }) === true);
check("spawn refuses an empty modes object", spawnInput.validate({ name: "worker", modes: {} }) === false);
check("spawn refuses a mode value that is neither a boolean nor an option id", spawnInput.validate({ name: "worker", modes: { fast: 1 } }) === false);
check("spawn refuses an empty mode value", spawnInput.validate({ name: "worker", modes: { fast: "" } }) === false);

// --- The Manager's check -------------------------------------------------------------------------
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-catalog-choice-")));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
// The operator config and the trusted projects record live in this suite's own config folder.
process.env.XDG_CONFIG_HOME = join(root, "xdg");
writeFileSync(join(root, ".cotal", "agents", "worker.md"), "---\nname: worker\nrole: worker\n---\nYou work.\n");

const deep = {
  id: "deep", aliases: ["deep-1-0"], isDefault: true, variants: [{ name: "low" }, { name: "high" }], defaultVariant: "low",
  modes: [
    { id: "fast", label: "Fast", kind: "toggle" as const, default: false },
    { id: "agent", label: "Agent", kind: "choice" as const, options: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }], default: "build" },
    { id: "turbo", label: "Turbo", kind: "toggle" as const, default: false, unavailable: "Turbo has been disabled by your organization" },
    { id: "lane", label: "Lane", kind: "choice" as const, options: [{ id: "left", label: "Left" }, { id: "right", label: "Right" }], default: "left", unavailable: "Lanes need a paid plan" },
  ],
};
const reads: Record<string, number> = {};
let launched: LaunchOpts[] = [];
/** A connector whose catalog `answer` gives, counting each read. */
function fixture(name: string, answer: (() => ModelCatalog) | undefined, extra: Partial<Connector> = {}): void {
  const connector: Connector = {
    kind: "connector", name, supportsModelVariant: true, supportsModes: true, ...extra,
    ...(answer ? { listModels: async () => { reads[name] = (reads[name] ?? 0) + 1; return answer(); } } : {}),
    buildLaunch: (opts) => { launched.push(opts); return { command: "true", args: [], env: {} }; },
  };
  registry.register(connector);
}
fixture("cat", () => ({ models: [deep, { id: "plain" }] }));
fixture("cat-nomodes", () => ({ models: [deep] }), { supportsModes: undefined });
fixture("cat-nodefault", () => ({ models: [{ ...deep, isDefault: undefined }] }));
fixture("cat-unavailable", () => ({ models: [], unavailable: "not logged in" }));
fixture("cat-incomplete", () => ({ models: [deep], incomplete: "its endpoint serves more models" }));
fixture("cat-malformed", () => ({ models: [{ id: "deep", variants: [{ name: "low" }], defaultVariant: "max" }] }));
fixture("cat-noreason", () => ({ models: [{ id: "deep", modes: [{ id: "fast", label: "Fast", kind: "toggle", default: false, unavailable: "" }] }] }));
fixture("cat-blankreason", () => ({ models: [{ id: "deep", modes: [{ id: "fast", label: "Fast", kind: "toggle", default: false, unavailable: "  " }] }] }));
fixture("cat-blind", undefined);
// A harness that runs "deep-latest" as deep, and answers any other value as given.
const resolveAsked: string[] = [];
fixture("cat-resolve", () => ({ models: [deep, { id: "plain" }] }), { resolveModel: (model) => { resolveAsked.push(model); return model === "deep-latest" ? "deep" : model; } });
fixture("cat-resolve-fails", () => ({ models: [deep] }), { resolveModel: async () => { throw new Error("the harness did not answer"); } });
let catalogEnv: readonly string[] | undefined;
fixture("cat-env", undefined, { listModels: async (opts) => { reads["cat-env"] = (reads["cat-env"] ?? 0) + 1; catalogEnv = opts?.envAllow; return { models: [deep] }; } });

const manager = new Manager({ space: "catalog-smoke", runtime: "pty", workspaceRoot: root });
const agents = (manager as unknown as { agents: Map<string, { id: string; name: string; lifecycleUid?: string; launch: { modes?: unknown } }> }).agents;
const session = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
const handle = (name: string): AgentHandle => ({ name, kind: "fake", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => session });
(manager as unknown as { runtime: unknown }).runtime = { kind: "fake", spawn: (name: string) => handle(name) };
(manager as unknown as { ep: unknown }).ep = {
  ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
  getRoster: () => [...agents.values()].map((a) => ({ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name }, lifecycleUid: a.lifecycleUid, status: "idle" })),
  waitForPresenceSnapshot: async () => {},
  on: () => {},
  off: () => {},
};

type Reply = { ok: boolean; error?: string; data?: unknown };
/** Spawn `worker` on `agent` and stop it again, so every cell starts from an empty manager. */
async function spawn(agent: string, choice: { model?: string; variant?: string; modes?: Record<string, boolean | string> }): Promise<Reply> {
  launched = [];
  const reply = await manager.startAgent({ name: "worker", agent, events: false, ...choice }) as Reply;
  if (reply.ok) agents.clear();
  return reply;
}
/** A refusal that matches `pattern` and launched nothing. */
const refused = (reply: Reply, pattern: RegExp) => !reply.ok && pattern.test(reply.error ?? "") && launched.length === 0;

const unlistedVariant = await spawn("cat", { model: "deep", variant: "turbo" });
check("an unlisted variant is refused with the listed ones, and nothing launches",
  refused(unlistedVariant, /cat lists variants "low", "high" for model "deep", not "turbo" \(variant\)/), unlistedVariant);
const unlistedMode = await spawn("cat", { model: "deep", modes: { warp: true } });
check("an unlisted mode is refused with the listed ones", refused(unlistedMode, /lists modes "fast", "agent", "turbo", "lane" for model "deep", not "warp" \(modes\)/), unlistedMode);
const unavailableOn = await spawn("cat", { model: "deep", modes: { turbo: true } });
check("an unavailable toggle named on is refused with its reason",
  refused(unavailableOn, /mode "turbo" of model "deep" is unavailable: Turbo has been disabled by your organization \(modes\)/), unavailableOn);
const unavailableOff = await spawn("cat", { model: "deep", modes: { fast: true, turbo: false } });
check("an unavailable toggle set off launches beside a mode the model runs, and the connector receives both",
  unavailableOff.ok && isDeepStrictEqual(launched[0]?.modes, { fast: true, turbo: false }), { unavailableOff, modes: launched[0]?.modes });
const unavailableChoice = await spawn("cat", { modes: { lane: "right" } });
check("an unavailable choice set to another option is refused with its reason on the default row",
  refused(unavailableChoice, /mode "lane" of model "deep" is unavailable: Lanes need a paid plan \(modes\)/), unavailableChoice);
const unavailableChoiceDefault = await spawn("cat", { modes: { lane: "left" } });
check("an unavailable choice set to its default option launches, and the connector receives it",
  unavailableChoiceDefault.ok && isDeepStrictEqual(launched[0]?.modes, { lane: "left" }), { unavailableChoiceDefault, modes: launched[0]?.modes });
const toggleKind = await spawn("cat", { model: "deep", modes: { fast: "yes" } });
check("a toggle given an option id is refused", refused(toggleKind, /mode "fast" of model "deep" is a toggle, so it takes true or false, not "yes" \(modes\)/), toggleKind);
const choiceKind = await spawn("cat", { model: "deep", modes: { agent: true } });
check("a choice given a boolean is refused with its options", refused(choiceKind, /mode "agent" of model "deep" takes one of "build", "plan", not true \(modes\)/), choiceKind);
const choiceOption = await spawn("cat", { model: "deep", modes: { agent: "review" } });
check("a choice given an unlisted option is refused", refused(choiceOption, /takes one of "build", "plan", not "review" \(modes\)/), choiceOption);
const noModesConnector = await spawn("cat-nomodes", { model: "deep", modes: { fast: true } });
check("modes on a connector without supportsModes are refused before its catalog is read",
  refused(noModesConnector, /cat-nomodes connector does not support modes \(modes\)/) && reads["cat-nomodes"] === undefined, { noModesConnector, reads });
const ghost = await spawn("cat", { model: "ghost", variant: "high" });
check("a variant on a model the catalog does not list is refused", refused(ghost, /does not list model "ghost", so its variant cannot be checked/), ghost);
const ghostAlone = await spawn("cat", { model: "ghost" });
check("a model the catalog does not list is refused with no variant or modes chosen, and nothing launches",
  refused(ghostAlone, /cat's catalog does not list model "ghost"; `cotal models -H cat` lists the models \(model\)/), ghostAlone);
const plainAlone = await spawn("cat", { model: "plain" });
check("a model the catalog lists launches with no variant or modes chosen", plainAlone.ok && launched[0]?.model === "plain", plainAlone);
const openAlone = await spawn("cat-incomplete", { model: "ghost" });
const openVariant = await spawn("cat-incomplete", { model: "ghost", variant: "high" });
check("an incomplete catalog leaves a model it does not list to the harness, and still refuses a variant on it",
  openAlone.ok && refused(openVariant, /does not list model "ghost", so its variant cannot be checked/), { openAlone, openVariant });
const byAlias = await spawn("cat", { model: "deep-1-0", variant: "high" });
const aliasLaunched = launched[0]?.model;
const aliasVariant = await spawn("cat", { model: "deep-1-0", variant: "turbo" });
check("a model a row lists as an alias launches as named, and its variant is checked against that row",
  byAlias.ok && aliasLaunched === "deep-1-0" && refused(aliasVariant, /cat lists variants "low", "high" for model "deep", not "turbo" \(variant\)/), { byAlias, aliasLaunched, aliasVariant });
const plain = await spawn("cat", { model: "plain", variant: "high" });
check("a variant on a model that lists none is refused", refused(plain, /cat lists no variants for model "plain", not "high" \(variant\)/), plain);
const noDefault = await spawn("cat-nodefault", { variant: "high" });
check("with no model named and no default row, a variant is refused", refused(noDefault, /marks no default model/), noDefault);

const viaDefault = await spawn("cat", { variant: "high" });
check("with no model named, a variant the default row lists launches", viaDefault.ok && launched[0]?.variant === "high" && launched[0]?.model === undefined, viaDefault);
const listed = await spawn("cat", { model: "deep", variant: "high", modes: { fast: true, agent: "plan" } });
check("a listed variant and modes launch, and the connector receives the modes",
  listed.ok && launched[0]?.variant === "high" && isDeepStrictEqual(launched[0]?.modes, { fast: true, agent: "plan" }), { listed, modes: launched[0]?.modes });
check("the catalog was read once for every spawn above", reads.cat === 1, reads);

// The launch record keeps the modes, which is what preservation writes and resume replays.
launched = [];
const kept = await manager.startAgent({ name: "worker", agent: "cat", events: false, model: "deep", modes: { agent: "plan" } }) as Reply;
check("the seat's launch record names its modes", kept.ok && isDeepStrictEqual(agents.get("worker")?.launch.modes, { agent: "plan" }), agents.get("worker")?.launch);
agents.clear();

const models = await (manager as unknown as { opModels: (a: Record<string, unknown>) => Promise<Reply> }).opModels({ agent: "cat" });
const row = (models.data as { models?: { id: string; isDefault?: boolean; defaultVariant?: string; modes?: unknown[] }[] } | undefined)?.models?.[0];
const turbo = (row?.modes as { id: string; unavailable?: string }[] | undefined)?.find((m) => m.id === "turbo");
check("models reads the harness again and returns the new fields as the connector gave them, an unavailable mode with its reason",
  models.ok && reads.cat === 2 && row?.isDefault === true && row.defaultVariant === "low" && row.modes?.length === 4
    && turbo?.unavailable === "Turbo has been disabled by your organization", { models, reads });
await spawn("cat", { model: "deep", variant: "high" });
check("a spawn after models checks against that read", reads.cat === 2, reads);

const unavailable = await spawn("cat-unavailable", { variant: "high" });
await spawn("cat-unavailable", { variant: "high" });
check("a catalog that reports none refuses with its reason and is read again next time",
  refused(unavailable, /cat-unavailable has no model catalog on this host \(not logged in\)/) && reads["cat-unavailable"] === 2, { unavailable, reads });
const malformedModels = await (manager as unknown as { opModels: (a: Record<string, unknown>) => Promise<Reply> }).opModels({ agent: "cat-malformed" });
const malformedSpawn = await spawn("cat-malformed", { model: "deep", variant: "low" });
check("a catalog whose default variant is not one of its variants is unreadable, and its spawn is refused",
  !malformedModels.ok && /names default variant "max", which is not one of its variants/.test(malformedModels.error ?? "")
    && refused(malformedSpawn, /cat-malformed model catalog could not be read/), { malformedModels, malformedSpawn });
for (const agent of ["cat-noreason", "cat-blankreason"]) {
  const noReason = await (manager as unknown as { opModels: (a: Record<string, unknown>) => Promise<Reply> }).opModels({ agent });
  const noReasonSpawn = await spawn(agent, { model: "deep", modes: { fast: false } });
  check(`${agent}: a mode marked unavailable with an empty reason makes the catalog unreadable, and its spawn is refused`,
    !noReason.ok && /model "deep" mode "fast" is marked unavailable with no reason/.test(noReason.error ?? "")
      && refused(noReasonSpawn, new RegExp(`${agent} model catalog could not be read`)), { noReason, noReasonSpawn });
}
const blind = await spawn("cat-blind", { variant: "high" });
check("a variant on a connector that lists no catalog is refused", refused(blind, /cat-blind connector lists no model catalog/), blind);
const blindBare = await spawn("cat-blind", {});
check("a launch that chooses neither a variant nor modes needs no catalog", blindBare.ok, blindBare);
const blindModel = await spawn("cat-blind", { model: "anything" });
check("a model on a connector that lists no catalog launches, as its harness decides", blindModel.ok && launched[0]?.model === "anything", blindModel);
const unavailableModel = await spawn("cat-unavailable", { model: "anything" });
check("a model on a host whose catalog reports none launches, as the connector says what to pass instead",
  unavailableModel.ok && launched[0]?.model === "anything", unavailableModel);
const malformedModel = await spawn("cat-malformed", { model: "deep" });
check("a model whose catalog cannot be read launches, as its harness decides", malformedModel.ok && launched[0]?.model === "deep", malformedModel);
const resolved = await spawn("cat-resolve", { model: "deep-latest", variant: "high" });
const resolvedLaunched = launched[0]?.model;
const resolvedVariant = await spawn("cat-resolve", { model: "deep-latest", variant: "turbo" });
check("a model the harness resolves to a listed row launches as named, and its variant is checked against that row",
  resolved.ok && resolvedLaunched === "deep-latest" && refused(resolvedVariant, /cat-resolve lists variants "low", "high" for model "deep", not "turbo" \(variant\)/), { resolved, resolvedLaunched, resolvedVariant });
const keptAsGiven = await spawn("cat-resolve", { model: "ghost" });
check("a model the harness keeps as given is refused as the catalog does not list it",
  refused(keptAsGiven, /cat-resolve's catalog does not list model "ghost"/) && resolveAsked.includes("ghost"), { keptAsGiven, resolveAsked });
const listedPlain = await spawn("cat-resolve", { model: "plain" });
check("a model the catalog lists launches without asking the harness", listedPlain.ok && !resolveAsked.includes("plain"), { listedPlain, resolveAsked });
const resolveFailsAlone = await spawn("cat-resolve-fails", { model: "ghost" });
const resolveFailsVariant = await spawn("cat-resolve-fails", { model: "ghost", variant: "high" });
check("a model the harness could not resolve launches alone, as its harness decides, and a variant on it is refused",
  resolveFailsAlone.ok && refused(resolveFailsVariant, /cat-resolve-fails could not say which model it runs for "ghost", so the launch's choice cannot be checked: the harness did not answer/),
  { resolveFailsAlone, resolveFailsVariant });

// The catalog read runs the harness with the project's spawn.env names, so a project folder that is
// not trusted refuses before the harness is read, and a trusted one reads it with the names its launch gets.
writeFileSync(join(root, ".cotal", "config.json"), JSON.stringify({ spawn: { env: ["CATALOG_SMOKE_TOKEN"] } }));
const untrusted = await spawn("cat-env", { model: "deep", variant: "high" });
check("an untrusted project's spawn.env refuses a variant before the catalog is read",
  refused(untrusted, /spawn\.env/) && (untrusted.error ?? "").includes(`cotal trust ${root}`) && reads["cat-env"] === undefined, { untrusted, reads });
trustProject(root);
const trusted = await spawn("cat-env", { model: "deep", variant: "high" });
check("a trusted project's catalog is read with the spawn.env names its launch gets",
  trusted.ok && reads["cat-env"] === 1 && isDeepStrictEqual(catalogEnv, ["CATALOG_SMOKE_TOKEN"]) && isDeepStrictEqual(launched[0]?.envAllow, ["CATALOG_SMOKE_TOKEN"]),
  { trusted, reads, catalogEnv, envAllow: launched[0]?.envAllow });

let stalledReads = 0;
fixture("cat-stalled", undefined, { listModels: () => { stalledReads++; return new Promise<ModelCatalog>(() => {}); } });
const readModels = (manager as unknown as { opModels(args: Record<string, unknown>, deadlineMs: number, receivedAt: number): Promise<Reply & { code?: string }> }).opModels.bind(manager);
const deadlineMs = 1_250;
async function beforeDeadline(args: Record<string, unknown>) {
  const started = performance.now();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([readModels(args, deadlineMs, started), new Promise<undefined>(resolve => { watchdog = setTimeout(() => resolve(undefined), deadlineMs); })]);
    return performance.now() - started < deadlineMs ? reply : undefined;
  } finally { clearTimeout(watchdog); }
}
const partial = await beforeDeadline({});
const rows = Array.isArray(partial?.data) ? partial.data : [];
check("models answers before the caller deadline with a stalled row and the healthy peer", stalledReads === 1 && partial?.ok === true &&
  rows.some(row => row.agent === "cat-stalled" && row.supported === true && row.models.length === 0 && row.error?.includes("cat-stalled did not list its models")) &&
  rows.some(row => row.agent === "cat" && row.models.some((model: { id: string }) => model.id === deep.id)), partial);
const scoped = await beforeDeadline({ agent: "cat-stalled" });
check("a scoped model cutoff returns the same internal failure as a throwing probe", stalledReads === 2 && scoped?.ok === false && scoped.code === "internal" &&
  scoped.error?.includes("cat-stalled did not list its models"), scoped);

const exhausted = await readModels({}, 1_000, performance.now());
const exhaustedRows = Array.isArray(exhausted.data) ? exhausted.data : [];
check("an exhausted model budget keeps connector capabilities and starts no probe", stalledReads === 2 &&
  exhaustedRows.some(row => row.agent === "cat-blind" && row.supported === false && !row.error) &&
  exhaustedRows.some(row => row.agent === "cat-stalled" && row.supported === true && row.error), exhausted);
const missing = await readModels({ agent: "cat-not-installed" }, 1_000, performance.now());
const ordinaryMissing = await readModels({ agent: "cat-not-installed" }, deadlineMs, performance.now());
check("an exhausted model budget preserves the missing connector refusal", !missing.ok && missing.code !== "internal" &&
  isDeepStrictEqual(missing, ordinaryMissing), { missing, ordinaryMissing });

const modelsHandler = (manager as unknown as { managerServiceDefs(): EpCommandDef[] }).managerServiceDefs().find(def => def.command === "models")!;
const dispatchStarted = performance.now();
const context: EpServeContext = {
  identity: { endpoint: "manager", instanceId: "catalog-smoke-manager", epoch: 1 },
  subject: { plane: "request", route: "one", endpoint: "manager", command: "models", target: null,
    caller: { owner: DEV_OWNER, actor: "owner", uid: "00112233445566778899aabbccddeeff" }, nonce: "ffeeddccbbaa99887766554433221100" },
  request: { v: 1, id: "ffeeddccbbaa99887766554433221100", deadlineMs } as EpServeContext["request"],
  receivedAtMonotonicMs: dispatchStarted,
};
let dispatchWatchdog: ReturnType<typeof setTimeout> | undefined;
try {
  const dispatched = await Promise.race([modelsHandler.handler(context), new Promise<undefined>(resolve => { dispatchWatchdog = setTimeout(() => resolve(undefined), deadlineMs); })]) as { catalogs?: { agent: string; error?: string }[] } | undefined;
  check("models dispatch passes the caller deadline to the stalled probe", performance.now() - dispatchStarted < deadlineMs &&
    dispatched?.catalogs?.some(row => row.agent === "cat-stalled" && row.error), dispatched);
} finally { clearTimeout(dispatchWatchdog); }

rmSync(root, { recursive: true, force: true });
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
