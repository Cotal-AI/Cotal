import { existsSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import { globalConfigPath, oneLine, readCotalConfigFile, registry, rejectionText } from "@cotal-ai/core";
import type { Connector } from "@cotal-ai/core";
import { extensionConnectors, installedProviderPackage, isReleaseExtension, loadExtensionsManifest, logicalExecutionEntry, OFFICIAL_CONNECTORS, type AgentProgram } from "@cotal-ai/workspace";
import { prepareExecutionConnector } from "./execution-connector.js";
import { resolveHarness } from "./harness-resolution.js";
import type { ManagerConnectorStatus } from "./manager-service-contract.js";
import type { ManagerParts } from "./manager-parts.js";
import { bearerEntryArgv } from "./preserved-resume.js";

type FoundPrograms = ReturnType<typeof resolveHarness>;

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

/** Why no Manager on this system can start the type, or undefined when one can. */
function unmanagedReason(name: string, on: Connector["unmanagedOn"]): string | undefined {
  const { platform } = process, limit = platform === "win32" || platform === "darwin" || platform === "linux" ? on?.[platform] : undefined;
  if (!limit) return undefined;
  return limit === "terminal" ? `on ${SYSTEMS[platform]}, ${name} agents run only in a terminal you start them in` : `Cotal can't run ${name} agents on ${SYSTEMS[platform]}`;
}

/** The hosted composition supplies only a PATH or a user-facing, host-owned diagnostic. */
export type ApplicationPathRead = { path: string } | { unavailableReason: string };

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
}

/** The connector inventory taken at boot: which harnesses resolve on this host and the notes for those that do not.
 *  It owns the rows; other parts hold this object and read them at use. */
export class ConnectorInventory {
  /** Connector harness inventory. Available paths stay pinned while they still exist and resolve on
   *  PATH. Missing or removed rows are rechecked when launch, model lookup or status asks, without
   *  stopping unrelated Manager work, and a once-available connector never silently switches to a
   *  different executable path across flaps. A program from its maker's desktop app is held to that
   *  app instead of its path ({@link resolveHarness}). */
  connectorStatuses: ManagerConnectorStatus[] = [];
  private connectorRequirements = new Map<string, { requires: readonly string[]; needsClaudeWake: boolean; unmanaged?: string; pkg?: string }>();
  private pinnedPrograms = new Map<string, Readonly<Record<string, AgentProgram>>>();
  /** The unavailable rows whose current reason is only programs not found on a PATH that was read. */
  private readonly notInstalled = new Set<string>();
  private claudeWakeRecheck?: Promise<void>;
  private applicationPath?: string;
  private applicationPathFailure?: string;
  private pathRead?: Promise<void>;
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
    this.pinnedPrograms.clear();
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
        pkg: installedProviderPackage(connector),
      }));
    }
    const elsewhere = this.settings.startsElsewhere?.() === true;
    this.connectorRequirements = new Map(declared.map(({ name, requires, unmanagedOn, pkg }) => [name, {
      requires, unmanaged: elsewhere ? undefined : unmanagedReason(name, unmanagedOn), needsClaudeWake: this.settings.installedExtensions && !!this.settings.machineSetupCommand && name === "claude" && pkg === OFFICIAL_CONNECTORS.claude, pkg,
    }]));
    for (const { name, requires, eventPlane, prompts = false, askPermissions = false, reasoningEvents = false } of declared) {
      const found = this.resolveApplication(name, requires, undefined, this.applicationEnv()), { binaries, reason: missing, notInstalled } = found;
      const reason = missing ?? (this.connectorRequirements.get(name)?.needsClaudeWake ? await this.prepareClaudeWake(found) : undefined);
      this.markNotInstalled(name, missing !== undefined && notInstalled);
      const facts = { binaries, eventPlane, prompts, askPermissions, reasoningEvents };
      if (reason) {
        rows.push({ agent: name, state: "unavailable", ...facts, reason });
        this.bootNotes.push(`! manager boot: connector ${name} unavailable - ${reason}`);
      } else {
        this.pin(name, found);
        rows.push({ agent: name, state: "available", ...facts });
      }
    }
    this.connectorStatuses = rows.sort((a, b) => a.agent.localeCompare(b.agent));
    if (!this.parts.seatLaunch.classSpawnEnabled())
      this.bootNotes.push("! manager: no agent application is available here, so a spawn without --on goes to another manager in this space");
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

  /** Install and verify the hosted Claude wake channel, or report the cause and remedy. A setup proves only the program it ran.
   *  When Claude's app replaced its copy meanwhile, the row stays unavailable and the next look sets up the current one. */
  private async prepareClaudeWake({ programs, binaries }: FoundPrograms): Promise<string | undefined> {
    try {
      const cotal = bearerEntryArgv();
      cotal[cotal.length - 1] = logicalExecutionEntry() ?? cotal.at(-1)!;
      const connector = await this.parts.harnessResolution.resolveConnector("claude");
      await prepareExecutionConnector(connector, this.settings.expectedConnectorGeneration, cotal, binaries, this.launchPath);
    } catch (error) {
      const detail = oneLine(rejectionText(error).replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>").slice(0, 800)).replace(/[.!?]+$/, "");
      return `${CLAUDE_WAKE_FAILED} ${detail}. Correct the cause and run \`${this.settings.machineSetupCommand}\` on this computer`;
    }
    if (programs.claude?.desktopApp && this.resolveApplication("claude", ["claude"], programs, this.applicationEnv()).binaries.claude !== binaries.claude)
      return `${CLAUDE_WAKE_FAILED} the Claude app's Claude Code changed during the setup. Check again to set up the current one`;
    return undefined;
  }

  /** Hold a connector to the programs just found. The Codex that Cotal recorded on Windows is read from its record each time. */
  private pin(name: string, { programs, selectedCodex }: FoundPrograms): void {
    const { codex, ...others } = programs;
    this.pinnedPrograms.set(name, selectedCodex ? others : programs);
  }

  /** What the error of a failed start says when the desktop app took the program away meanwhile, as an update of the app does.
   *  Nothing starts the agent a second time by itself. */
  replacedProgram(name: string): string | undefined {
    const gone = Object.values(this.pinnedPrograms.get(name) ?? {}).find(({ executable, desktopApp }) => desktopApp && !existsSync(executable));
    return gone && `The ${gone.desktopApp} app replaced its program for ${name} agents during this start. The next start uses the new one.`;
  }

  private applicationEnv(): NodeJS.ProcessEnv {
    return this.applicationPath === undefined ? process.env : { ...process.env, PATH: this.applicationPath };
  }

  get applicationPathReadFailure(): string | undefined { return this.applicationPathFailure; }

  /** The PATH the last application read resolved programs on, so a program runs where it was found. Undefined with no reader or
   *  after a read that failed, since the value an earlier read left is not current. */
  get launchPath(): string | undefined { return this.applicationPathFailure === undefined ? this.applicationPath : undefined; }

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

  private resolveApplication(name: string, requires: readonly string[], pinned: Readonly<Record<string, AgentProgram>> | undefined, env: NodeJS.ProcessEnv): FoundPrograms {
    const { unmanaged, pkg } = this.connectorRequirements.get(name) ?? {};
    if (unmanaged) return { programs: {}, binaries: {}, reason: unmanaged };
    const result = resolveHarness(name, requires, pinned, env, pkg);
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
    }, () => { this.applicationPathFailure = APPLICATION_PATH_UNREADABLE; }).finally(() => { this.pathRead = undefined; });
  }

  /** Recheck on explicit status and launch. Synchronous internal views use the last PATH snapshot. */
  refreshConnectors(name?: string, setupClaude = false, freshPath = setupClaude): Promise<void> | undefined {
    const read = freshPath ? this.readApplicationPath() : undefined;
    return read ? read.then(() => this.recheckConnectors(name, setupClaude)) : this.recheckConnectors(name, setupClaude);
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
        const pinned = this.pinnedPrograms.get(row.agent) ?? Object.fromEntries(Object.entries(row.binaries).map(([bin, executable]) => [bin, { executable }]));
        this.pinnedPrograms.set(row.agent, pinned);
        const requires = requirements?.requires ?? Object.keys(row.binaries);
        const found = this.resolveApplication(row.agent, requires, pinned, env), { binaries, reason, notInstalled } = found;
        if (!reason) this.pin(row.agent, found);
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
      const pinned = this.pinnedPrograms.get(row.agent);
      const found = this.resolveApplication(row.agent, requirements.requires, pinned, env), { binaries, reason, notInstalled } = found;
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
        pending = this.claudeWakeRecheck = this.prepareClaudeWake(found).then((failure) => {
          const rechecked = this.resolveApplication(row.agent, requirements.requires, pinned ?? found.programs, this.applicationEnv());
          row.binaries = rechecked.binaries;
          if (failure || rechecked.reason) {
            row.reason = failure ?? rechecked.reason;
            this.markNotInstalled(row.agent, !failure && rechecked.notInstalled);
            return;
          }
          const alreadyEnabled = this.parts.seatLaunch.classSpawnEnabled();
          this.pin(row.agent, rechecked);
          row.state = "available";
          delete row.reason;
          if (!alreadyEnabled) this.parts.servePlane.syncClassSpawn();
        }).finally(() => { this.claudeWakeRecheck = undefined; release(); });
        void pending.catch((error) => console.error(`! manager: Claude recheck failed: ${rejectionText(error)}`));
      } else {
        this.pin(row.agent, found);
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
