import { statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { catalogChoiceRefusal, connectorServers, readModelCatalog, rejectionText, spawnEnvAllow } from "@cotal-ai/core";
import type { CommandInput, CotalConfig, FixedOptions, LaunchChoice, LaunchModes, LaunchOpts, LaunchSeat, ModelCatalog } from "@cotal-ai/core";
import { chatNode, ChatNodeRefused, desktopAppCopy, openFolderWriterGap, preferredWindowsCodex, resolveOnPath, unreadDesktopApp, type DesktopApp } from "@cotal-ai/workspace";
import { resolveExecutionConnector, type ExecutionConnector } from "./execution-connector.js";
import type { Manager } from "./manager.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerConfig } from "./manager-config.js";

/** The opt-in launch fields a seat keeps, each present only when asked, so a launch without them is
 *  built and recorded as before and every relaunch of the seat asks as its spawn did. Fixed options
 *  are kept as named, and absent when none were named. */
export function optInLaunchFields(launch: { askPermissions?: boolean; reasoningEvents?: boolean; fixedOptions?: FixedOptions }): { askPermissions?: true; reasoningEvents?: true; fixedOptions?: FixedOptions } {
  return {
    ...(launch.askPermissions ? { askPermissions: true } : {}),
    ...(launch.reasoningEvents ? { reasoningEvents: true } : {}),
    ...(launch.fixedOptions && Object.keys(launch.fixedOptions).length ? { fixedOptions: launch.fixedOptions } : {}),
  };
}

/** The fixed options a launch this Manager builds hands its seat, from the Manager's own launch record
 *  (SPEC 13.22 Settings). Absent when none were named, and the seat then keeps every widening setting
 *  as launched. */
export function launchFixedOptions(launch: { fixedOptions?: FixedOptions }): { fixedOptions?: FixedOptions } {
  return launch.fixedOptions && Object.keys(launch.fixedOptions).length ? { fixedOptions: launch.fixedOptions } : {};
}

/** What tells a program from the one that takes its place at the same path, as after an update of the app it is in. */
const fileKey = (path: string): readonly unknown[] => {
  try { const file = statSync(path, { throwIfNoEntry: false }); return [path, file?.ino, file?.size, file?.mtimeMs]; }
  catch { return [path]; }
};

/** The harness files and spawn.env names a catalog was read with, so a kept catalog serves only a
 *  launch that would read the same one. */
const catalogKey = (binaries: Readonly<Record<string, string>> | undefined, envAllow: readonly string[] | undefined, path: string | undefined): string =>
  JSON.stringify([Object.entries(binaries ?? {}).map(([bin, file]) => [bin, ...fileKey(file)]), envAllow ?? [], path ?? null]);

function recordedOnPath(bin: string, recorded: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!recorded || (!recorded.includes("/") && !recorded.includes("\\")) || resolveOnPath(recorded, env) !== recorded)
    return false;
  if (bin.includes("/") || bin.includes("\\")) return resolveOnPath(bin, env) === recorded;
  const pathValue = env.PATH ?? Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  return pathValue.split(delimiter).some((dir) => Boolean(dir) && resolveOnPath(resolve(dir, bin), env) === recorded);
}

/** One connector's declared harness binaries resolved on PATH now, keeping any pinned paths while
 *  they still exist and resolve on PATH, and refusing rather than silently switching executables if a
 *  pinned path disappears or leaves PATH. When a pinned binary is gone, one fresh PATH lookup checks
 *  whether another copy is now on PATH so the refusal can tell the operator to restart this manager
 *  instead of restoring a missing program. The refusal sentence is built only here, so boot, status
 *  and launch checks never word it apart. `notInstalled` is set when every reason is a program no
 *  copy of which is on PATH, so a reader can tell that case apart without matching the sentence.
 *
 *  `pins` are the paths to record for the next look. Two kinds of program are looked up each time instead:
 *  the Codex that Cotal recorded on Windows, and the one inside a maker's desktop app, which replaces it
 *  with each update. That one serves only where the command is not on PATH and none was recorded, and only
 *  the connector that comes from `pkg`, Cotal's own package ({@link desktopAppCopy}). */
export function resolveHarness(
  name: string,
  requires: readonly string[],
  recorded?: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv = process.env,
  pkg?: string,
): { binaries: Record<string, string>; pins: Record<string, string>; reason?: string; notInstalled?: true } {
  const binaries: Record<string, string> = {};
  const pins: Record<string, string> = {};
  const missing: string[] = [];
  const unpinned: string[] = [];
  const moved: string[] = [];
  const unread: string[] = [];
  for (const bin of requires) {
    const codex = name === "codex" && bin === "codex" ? preferredWindowsCodex(env) : undefined;
    if (codex) {
      const selected = resolveOnPath(codex, env);
      if (selected) binaries[bin] = selected;
      else missing.push(codex);
      continue;
    }
    const pinned = recorded?.[bin];
    if (pinned !== undefined) {
      if (recordedOnPath(bin, pinned, env)) {
        binaries[bin] = pins[bin] = pinned;
      } else {
        const current = resolveOnPath(bin, env);
        if (current)
          moved.push(`${name} harness needs pinned ${bin} (${pinned}) on PATH - found ${current} instead (restart this Manager to use it)`);
        else unpinned.push(`${bin} (${pinned})`);
      }
      continue;
    }
    const path = resolveOnPath(bin, env);
    if (path) {
      binaries[bin] = pins[bin] = path;
      continue;
    }
    const { desktop, executable, unread: why } = desktopAppCopy({ name, pkg }, bin, env);
    if (executable) binaries[bin] = executable;
    else missing.push(bin);
    if (desktop && why) unread.push(unreadDesktopApp(desktop, why));
  }
  const reasons = [
    ...moved,
    ...(unpinned.length ? [`${name} harness needs pinned ${unpinned.join(", ")} on PATH - not found (no fallback to another copy on PATH)`] : []),
    ...(missing.length ? [`${name} harness needs ${missing.join(", ")} on PATH - not found`] : []),
    ...unread,
  ];
  if (!reasons.length) return { binaries, pins };
  return { binaries: {}, pins: {}, reason: reasons.join("; "), ...(moved.length || unread.length ? {} : { notInstalled: true as const }) };
}

/** The program inside a desktop app that a launch runs. */
export interface AppCopy { readonly desktop: DesktopApp; readonly executable: string }

/** What a failed start says first when `copy`, which it ran, is gone by then. Only that much is known, so it doesn't say that this is
 *  why the start failed. Nothing starts the agent a second time by itself. */
export function goneAppCopy(copy: AppCopy | undefined): string {
  if (copy === undefined) return "";
  try { if (statSync(copy.executable, { throwIfNoEntry: false })) return ""; }
  catch { return ""; }
  const { app, brings } = copy.desktop;
  return `The copy of ${brings} that this start used is no longer there. ${app}'s app replaces its copy when it updates. Start the agent again. `;
}

/** What {@link HarnessResolution} reads from the Manager. Every entry is read at use, so a field the Manager
 *  assigns after construction is always current, and a Manager method a test replaces is the one that runs. */
export interface HarnessResolutionDeps {
  installedExtensions: () => Manager["installedExtensions"];
}

/** Builds the {@link HarnessResolutionDeps} for a Manager. It reads Manager members by name at each use, so a
 *  field the Manager assigns later is current and a member a test replaces on the instance is the one that runs. */
export function harnessResolutionDeps(m: Manager): HarnessResolutionDeps {
  return {
    installedExtensions: () => m["installedExtensions"],
  };
}

/** Resolving a connector by name and the host fields, harness binaries and capability and events refusals a launch carries. */
export class HarnessResolution {
  /** Each connector's last catalog read, or the read in flight, with the harness files and spawn.env
   *  names it ran with. A spawn
   *  that chooses a variant or modes checks against it rather than running the harness again. */
  private readonly catalogs = new Map<string, { harness: string; read: Promise<ModelCatalog>; pending: boolean }>();

  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: HarnessResolutionDeps, private readonly parts: Pick<ManagerParts, "connectorInventory">) {}

  // The Manager members these bodies read, under their Manager names. Each reads through its dep at
  // use, so a field the Manager assigns later is current and a method a test replaces on the Manager
  // is the one that runs.
  private get installedExtensions() { return this.deps.installedExtensions(); }

  resolveConnector(name: string, localLaunch = false): Promise<ExecutionConnector> {
    return resolveExecutionConnector(name, this.installedExtensions, this.config.expectedConnectorGeneration, localLaunch);
  }

  /** Whose start {@link Connector.launchUnavailable} is asked about, with the life that goes on, if one does. */
  launchSeat(name: string, lifecycleUid?: string): LaunchSeat { return { root: this.config.workspaceRoot, space: this.config.space, name, ...(lifecycleUid ? { lifecycleUid } : {}) }; }

  /** The harness binaries a managed launch runs, or the refusal naming what is missing. Spawn, resume,
   *  command listing and the model catalog refresh the named connector row first and read its outcome
   *  here, so each path checks once. A connector registered after boot has no inventory row and is
   *  checked on PATH now. One that can't run on this system is looked for as its row would be, for a
   *  runtime that starts the agent on another computer (`elsewhere`): that one's system is not known here.
   *  `appCopy` is set when the program is the one inside a desktop app, for {@link goneAppCopy}. */
  launchHarness(connector: ExecutionConnector, elsewhere = false): { binaries?: Readonly<Record<string, string>>; path?: string; appCopy?: AppCopy } | { refusal: string; notInstalled?: true } {
    const inventory = this.parts.connectorInventory;
    const delegated = elsewhere && inventory.isUnmanaged(connector.name);
    const row = delegated ? undefined : inventory.connectorStatuses.find((status) => status.agent === connector.name);
    if (row?.state === "unavailable")
      return { refusal: row.reason ?? `${connector.name} harness is unavailable`, ...(inventory.isNotInstalled(connector.name) ? { notInstalled: true as const } : {}) };
    // The PATH the row's programs were found on travels with them, from the same inventory read.
    const path = inventory.launchPath !== undefined ? { path: inventory.launchPath } : {};
    if (row) return { binaries: row.binaries, appCopy: inventory.appCopy(row), ...path };
    const requires = connector.requires ?? [];
    const { binaries, reason, notInstalled } = delegated ? inventory.findPrograms(connector.name, requires) : resolveHarness(connector.name, requires);
    if (reason) return { refusal: reason, ...(notInstalled ? { notInstalled } : {}) };
    return delegated ? { binaries, ...path } : {};
  }

  /** Drop any kept model catalog for a connector whose harness became unavailable. */
  forgetCatalog(name: string): void {
    this.catalogs.delete(name);
  }

  /** The launch fields the host supplies rather than the seat. Spawn and resume both take them from
   *  here, so a resumed seat launches under the same host policy, `eventsRequired` included, as the
   *  same seat spawned fresh. The caller passes the cotal config it judged the launch by, so the
   *  servers and env allowlist come from the contents its checks read. */
  hostLaunchFields(
    cotalConfig: CotalConfig,
    agent: string,
    shareTools: readonly string[] | undefined,
    harness: { binaries?: Readonly<Record<string, string>>; path?: string },
  ): Pick<LaunchOpts, "space" | "servers" | "mcpServers" | "mcpServersExclusive" | "envAllow" | "resolvedBinaries" | "resolvedPath" | "eventsRequired" | "eventPayloads" | "workspaceRoot" | "folderWriterGap" | "seatNode"> {
    return {
      space: this.config.space,
      servers: this.config.servers,
      // Declared overrides plus the connector's native default, unless this spawn explicitly
      // restricts sharing. An empty selection is deliberate isolation, not the default.
      mcpServers: connectorServers(cotalConfig, agent, shareTools),
      mcpServersExclusive: shareTools !== undefined,
      // The operator's spawn-env policy travels the same route: absent means no extras (the OS
      // allow-list + operator knobs + connector-declared inputs), present means those names too.
      // A connector never reads the config itself.
      envAllow: spawnEnvAllow(cotalConfig),
      resolvedBinaries: harness.binaries,
      ...(process.platform === "win32" && agent === "pi" ? {
        // A local Manager may still use the desktop app's replaceable Node; hosted Managers already use a retained copy.
        seatNode: () => {
          const entry = process.argv[1];
          try {
            return (entry ? chatNode(process.execPath, entry) : undefined) ?? process.execPath;
          } catch (error) {
            const cause = error instanceof ChatNodeRefused ? error.cause : error;
            throw new Error(`Cotal couldn't prepare a private copy of Node to run Pi: ${rejectionText(cause).replace(/\.$/, "")}. The agent wasn't started.`, { cause });
          }
        },
      } : {}),
      ...(harness.path !== undefined ? { resolvedPath: harness.path } : {}),
      eventsRequired: this.config.eventsRequired,
      ...(this.config.eventPayloadsWithheld ? { eventPayloads: false } : {}),
      // So a connector that keeps per-agent local state can root it at the workspace, not the
      // (possibly per-agent) launch cwd.
      workspaceRoot: this.config.workspaceRoot,
      folderWriterGap: openFolderWriterGap,
    };
  }

  /** The refusal for a launch choice the connector cannot honour. Spawn and resume both ask before
   *  a seat's launch is built, so a rule changed here holds on both paths. */
  capabilityRefusal(
    connector: ExecutionConnector,
    launch: { variant?: string; modes?: LaunchModes; prompt?: string; firstCommand?: CommandInput; exact: boolean; askPermissions?: boolean; reasoningEvents?: boolean; fixedOptions?: FixedOptions; events: boolean },
  ): string | undefined {
    if (launch.variant && !connector.supportsModelVariant)
      return `${connector.name} connector does not support model variants (variant)`;
    if (launch.modes !== undefined && !connector.supportsModes)
      return `${connector.name} connector does not support modes (modes)`;
    if (launch.prompt !== undefined && !connector.supportsPrompt)
      return `${connector.name} connector does not support an initial prompt (prompt)`;
    if (launch.askPermissions && !connector.supportsAskPermissions)
      return `${connector.name} connector does not support asking before tool use (askPermissions)`;
    if (launch.reasoningEvents && !connector.supportsReasoningEvents)
      return `${connector.name} connector does not support reasoning events (reasoningEvents)`;
    if (launch.reasoningEvents && !launch.events)
      return "reasoningEvents needs the event plane, and this launch has none (events: false)";
    const unenforced = Object.keys(launch.fixedOptions ?? {}).filter((id) => !connector.fixedOptions?.includes(id));
    if (unenforced.length)
      return `${connector.name} seats do not enforce fixed values for ${unenforced.join(", ")} (fixedOptions)${connector.fixedOptions?.length ? `; they enforce ${connector.fixedOptions.join(", ")}` : ""}`;
    if (launch.firstCommand && !connector.commands?.targets.includes(launch.firstCommand.target))
      return `${connector.name} seats run no ${launch.firstCommand.target}s, so a spawn cannot name one as their first command (firstCommand)`;
    if (launch.exact && (!connector.supportsSessionReopen || !connector.supportsSessionContinuation))
      return `${connector.name} connector does not support exact session continuity (continuity: exact)`;
    return undefined;
  }

  /** Read the connector's catalog from its harness now and keep it for spawn checks. A read that fails,
   *  is malformed or reports no catalog is not kept, so the next spawn reads again. `envAllow` is the
   *  spawn.env names a launch would receive, so the catalog lists the models a seat reaches. */
  readCatalog(connector: ExecutionConnector, binaries: Readonly<Record<string, string>> | undefined, envAllow: readonly string[] | undefined, refresh = false, join = false, path?: string): Promise<ModelCatalog> {
    const harness = catalogKey(binaries, envAllow, path);
    // With `join`, a read shares one in flight for the same files and names: models reads held for the
    // Manager's start wake together and each is bounded by its own budget. A held read also shares a
    // refresh in flight. Any other models read, and a refresh, runs its own. A probe that never settles
    // stays the kept entry until another read for this connector replaces it: until then, joining reads
    // share it and are refused when their budget is spent, and `catalogRefusal` waits on it too.
    const kept = this.catalogs.get(connector.name);
    if (join && !refresh && kept?.pending && kept.harness === harness) return kept.read;
    const read = readModelCatalog(connector, { refresh, resolvedBinaries: binaries, ...(path !== undefined ? { resolvedPath: path } : {}), ...(envAllow ? { envAllow } : {}) });
    const entry = { harness, read, pending: true };
    this.catalogs.set(connector.name, entry);
    const forget = () => { if (this.catalogs.get(connector.name)?.read === read) this.catalogs.delete(connector.name); };
    read.then((catalog) => { entry.pending = false; if (catalog.unavailable !== undefined) forget(); }, () => { entry.pending = false; forget(); });
    return read;
  }

  /** The refusal for a model the connector's catalog does not list, or a variant or modes it does not
   *  list for the launched model. It reads the kept catalog, and the harness only when none is kept
   *  for these files and names, or to resolve a model the catalog does not list as named. */
  catalogRefusal(connector: ExecutionConnector, binaries: Readonly<Record<string, string>> | undefined, envAllow: readonly string[] | undefined, choice: LaunchChoice, path?: string): Promise<string | undefined> {
    return catalogChoiceRefusal(connector, choice, () => {
      const kept = this.catalogs.get(connector.name);
      return kept?.harness === catalogKey(binaries, envAllow, path) ? kept.read : this.readCatalog(connector, binaries, envAllow, false, false, path);
    }, { resolvedBinaries: binaries, ...(envAllow ? { envAllow } : {}), ...(path ? { resolvedPath: path } : {}) });
  }

  /** The refusal for an event-plane choice the registration policy or the connector cannot meet.
   *  Spawn and resume both ask before a seat's launch is built, so a seat retained without the
   *  plane cannot come back on a space that now requires it. An absent choice arms supported planes. */
  eventsRefusal(connector: ExecutionConnector, events: boolean | undefined): string | undefined {
    if (this.config.eventsRequired && events === false)
      return `space "${this.config.space}" requires the event plane by registration policy; --no-events (events: false on the start op) is not allowed`;
    if ((this.config.eventsRequired || events === true) && !connector.eventChannel)
      return this.config.eventsRequired
        ? `space "${this.config.space}" requires the event plane by registration policy, but connector "${connector.name}" does not publish one`
        : `connector "${connector.name}" does not publish an AG-UI event plane; omit --events to launch it without one`;
    return undefined;
  }
}
