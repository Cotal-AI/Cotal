import { realpathSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import { globalConfigPath, oneLine, readCotalConfigFile, registry, rejectionText } from "@cotal-ai/core";
import type { Connector } from "@cotal-ai/core";
import { DESKTOP_APPS, extensionConnectors, extensionsManifestPath, installedProviderPackage, isReleaseExtension, loadExtensionsManifest, logicalExecutionEntry, OFFICIAL_CONNECTORS, unmanagedLimit } from "@cotal-ai/workspace";
import { prepareExecutionConnector } from "./execution-connector.js";
import { resolveHarness, type AppCopy } from "./harness-resolution.js";
import type { ManagerConnectorStatus } from "./manager-service-contract.js";
import type { ManagerParts } from "./manager-parts.js";

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

/** Why no Manager on this system can start the type, or undefined when one can. The background service and the window know these two
 *  sentences (`cannotRunHere` in bin/daemon/account-state.ts): there is nothing to install or to put right. */
export function unmanagedReason(name: string, on: Connector["unmanagedOn"], platform: NodeJS.Platform = process.platform): string | undefined {
  const limit = unmanagedLimit({ unmanagedOn: on }, platform);
  if (!limit) return undefined;
  return limit === "terminal" ? `on ${SYSTEMS[platform]}, ${name} agents run only in a terminal you start them in` : `Cotal can't run ${name} agents on ${SYSTEMS[platform]}`;
}

/** The hosted composition supplies only a PATH or a user-facing, host-owned diagnostic. `rest` is the same read, still going on: a login
 *  shell can need longer than a status may wait for it. */
export type ApplicationPathRead = { path: string } | { unavailableReason: string; rest?: Promise<ApplicationPathRead> };

const APPLICATION_PATH_UNREADABLE = "Could not read the account's application PATH. Check that the account's startup shell works, then try again.";
const APPLICATION_PATH_EMPTY = "The account returned no absolute application PATH entries. Check the account's PATH, then try again.";
const CLAUDE_WAKE_FAILED = "Claude wake channel setup failed:";

/** The construction facts the inventory reads. Every one is fixed once the Manager is built. */
export interface ConnectorInventorySettings {
  execution: "runtime" | "none";
  installedExtensions: boolean;
  machineSetupCommand?: string;
  expectedConnectorGeneration: string;
  /** Whether this Manager starts its agents on another computer, which this one's system says nothing about. Absent: it starts them here. */
  startsElsewhere?: () => boolean;
  /** Read only this OS account's application PATH. Once read, it is also the PATH a program found on it runs with; its other variables never are. */
  readApplicationPath?: () => Promise<ApplicationPathRead>;
  /** Aborted when the Manager begins to stop. */
  stopping?: AbortSignal;
}

/** The connector inventory taken at boot: which harnesses resolve on this host and the notes for those that do not.
 *  It owns the rows; other parts hold this object and read them at use. */
export class ConnectorInventory {
  /** Connector harness inventory. Available paths stay pinned while they still exist and resolve on
   *  PATH. Missing or removed rows are rechecked when launch, model lookup or status asks, without
   *  stopping unrelated Manager work, and a once-available connector never silently switches to a
   *  different executable path across flaps. The programs that are looked up each time have no pin
   *  ({@link resolveHarness}). */
  connectorStatuses: ManagerConnectorStatus[] = [];
  private connectorRequirements = new Map<string, { requires: readonly string[]; needsClaudeWake: boolean; unmanaged?: string; pkg?: string }>();
  private pinnedBinaries = new Map<string, Readonly<Record<string, string>>>();
  /** The unavailable rows whose current reason is only programs not found on a PATH that was read. */
  private readonly notInstalled = new Set<string>();
  private claudeWakeRecheck?: Promise<void>;
  private applicationPath?: string;
  private applicationPathFailure?: string;
  private pathRead?: Promise<void>;
  /** The slow login shell that is still being read. */
  private pathRest?: Promise<void>;
  /** The boot inventory's warnings, printed once start completes, so a refused start prints none. */
  bootNotes: string[] = [];

  constructor(
    private readonly settings: ConnectorInventorySettings,
    private readonly parts: Pick<ManagerParts, "harnessResolution" | "seatLaunch" | "servePlane">,
    /** The Manager's lifecycle admission, which a Claude wake recheck holds while it runs. */
    private readonly beginLifecycle: (resumeOperation: boolean) => (() => void) | undefined,
  ) {}

  /** Resolve every installed/registered connector's declared harness binaries before the manager
   * reports ready. A missing harness degrades only that connector, never unrelated lifecycle work:
   * boot continues, names it once start completes and records it on both manager status surfaces. */
  async inspectConnectorsAtBoot(): Promise<void> {
    this.bootNotes = [];
    this.pinnedBinaries.clear();
    this.notInstalled.clear();
    if (this.settings.execution === "none") { this.connectorStatuses = []; return; }
    await this.readApplicationPath();
    const rows: ManagerConnectorStatus[] = [];
    let declared: Array<{ name: string; requires: readonly string[]; eventPlane: boolean; prompts?: boolean; askPermissions?: boolean; reasoningEvents?: boolean; unmanagedOn?: Connector["unmanagedOn"]; pkg?: string }>;
    if (this.settings.installedExtensions) {
      try {
        declared = loadExtensionsManifest().extensions.flatMap((ext) => extensionConnectors(ext).map((connector) => ({ ...connector, pkg: ext.pkg })));
      } catch (error) {
        const reason = rejectionText(error);
        this.bootNotes.push(`! manager boot: connector inventory unavailable - ${reason}`);
        this.connectorStatuses = [{ agent: "(inventory)", state: "unavailable", binaries: {}, eventPlane: false, prompts: false, askPermissions: false, reasoningEvents: false, reason }];
        this.bootNotes.push("! manager: no agent application is available here, so a spawn without --on goes to another manager in this space");
        return;
      }
    } else {
      declared = registry.all<Connector>("connector").map((connector) => ({
        name: connector.name,
        requires: connector.requires ?? [],
        eventPlane: connector.eventChannel !== undefined,
        prompts: connector.prompts === true,
        askPermissions: connector.supportsAskPermissions === true,
        reasoningEvents: connector.supportsReasoningEvents === true,
        unmanagedOn: connector.unmanagedOn,
      }));
    }
    const elsewhere = this.settings.startsElsewhere?.() === true;
    this.connectorRequirements = new Map(declared.map(({ name, requires, unmanagedOn, pkg }) => [name, {
      requires, pkg, unmanaged: elsewhere ? undefined : unmanagedReason(name, unmanagedOn), needsClaudeWake: !!this.settings.machineSetupCommand && name === "claude" && pkg === OFFICIAL_CONNECTORS.claude,
    }]));
    for (const { name, requires, eventPlane, prompts = false, askPermissions = false, reasoningEvents = false } of declared) {
      const { binaries, pins, reason: missing, notInstalled } = this.resolveApplication(name, requires, undefined, this.applicationEnv());
      const reason = missing ?? (this.connectorRequirements.get(name)?.needsClaudeWake ? await this.prepareClaudeWake(binaries) : undefined);
      this.markNotInstalled(name, missing !== undefined && notInstalled);
      const facts = { binaries, eventPlane, prompts, askPermissions, reasoningEvents };
      if (reason) {
        rows.push({ agent: name, state: "unavailable", ...facts, reason });
        this.bootNotes.push(`! manager boot: connector ${name} unavailable - ${reason}`);
      } else {
        this.pinnedBinaries.set(name, pins);
        rows.push({ agent: name, state: "available", ...facts });
      }
    }
    this.connectorStatuses = rows.sort((a, b) => a.agent.localeCompare(b.agent));
    if (!this.parts.seatLaunch.classSpawnEnabled()) {
      const none = this.settings.installedExtensions && !declared.length ? `, because none is listed in ${extensionsManifestPath()}` : "";
      this.bootNotes.push(`! manager: no agent application is available here${none}, so a spawn without --on goes to another manager in this space`);
    }
  }

  private closeHost?: () => Promise<void>;

  /** A project or a spawn request must never select a shared process for other seats. */
  async startConfiguredHost(workspace: string, space: string, scope: { owner?: string } | undefined): Promise<void> {
    if (!this.settings.installedExtensions || this.settings.execution === 'none') return;
    const {connectors} = readCotalConfigFile(globalConfigPath());
    for (const [name, config] of Object.entries(connectors ?? {})) {
      const host = config.managerHost;
      if (host === undefined) continue;
      if (!host || typeof host.workspace !== 'string' || !isAbsolute(host.workspace) ||
          typeof host.space !== 'string' || !host.space.trim()) throw Error(`invalid ${name} managerHost scope`);
      if (host.workspace !== workspace || host.space !== space) continue;
      if (!scope) throw Error('managerHost requires a dedicated authenticated PTY Manager');
      if (this.closeHost) throw Error('only one connector host can own a Manager workspace');
      if (!host.settings || typeof host.settings !== 'object' || Array.isArray(host.settings) ||
          Object.keys(host).some(k => !['workspace', 'space', 'settings'].includes(k)))
        throw Error(`invalid ${name} managerHost settings`);
      const row = this.connectorStatuses.find(r => r.agent === name);
      if (row?.state !== 'available') throw Error(row?.reason ?? `no installed ${name} harness for managerHost`);
      const pkg = OFFICIAL_CONNECTORS[name];
      const ext = loadExtensionsManifest().extensions.find(e => e.pkg === pkg);
      if (!pkg || !ext || !isReleaseExtension(ext) || ext.version !== this.settings.expectedConnectorGeneration)
        throw Error(`managerHost requires a matching installed release of ${name}`);
      const connector = await this.parts.harnessResolution.resolveConnector(name);
      if (installedProviderPackage(connector) !== pkg || !connector.startManagerHost)
        throw Error(`installed ${name} does not provide managerHost`);
      this.closeHost = await connector.startManagerHost({workspace, space, owner: scope.owner, binaries: row.binaries, settings: host.settings});
    }
  }

  async stopConfiguredHost(): Promise<void> {
    const close = this.closeHost;
    this.closeHost = undefined;
    await close?.();
  }

  /** Install and verify the hosted Claude wake channel, or report the cause and remedy. */
  private async prepareClaudeWake(resolvedBinaries: Readonly<Record<string, string>>): Promise<string | undefined> {
    try {
      const cotal = [process.execPath, ...process.execArgv, logicalExecutionEntry() ?? realpathSync(process.argv[1]!)];
      const connector = await this.parts.harnessResolution.resolveConnector("claude");
      await prepareExecutionConnector(connector, this.settings.expectedConnectorGeneration, cotal, resolvedBinaries, this.launchPath);
    } catch (error) {
      const detail = oneLine(rejectionText(error).replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>").slice(0, 800)).replace(/[.!?]+$/, "");
      return `${CLAUDE_WAKE_FAILED} ${detail}. Correct the cause and run \`${this.settings.machineSetupCommand}\` on this computer`;
    }
  }

  private applicationEnv(): NodeJS.ProcessEnv {
    return this.applicationPath === undefined ? process.env : { ...process.env, PATH: this.applicationPath };
  }

  get applicationPathReadFailure(): string | undefined { return this.applicationPathFailure; }

  /** The PATH the last application read resolved programs on, so a program runs where it was found. Undefined with no reader or
   *  after a read that failed, since the value an earlier read left is not current. A read that is only late leaves that value standing
   *  until its shell has answered or was given up. */
  get launchPath(): string | undefined { return this.applicationPathFailure === undefined ? this.applicationPath : undefined; }

  /** The program of an available row that is inside a desktop app: the one that has no pin. On Windows a Codex without one is the one
   *  that Cotal recorded. */
  appCopy({ agent, binaries }: ManagerConnectorStatus): AppCopy | undefined {
    if (agent !== "claude" && (agent !== "codex" || process.platform === "win32")) return undefined;
    const pinned = this.pinnedBinaries.get(agent), executable = binaries[agent];
    return pinned && pinned[agent] === undefined && executable ? { desktop: DESKTOP_APPS[agent], executable } : undefined;
  }

  /** Whether `name`'s row is unavailable because of this computer's own system. A runtime that starts the agent on another one asks there. */
  isUnmanaged(name: string): boolean {
    return this.connectorRequirements.get(name)?.unmanaged !== undefined;
  }

  /** Whether `name`'s row is unavailable only because its programs are not on a PATH that was read. */
  isNotInstalled(name: string): boolean {
    return this.notInstalled.has(name);
  }

  private markNotInstalled(name: string, notInstalled: boolean | undefined): void {
    if (notInstalled) this.notInstalled.add(name);
    else this.notInstalled.delete(name);
  }

  private resolveApplication(name: string, requires: readonly string[], pinned: Readonly<Record<string, string>> | undefined, env: NodeJS.ProcessEnv): ReturnType<typeof resolveHarness> {
    const unmanaged = this.connectorRequirements.get(name)?.unmanaged;
    return unmanaged ? { binaries: {}, pins: {}, reason: unmanaged } : this.findPrograms(name, requires, pinned, env);
  }

  /** The programs a type needs, on the PATH the last application read gave. */
  findPrograms(name: string, requires: readonly string[], pinned?: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv = this.applicationEnv()): ReturnType<typeof resolveHarness> {
    const result = resolveHarness(name, requires, pinned, env, this.connectorRequirements.get(name)?.pkg);
    if (!result.reason || !this.applicationPathFailure) return result;
    // Setup and the terminal's hidden-app hint still read the original harness reason. A PATH that
    // could not be read is no evidence the program is absent.
    return { ...result, notInstalled: undefined, reason: `${result.reason}; ${this.applicationPathFailure}` };
  }

  /** Share a read in flight, but do not freeze a successful PATH for the Manager's lifetime. */
  private readApplicationPath(): Promise<void> | undefined {
    const read = this.settings.readApplicationPath;
    if (!read) return undefined;
    return this.pathRead ??= Promise.resolve().then(read).then(result => {
      const rest = "rest" in result ? result.rest : undefined;
      // A read that is only late takes nothing away from the last one that ended well.
      if (!rest || this.launchPath === undefined) this.takeApplicationPath(result);
      if (rest) this.pathRest ??= rest.catch(() => ({ unavailableReason: APPLICATION_PATH_UNREADABLE }))
        .then(whole => { this.takeApplicationPath(whole); void this.recheckConnectors(); })
        .catch(error => console.error(`! manager: the look after a slow login shell failed: ${rejectionText(error)}`))
        .finally(() => { this.pathRest = undefined; });
    }, () => { this.applicationPathFailure = APPLICATION_PATH_UNREADABLE; }).finally(() => { this.pathRead = undefined; });
  }

  private takeApplicationPath(result: ApplicationPathRead): void {
    if ("unavailableReason" in result) {
      this.applicationPathFailure = result.unavailableReason;
      return;
    }
    const entries = result.path.split(delimiter).filter(isAbsolute);
    if (!entries.length) {
      this.applicationPathFailure = APPLICATION_PATH_EMPTY;
      return;
    }
    // The retained service PATH remains authoritative even if the login profile changes.
    const key = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
    const servicePath = process.env.PATH ?? (process.platform === "win32" ? process.env.Path : undefined) ?? "";
    const serviceEntries = servicePath.split(delimiter).filter(isAbsolute);
    const seen = new Set<string>();
    this.applicationPath = [...serviceEntries, ...entries].filter(dir => !seen.has(key(dir)) && !!seen.add(key(dir))).join(delimiter);
    this.applicationPathFailure = undefined;
  }

  /** What runs a program of `name` waits for a slow login shell only where it has to: before its first answer, or when a program isn't found
   *  yet. A stop waits for the starts under way, so it ends this wait. */
  private slowShell(name: string): Promise<void> | undefined {
    const requirements = this.connectorRequirements.get(name);
    if (!this.pathRest || !requirements || requirements.unmanaged) return undefined;
    const rest = this.pathRest, { stopping } = this.settings;
    if (this.launchPath !== undefined && this.findPrograms(name, requirements.requires).reason === undefined) return undefined;
    if (!stopping) return rest;
    return new Promise(resolve => {
      const done = () => { stopping.removeEventListener("abort", done); resolve(); };
      stopping.addEventListener("abort", done);
      if (stopping.aborted) done();
      void rest.then(done);
    });
  }

  /** Recheck on explicit status and launch. Synchronous internal views use the last PATH snapshot. */
  refreshConnectors(name?: string, setupClaude = false, freshPath = setupClaude): Promise<void> | undefined {
    const read = freshPath ? this.readApplicationPath() : undefined;
    if (!read) return this.recheckConnectors(name, setupClaude);
    return read.then(() => setupClaude && name !== undefined ? this.slowShell(name) : undefined).then(() => this.recheckConnectors(name, setupClaude));
  }

  /** Available pins are not replaced merely because a different copy appeared on PATH. */
  private recheckConnectors(name?: string, setupClaude = false): Promise<void> | undefined {
    const wasEnabled = this.parts.seatLaunch.classSpawnEnabled();
    const env = this.applicationEnv();
    let pending: Promise<void> | undefined;
    for (const row of this.connectorStatuses) {
      if (name !== undefined && row.agent !== name) continue;
      const requirements = this.connectorRequirements.get(row.agent);
      if (row.state === "available") {
        const pinned = this.pinnedBinaries.get(row.agent) ?? { ...row.binaries };
        this.pinnedBinaries.set(row.agent, pinned);
        const requires = requirements?.requires ?? Object.keys(row.binaries);
        const { binaries, pins, reason, notInstalled } = this.resolveApplication(row.agent, requires, pinned, env);
        // The Claude app's copy can be another one than at the last look. No wake setup runs for it: that setup writes one user MCP
        // entry into this account's Claude Code settings, which every copy reads, and leaves an entry that is there as it is
        // (`claudeSetupProvider` in extensions/connector-claude-code/src/setup.ts). It ran before the row became available.
        if (!reason) this.pinnedBinaries.set(row.agent, pins);
        row.binaries = binaries;
        if (reason) {
          row.state = "unavailable";
          row.reason = reason;
          this.markNotInstalled(row.agent, notInstalled);
          this.parts.harnessResolution.forgetCatalog(row.agent);
        }
        continue;
      }
      if (!requirements) continue;
      if (requirements.needsClaudeWake && this.claudeWakeRecheck) {
        if (setupClaude) pending = this.claudeWakeRecheck;
        continue;
      }
      const pinned = this.pinnedBinaries.get(row.agent);
      const { binaries, pins, reason, notInstalled } = this.resolveApplication(row.agent, requirements.requires, pinned, env);
      this.markNotInstalled(row.agent, reason !== undefined && notInstalled);
      if (reason) {
        row.binaries = binaries;
        row.reason = reason;
      } else if (requirements.needsClaudeWake) {
        const release = setupClaude ? this.beginLifecycle(true) : undefined;
        if (!release) continue;
        const progress = "Claude Code was found. Wake setup is running.";
        // Preserve the last actionable failure while retrying, rather than briefly hiding it.
        row.reason = row.reason?.startsWith(CLAUDE_WAKE_FAILED) ? `${row.reason}. Wake setup is retrying.` : progress;
        pending = this.claudeWakeRecheck = this.prepareClaudeWake(binaries).then((failure) => {
          const rechecked = this.resolveApplication(row.agent, requirements.requires, pins, this.applicationEnv());
          row.binaries = rechecked.binaries;
          if (failure || rechecked.reason) {
            row.reason = failure ?? rechecked.reason;
            this.markNotInstalled(row.agent, !failure && rechecked.notInstalled);
            return;
          }
          const alreadyEnabled = this.parts.seatLaunch.classSpawnEnabled();
          this.pinnedBinaries.set(row.agent, rechecked.pins);
          row.state = "available";
          delete row.reason;
          if (!alreadyEnabled) this.parts.servePlane.syncClassSpawn();
        }).finally(() => { this.claudeWakeRecheck = undefined; release(); });
        void pending.catch((error) => console.error(`! manager: Claude recheck failed: ${rejectionText(error)}`));
      } else {
        this.pinnedBinaries.set(row.agent, pins);
        row.binaries = binaries;
        row.state = "available";
        delete row.reason;
      }
    }
    if (wasEnabled !== this.parts.seatLaunch.classSpawnEnabled()) this.parts.servePlane.syncClassSpawn();
    return pending;
  }
}

/** The connector rows a status read serves, copied so a reader cannot change the inventory. A row's
 *  `prompts` is the connector's declaration on every mesh mode, since a session serves its `agent`
 *  endpoint on each (SPEC 13.21). */
export function servedConnectorStatuses(rows: readonly ManagerConnectorStatus[]): ManagerConnectorStatus[] {
  return rows.map((row) => ({ ...row, binaries: { ...row.binaries } }));
}
