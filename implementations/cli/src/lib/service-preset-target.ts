import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { registry, type ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, canonicalRoot, codeSpan, hasUserAuthState, loadManagerInstanceIdentity, localProcessPath, localProcessVisible, oneLine, parsePid, probeLiveness, protectedCredentialReference, readLocalRecordSource, readPidfile, readProcessRecord, WEB_SERVICE_ADAPTER, type LocalProcess, type Presentation, type ServiceDefinitionInput, type ServicePreset } from "@cotal-ai/workspace";
import { localDiagnostic } from "../telemetry.js";
import { shellWord } from "./endpoint-errors.js";
import { targetWords } from "./confirmation-required.js";
import { serviceDefinitionStore, validateServiceDefinition, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { observeServiceProcess, serviceInstances } from "./service-instances.js";
import { resolveServiceAdapter } from "./service-adapters.js";
import { assertManagerStartOptions, checkManagerStartRoster, findServicePreset, presetRequiredInputs, presetStartFlags, servicePresetDefinition } from "./service-presets.js";
import { selfArgv } from "./self-exec.js";
import { pruneEmptyServiceSpace, removableServiceInstances, removeServiceLogs, removeStoppedInstanceRecords } from "./service-process.js";
import { addedDefinitionStep, STACK_ADAPTER, STACK_DEFINITION } from "./stack-journal.js";
import { managerLogPath } from "./manager-proc.js";

/** List definitions in the requested output format, using the resolved space when available. */
export function serviceListStep(values: ParsedArgs["values"], space = values.space): string {
  const output = values.json ? " --json" : values.plain ? " --plain" : "";
  return `list this space's saved definitions with ${codeSpan(`cotal service${targetWords({ space })}${output}`)}`;
}

/** A whole-stack preview belongs to the folder that owns the stack, even with an explicit space. */
export function wholeStackPreviewStep(space: string, root: string, presentation: Presentation): string {
  const preview = codeSpan(`cotal down --dry-run --space=${shellWord(space)}${presentation === "rich" ? "" : ` --${presentation}`}`);
  return `to preview stopping the whole stack, run ${preview} in ${oneLine(root)}`;
}

/** A missing stop-preview target can lead to a corrected preview or a read of the selected catalog. */
export function stopPreviewStep(space: string, values: ParsedArgs["values"], member?: { name: string; verb: string }): string {
  if (!member) return serviceListStep(values, space);
  const output = values.json ? " --json" : values.plain ? " --plain" : "";
  const scope = targetWords({ space });
  const instance = typeof values.instance === "string" ? ` --instance=${shellWord(values.instance)}` : "";
  const agents = values["with-agents"] ? " --with-agents" : "";
  return `this space's controller stack names it ${member.name}: preview its stop with ${codeSpan(`cotal ${member.verb} ${member.name} --dry-run${scope}${instance}${agents}${output}`)}`;
}

/** A preset name a service command resolved to the definition it acts on. `saved` says what this
 *  command saved first: a definition from the preset's defaults, or one saved again with the
 *  options the start named. */
export interface PresetServiceTarget {
  readonly requested: string;
  readonly name: string;
  readonly preset: string;
  readonly saved: { readonly kind: "created" | "redefined"; readonly options: readonly string[] } | null;
  /** A process of the preset's name that `up` or a daemon entry started and recorded by PID alone,
   *  with no saved service: the service controller does not own it and starts none beside it. */
  readonly recorded?: { readonly pid: number; readonly label: string };
  /** That manager once it has stopped, for status and logs. Its PID is kept while its record names
   *  the dead process. */
  readonly stopped?: { readonly pid: number | null; readonly label: string };
}

/** The PID record a local process of the preset's own name keeps in `root`, if any, with whether its
 *  process is alive. A record that cannot be read is left to the adapter, which refuses an unresolved
 *  one at launch. */
function presetPidRecord(space: string, root: string, preset: ServicePreset, refuseUnattributed = false): { pid: number; label: string; liveness: ReturnType<typeof probeLiveness> } | undefined {
  const provider = registry.all<LocalProcess>("local-process").find((row) => row.name === preset.name && row.pidFile !== undefined);
  if (!provider) return undefined;
  let problem: string;
  try {
    const context = { root, space, userAuth: hasUserAuthState(root, space, { readOnly: true }) };
    if (!localProcessVisible(provider, context)) return undefined;
    const path = localProcessPath(provider.pidFile, context);
    if (preset.name !== "manager" || !provider.isOwnCommand) {
      const raw = readPidfile(path), pid = raw === undefined ? undefined : parsePid(raw);
      return pid === undefined ? undefined : { pid, label: provider.label, liveness: probeLiveness(pid) };
    }
    const record = readProcessRecord(path, provider.isOwnCommand);
    if (record.state === "foreign") problem = "names a live process that is not the Manager";
    else if (record.state === "unattributable") problem = "does not contain a valid PID";
    else if (record.state === "absent") {
      if (readPidfile(path) !== "") return undefined;
      problem = "is empty";
    } else return { pid: record.pid, label: provider.label, liveness: record.state };
  } catch { return undefined; }
  if (refuseUnattributed) throw localDiagnostic(new CommandFailure("refused", "LIFECYCLE_BLOCKED", `the Manager PID record ${problem}; Manager ownership could not be confirmed`, {
    target: { space, name: preset.name }, remedy: "check the original Manager launch and its PID record before retrying; leave the record and any running process in place until ownership is known",
  }));
  return undefined;
}

/** The live PID record a local process of the preset's own name keeps in `root`, if any. */
export function recordedPresetProcess(space: string, root: string, preset: ServicePreset, refuseUnattributed = false): { pid: number; label: string } | undefined {
  const record = presetPidRecord(space, root, preset, refuseUnattributed);
  return record?.liveness === "alive" ? { pid: record.pid, label: record.label } : undefined;
}

/** A log read of the manager `up` started and recorded by PID alone, once that manager has stopped:
 *  the log it left. With no such log the refusal names the file. It says the log is gone when a
 *  pid record of a dead manager, or the instance identity a manager keeps in `root` once it started,
 *  shows one ran here, and that no manager has been started only when neither does. */
function stoppedManagerLog(space: string, root: string, requested: string, preset: ServicePreset): PresetServiceTarget {
  const path = managerLogPath(space, root), record = presetPidRecord(space, root, preset);
  if (!existsSync(path)) {
    const target = { space, name: requested, path };
    const stack = codeSpan(`cotal up --root ${shellWord(root)} --space ${shellWord(space)}`);
    if (record?.liveness === "dead" || loadManagerInstanceIdentity(root, space)) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `the manager log at ${path} is no longer there; nothing was read`, { target, remedy: `start the stack again with ${stack}` });
    throw localDiagnostic(new CommandFailure("refused", "TARGET_NOT_FOUND", `no manager has been started in space ${oneLine(space)}: there is no manager log at ${path}; nothing was read`, {
      target,
      remedy: `start the stack with ${stack}, or the manager alone with ${codeSpan(`cotal manager start --space ${shellWord(space)}`)}`,
    }));
  }
  return { requested, name: requested, preset: preset.name, saved: null, stopped: { pid: record?.liveness === "dead" ? record.pid : null, label: record?.label ?? preset.name } };
}

const isStackDefinition = (name: string) => (Object.values(STACK_DEFINITION) as string[]).includes(name);
const running = (space: string, name: string) => serviceInstances(space, name).some((row) => observeServiceProcess(row.record.value) === "running");

/** The definitions of `space` built on `preset`'s adapter in `root`: the one a start of the preset
 *  saved, the stack member `up` saved, and any a person added with `--preset`. */
export function presetDefinitions(space: string, root: string, preset: ServicePreset): ServiceDefinitionSnapshot[] {
  const here = canonicalRoot(root);
  return serviceDefinitionStore(space, addedDefinitionStep).list().filter((row) => {
    const value = row.record.value, launch = value.launch;
    if (launch.type !== "adapter" || launch.adapter !== preset.adapter) return false;
    const added = value.root ?? (typeof launch.options.root === "string" ? launch.options.root : undefined);
    return added !== undefined && canonicalRoot(added) === here;
  });
}

/** The option names a start named on its own line, as their preset option (`--no-x` names `x`). */
function namedOptions(name: string, values: ParsedArgs["values"]): string[] {
  const flags = new Set(presetStartFlags(name));
  return [...new Set(Object.keys(values).filter((key) => flags.has(key) && values[key] !== undefined).map((key) => key.startsWith("no-") && flags.has(key.slice(3)) ? key.slice(3) : key))];
}

function ambiguous(space: string, requested: string, rows: readonly ServiceDefinitionSnapshot[], mode: string): CommandFailure {
  const names = rows.map((row) => row.name);
  return new CommandFailure("refused", "TARGET_AMBIGUOUS", `${names.length} saved services in space ${oneLine(space)} run the ${requested} preset (${names.join(", ")}); nothing was ${mode === "start" ? "started" : "changed"}`, {
    target: { space, name: requested, candidates: names },
    remedy: names.map((name) => `cotal service ${mode} ${name}`).join(", or "),
  });
}

/** The one definition of `space` built on `preset` that the name `requested` means: the running one,
 *  else the only one saved. Undefined when none is saved; refused when several could be meant. */
export function presetDefinition(space: string, root: string, preset: ServicePreset, requested: string, mode: string): ServiceDefinitionSnapshot | undefined {
  const rows = presetDefinitions(space, root, preset);
  const live = rows.filter((row) => running(space, row.name));
  const chosen = live.length === 1 ? live[0] : live.length > 1 ? undefined : rows.length === 1 ? rows[0] : undefined;
  if (rows.length > 1 && !chosen) throw ambiguous(space, requested, live.length > 1 ? live : rows, mode);
  return chosen;
}

/** Resolve a preset name given to a service action to the one definition of this space it means.
 *  A saved definition of that exact name usually wins. An unpinned manager status or stop prefers
 *  a live stack manager to a saved manager that is not running. Otherwise a start
 *  with no definition saves one from the preset's defaults and the options it named; a start of an
 *  existing, stopped one with other options saves it again. With no saved `stack-manager`, stop and
 *  restart identify the manager `up` recorded by PID so their refusal names its stack stop. A log
 *  read of `manager` or `stack-manager` reaches that manager, or the log it left once it stopped.
 *  An unpinned manager status can also read the stopped manager's retained records.
 *  Undefined when the name is no preset. */
export function resolvePresetService(space: string, root: string, requested: string, mode: string, values: ParsedArgs["values"], prepared = false): PresetServiceTarget | undefined {
  const store = serviceDefinitionStore(space, addedDefinitionStep);
  const exact = store.read(requested);
  const preset = findServicePreset(requested);
  const options = mode === "start" && preset ? namedOptions(requested, values) : [];
  if (exact) {
    const launch = exact.record.value.launch;
    if ((mode === "status" || mode === "stop") && values.instance === undefined && preset?.name === "manager" && launch.type === "adapter" && launch.adapter === preset.adapter && !running(space, requested)) {
      const stack = presetDefinitions(space, root, preset).find((row) => row.name === STACK_DEFINITION.manager);
      if (stack && running(space, stack.name)) return { requested, name: stack.name, preset: preset.name, saved: null };
      const recorded = mode === "status" ? recordedPresetProcess(space, root, preset, true) : undefined;
      if (recorded) return { requested, name: requested, preset: preset.name, saved: null, recorded };
    }
    // A definition that is not this preset's takes no preset options on its start line.
    if (!options.length) return undefined;
    if (launch.type !== "adapter" || launch.adapter !== preset!.adapter) throw new CommandFailure("refused", "USAGE_INVALID", `${requested} is a saved service of your own, not the ${requested} preset; its options are fixed when it is added`, { target: { space, name: requested }, remedy: `cotal service start ${requested}`, remedyIsCommand: true });
    return redefine(space, root, preset!, exact, requested, options, values);
  }
  const chosen = preset && presetDefinition(space, root, preset, requested, mode);
  if (preset && chosen) return options.length ? redefine(space, root, preset, chosen, requested, options, values) : { requested, name: chosen.name, preset: preset.name, saved: null };
  // The retained launcher saves no stack-manager. Logs read its manager, and stop/restart
  // identify it only to refuse service control with the working stack stop.
  const manager = !preset && requested === STACK_DEFINITION.manager && ["logs", "stop", "restart"].includes(mode) ? findServicePreset("manager") : undefined;
  if ((preset || manager) && values.instance !== undefined)
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the full instance ID does not belong to this selected definition and space", { target: { space, name: requested, instanceId: values.instance } });
  if (!preset) {
    if (!manager) return undefined;
    const recorded = recordedPresetProcess(space, root, manager);
    if (recorded) return { requested, name: requested, preset: manager.name, saved: null, recorded };
    return mode === "logs" ? stoppedManagerLog(space, root, requested, manager) : undefined;
  }
  const record = presetPidRecord(space, root, preset, mode === "start" || mode === "status");
  if (record?.liveness === "alive") return { requested, name: requested, preset: preset.name, saved: null, recorded: { pid: record.pid, label: record.label } };
  if (mode === "logs" && requested === "manager") return stoppedManagerLog(space, root, requested, preset);
  if (mode === "status" && requested === "manager") {
    if (record?.liveness === "dead" || (!record && (existsSync(managerLogPath(space, root)) || loadManagerInstanceIdentity(root, space))))
      return { requested, name: requested, preset: preset.name, saved: null, stopped: { pid: record?.pid ?? null, label: record?.label ?? preset.name } };
  }
  if (mode === "install") throw adapterInstallRefusal(space, requested, preset.adapter, {}, requested === "manager" ? "manager" : undefined, { space, name: requested }, values);
  if (mode !== "start") {
    const onSpace = ` --space${space.startsWith("-") ? "=" : " "}${shellWord(space)}`;
    const preview = requested === "manager" && mode === "restart" && values["dry-run"];
    const start = requested === "manager" ? `cotal manager start${onSpace}` : requested === "broker"
      ? [`cotal service start ${requested}`, ...presetRequiredInputs(preset, space, root)].join(" ") + (values.space === undefined ? "" : onSpace)
      : `cotal service start ${requested}`;
    throw localDiagnostic(new CommandFailure("refused", "TARGET_NOT_FOUND", `no ${requested} has been started in space ${oneLine(space)}; nothing was ${mode === "status" || mode === "logs" ? "read" : "changed"}`, {
      target: { space, name: requested },
      remedy: preview ? `preview the first start with ${codeSpan(`${start} --dry-run${values.json ? " --json" : values.plain ? " --plain" : ""}`)}`
        : mode === "stop" && values["dry-run"] ? stopPreviewStep(space, values) : requested === "manager" && mode === "status" && prepared
        ? `start it with \`cotal up\` in ${oneLine(root)}` : `start it with ${codeSpan(start)}`,
    }));
  }
  if (values["dry-run"]) return { requested, name: requested, preset: preset.name, saved: null };
  const definition: ServiceDefinitionInput = { ...servicePresetDefinition(preset, space, values, root, "start"), root };
  if (definition.launch.type === "adapter" && definition.launch.adapter === STACK_ADAPTER.manager) {
    assertManagerStartOptions(space, definition.launch.options);
    checkManagerStartRoster(definition.launch.options.roster, { space, name: requested }, false);
  }
  store.commit(requested, undefined, validateServiceDefinition(definition, space));
  return { requested, name: requested, preset: preset.name, saved: { kind: "created", options } };
}

/** Save `row` again with the options a start named, when they differ from the saved ones. Only a
 *  definition with no running, supervised or retained instance is saved again, as `service remove`
 *  requires; the stack's own definitions keep the options `up` gave them. A dry run makes the same
 *  checks and saves nothing (#7072). */
function redefine(space: string, root: string, preset: ServicePreset, row: ServiceDefinitionSnapshot, requested: string, options: readonly string[], values: ParsedArgs["values"]): PresetServiceTarget {
  const launch = row.record.value.launch;
  if (launch.type !== "adapter") throw new CommandFailure("refused", "CONFLICT", "a preset service's saved definition is not an adapter launch; it was not changed");
  const fresh = servicePresetDefinition(preset, space, values, root, "start").launch as Extract<ServiceDefinitionInput["launch"], { type: "adapter" }>;
  const changed = options.filter((name) => JSON.stringify(fresh.options[name]) !== JSON.stringify(launch.options[name]));
  if (!changed.length) return { requested, name: row.name, preset: preset.name, saved: null };
  const shown = changed.map((name) => `--${name}`).join(", ");
  if (isStackDefinition(row.name)) {
    const spaceFlag = `--space ${shellWord(space)}`;
    const up = `cotal up --root ${shellWord(root)} ${spaceFlag}`;
    let remedy = `start the stack with ${codeSpan(up)}`;
    if (row.name === STACK_DEFINITION.manager) {
      const stop = running(space, row.name) ? `stop the stack manager with ${codeSpan(`cotal service stop stack-manager ${spaceFlag} --yes`)}, then ` : "";
      remedy += `. For options that \`cotal up\` does not accept, ${stop}start the stack without its manager with ${codeSpan(`${up} --no-manager`)}, then add and start a named service with the manager preset. ${codeSpan("cotal service add custom-manager --preset manager --help")} lists its options.`;
    }
    throw new CommandFailure("refused", "CONFLICT", `${requested} here is ${row.name}, which \`cotal up\` saved with its own ${shown}; nothing was changed`, { target: { space, name: row.name }, remedy });
  }
  const merged = Object.fromEntries(Object.entries({ ...launch.options, ...Object.fromEntries(changed.map((name) => [name, fresh.options[name]])) }).filter(([, value]) => value !== undefined));
  // The start's options are judged with the saved ones they keep: a --read-only start of a posting
  // dashboard keeps its --posting-creds, a pair the dashboard's launch refuses (#7589).
  if (launch.adapter === WEB_SERVICE_ADAPTER && changed.includes("read-only") && merged["read-only"] === true && typeof merged["posting-creds"] === "string")
    throw new CommandFailure("refused", "CONFLICT", `--read-only would keep the saved ${row.name} definition's --posting-creds, and the dashboard posts only with --no-read-only; nothing was changed`, { target: { space, name: row.name }, remedy: `remove it with \`cotal service remove ${row.name} --space ${space} --yes\`, then run \`cotal service add ${row.name} --preset ${preset.name} --space ${space} --read-only\`` });
  if (launch.adapter === STACK_ADAPTER.manager) assertManagerStartOptions(space, merged);
  if (running(space, row.name)) {
    const preview = values["dry-run"];
    const output = values.json ? " --json" : values.plain ? " --plain" : "";
    const verb = requested === "manager" ? "manager stop" : `service stop ${shellWord(row.name)}`;
    const stop = codeSpan(`cotal ${verb}${targetWords({ space })}${preview ? " --dry-run" : ""}${output}`);
    const remedy = preview ? `preview the stop with ${stop}. To apply the new settings, stop the service first, then repeat the original start without --dry-run` : `stop it first with ${stop}, then repeat the original start with the same options`;
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${row.name} is running with another ${shown}; nothing was changed`, { target: { space, name: row.name }, remedy });
  }
  removableServiceInstances(space, row.name);
  const next: ServiceDefinitionInput = { ...row.record.value, launch: { ...launch, options: merged } };
  const checked = validateServiceDefinition(next, space);
  // The manager adapter also checks this before launching. Reject an invalid override before
  // replacing the saved definition or retiring its stopped instance.
  const consoleHost = merged["console-host"];
  if (launch.adapter === STACK_ADAPTER.manager && changed.includes("console-host") && typeof consoleHost === "string" && /[\u0000- \u007f]/u.test(consoleHost))
    throw new CommandFailure("refused", "USAGE_INVALID", "--console-host contains whitespace or controls; nothing was changed", { target: { space, name: row.name }, selfContained: true });
  if (launch.adapter === STACK_ADAPTER.manager) {
    const path = merged.launch, digest = merged["launch-sha256"];
    if ((changed.includes("launch") || changed.includes("launch-sha256")) && typeof path === "string" && typeof digest === "string") {
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new CommandFailure("refused", "USAGE_INVALID", "an owned manager launch requires an absolute private spec and its full SHA-256");
      protectedCredentialReference(path);
      const bytes = readLocalRecordSource(path, 256 * 1024, true);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== digest) throw new CommandFailure("refused", "CONFLICT", "the owned manager launch spec is absent or changed from its declared digest; no agent launch was selected", {
        target: { space, name: row.name },
        remedy: "To keep the saved launch settings, rerun the same command and omit both `--launch` and `--launch-sha256`. To apply the override, verify the launch file and rerun with its matching SHA-256 in `--launch-sha256`.",
        selfContained: true,
      });
    }
  }
  if (values["dry-run"]) return { requested, name: row.name, preset: preset.name, saved: null };
  if (launch.adapter === STACK_ADAPTER.manager) checkManagerStartRoster(merged.roster, { space, name: row.name }, false);
  const store = serviceDefinitionStore(space, addedDefinitionStep);
  let retired: string[] = [];
  store.commit(row.name, row, undefined, () => { retired = removeStoppedInstanceRecords(space, row.name); });
  removeServiceLogs(space, retired);
  store.commit(row.name, undefined, checked);
  return { requested, name: row.name, preset: preset.name, saved: { kind: "redefined", options: changed } };
}

/** Forget a definition this command saved from a preset's defaults when its first start was refused
 *  before any launch, with the stopped instance record that start allocated, so a refused start
 *  leaves nothing behind. False when anything else holds it now; it is then kept as it is. */
export function forgetRefusedPresetService(space: string, name: string): boolean {
  try {
    const store = serviceDefinitionStore(space, addedDefinitionStep), row = store.read(name);
    if (!row) return true;
    let retired: string[] = [];
    store.commit(name, row, undefined, () => { retired = removeStoppedInstanceRecords(space, name); });
    removeServiceLogs(space, retired);
    pruneEmptyServiceSpace(space);
    return store.read(name) === undefined;
  } catch { return false; }
}

/** Why `service install` refuses an adapter service. A Cotal-written unit replaces itself with one
 *  direct process, and an adapter's start and stop, such as the manager's native stop request, need
 *  their own handoff under the unit, which the unit entry does not do yet. The remedy names a
 *  platform-appropriate way to run the service. `command` is `manager` when the person
 *  typed the manager's own command. */
export function adapterInstallRefusal(space: string, name: string, adapter: string, options: Readonly<Record<string, unknown>>, command: "manager" | undefined, target: Record<string, unknown>, values: ParsedArgs["values"]): CommandFailure {
  const declaration = resolveServiceAdapter(adapter, options, false).declaration;
  let entry = "cotal";
  try { entry = selfArgv().join(" "); } catch { /* the bare name stands for an unverified entry */ }
  const foreground = command === "manager" ? "manager start --foreground" : `service start ${name} --foreground`;
  return new CommandFailure("refused", "UNSUPPORTED", `${command === "manager" ? "cotal manager install" : `cotal service install ${name}`} is not supported yet: a Cotal-written unit runs only a direct-process service, and ${name} runs through the ${adapter} adapter, whose stop is ${declaration.stop === "native" ? "a native request" : "its own"}; nothing was installed or allocated`, {
    target,
    remedy: values["dry-run"] ? serviceListStep(values, space) : process.platform === "win32" && command === "manager"
      ? `for a local space, run ${codeSpan(`cotal up${targetWords({ space })}`)} from the folder that hosts it. The local stack runs the Manager`
      : declaration.capabilities.foreground
      ? `run it from your own systemd user unit with ExecStart=${entry} ${foreground} --space ${space} and KillMode=mixed${command === "manager" ? ", or keep an existing unit on `cotal supervise` for now" : ""}`
      : `start it with ${codeSpan(`cotal service start ${shellWord(name)}${targetWords({ space })}`)}`,
  });
}
