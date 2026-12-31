import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { discardLaunchArtifacts, SpawnRefused, rejectionText, type AgentHandle, type LaunchSpec, type RuntimeReference } from "@cotal-ai/core";
import { MAX_SOCKET_PATH, seatId, socketPath, type SeatHandle, type SeatRecord } from "@cotal-ai/seat";
import type { EndingLaunch } from "../seat-ending.js";
import { CustodialPtyRuntime, custodyRoot } from "./custodial-pty.js";
import type { CustodialRuntime, RuntimeReapEvidence } from "./index.js";
import type { LegacyPtyRuntime } from "./pty.js";
import type { ScopedLaunchSpec } from "./work-scope.js";

/** Why a seat on the hosted runtime starts in the Manager's own process, which ends it when the
 *  Manager stops. A seat with no reason in its spawn is held by a custodian of its own. */
export type NotCarried = "no-user-service-manager" | "headless" | "once" | "socket-path-too-long";

/** The `systemd-run` and environment that start a scope of this user's service manager, or why there
 *  is none. Read once per Manager: a user manager that appears later is used from the next start. */
type ScopeRunner = { runner: string; env: Readonly<Record<string, string>> } | undefined;

/** Where distributions install systemd's user tools, in the order they are tried. */
const SYSTEMD_DIRS = ["/usr/bin", "/bin"];

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function userScopeRunner(env: NodeJS.ProcessEnv): ScopeRunner {
  const runtime = env.XDG_RUNTIME_DIR;
  if (process.platform !== "linux" || !runtime) return undefined;
  const bus = env.DBUS_SESSION_BUS_ADDRESS;
  if (!bus && !["bus", "systemd/private"].some((socket) => {
    try { return statSync(join(runtime, socket)).isSocket(); }
    catch { return false; }
  })) return undefined;
  // Fixed locations, never a PATH or environment lookup: the program that places every seat's
  // custodian must not be chosen by whatever started this Manager.
  const runner = SYSTEMD_DIRS.map((dir) => join(dir, "systemd-run")).find(isExecutableFile);
  const systemctl = SYSTEMD_DIRS.map((dir) => join(dir, "systemctl")).find(isExecutableFile);
  if (!runner || !systemctl) return undefined;
  const answer = spawnSync(systemctl, ["--user", "show", "--property=Version", "--value"], { env, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000 });
  if (answer.status !== 0 || !answer.stdout.trim()) return undefined;
  return { runner, env: { XDG_RUNTIME_DIR: runtime, ...(bus ? { DBUS_SESSION_BUS_ADDRESS: bus } : {}) } };
}

/** Characters a systemd unit name may hold (systemd.unit(5)), and its length limit. */
const UNIT_NAME_CHARS = /^[A-Za-z0-9:_.\\-]+$/;
const UNIT_NAME_MAX = 255;
/** A lifecycle uid, as core mints it. */
const LIFECYCLE_TOKEN = /^[a-z0-9]{26,32}$/;

/** The scope unit of one seat: `cotal-seat-<lifecycle>-<seat id>.scope`. Nothing is escaped, so a part
 *  that does not already fit systemd's unit-name rules is refused rather than rewritten. */
function scopeUnitName(lifecycleUid: string, id: string): string {
  const name = `cotal-seat-${lifecycleUid}-${id}.scope`;
  if (!LIFECYCLE_TOKEN.test(lifecycleUid) || !UNIT_NAME_CHARS.test(lifecycleUid) || !UNIT_NAME_CHARS.test(id) || name.length > UNIT_NAME_MAX)
    throw new SpawnRefused("A seat's lifecycle and custody id must both be valid in a systemd unit name.");
  return name;
}

/**
 * The pty runtime of a Manager the machine daemon runs as a service unit of its own (Linux). Each
 * terminal seat is started under a custodian in a systemd user scope of its own, outside the Manager's
 * unit, so the Manager's own stop releases it and the next Manager of the same instance adopts it. Its
 * custodian holds a released seat with no time bound until then; a Manager that ends without a release
 * leaves its seats to the custodian's unattended clock.
 *
 * A seat this runtime cannot hold that way starts in the Manager's process, as the built-in pty
 * runtime starts every seat, and its handle has no `release`, so a stop ends it as before:
 *  - no user service manager answers;
 *  - a headless launch, which has no terminal for a custodian to hold;
 *  - a launch whose custodian socket path would be longer than a Unix socket path can be;
 *  - a once launch, whose startup outcome only the in-process runtime reports; the Manager starts it
 *    through {@link HostedPtyRuntime.spawnInProcess}, since a spec does not say it is one.
 * A user manager that answers and then fails to start the scope fails that spawn; the seat is not
 * started in-process instead.
 */
export class HostedPtyRuntime implements CustodialRuntime {
  readonly kind = "pty" as const;
  readonly streamsTerminal = true;
  readonly supportsRelease = true;
  readonly sleepPolicy = "stop" as const;
  private readonly custodial: CustodialPtyRuntime;
  private readonly root = custodyRoot();
  private readonly scope: ScopeRunner;
  private readonly counts = new Map<NotCarried, number>();

  constructor(
    private readonly inProcess: Pick<LegacyPtyRuntime, "spawn" | "closeWorkScope" | "workScopes" | "workScope">,
    assignment: { space: string; managerInstanceId: string },
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.custodial = new CustodialPtyRuntime(this.root, assignment);
    this.scope = userScopeRunner(env);
  }

  get workScope(): LegacyPtyRuntime["workScope"] { return this.inProcess.workScope; }
  closeWorkScope(reference: RuntimeReference): Promise<void> { return this.inProcess.closeWorkScope(reference); }

  /** How many seats this runtime started in-process, by reason. */
  notCarried(): ReadonlyMap<NotCarried, number> {
    return this.counts;
  }

  reserve(): RuntimeReference {
    return { kind: this.kind, id: seatId() };
  }

  /** Start a seat in the Manager's process, as the built-in pty runtime does, and count why. */
  spawnInProcess(name: string, spec: LaunchSpec, cwd: string, reason: NotCarried): AgentHandle {
    const handle = this.inProcess.spawn(name, spec, cwd);
    this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
    return handle;
  }

  spawn(name: string, spec: ScopedLaunchSpec & EndingLaunch, cwd: string, reference?: RuntimeReference): AgentHandle {
    if (spec.headless) return this.spawnInProcess(name, spec, cwd, "headless");
    const lifecycleUid = spec.env?.COTAL_LIFECYCLE_UID;
    if (this.scope === undefined || lifecycleUid === undefined || reference === undefined)
      return this.spawnInProcess(name, spec, cwd, "no-user-service-manager");
    // A custodian's socket path the kernel cannot hold: decided before any launch, so systemd-run is
    // never called for this seat, and it starts here as every pty seat did before custody.
    if (Buffer.byteLength(socketPath(this.root, reference.id)) > MAX_SOCKET_PATH)
      return this.spawnInProcess(name, spec, cwd, "socket-path-too-long");
    let unit: string;
    try {
      unit = scopeUnitName(lifecycleUid, reference.id);
    } catch (error) {
      // Refused before any process exists, so no child will read the launch's files.
      discardLaunchArtifacts(spec.artifacts);
      throw error;
    }
    const scope = this.scope;
    let work;
    try { work = this.inProcess.workScopes.prepareCustody(spec, reference); }
    catch (error) { discardLaunchArtifacts(spec.artifacts); throw error; }
    try {
      const handle = this.custodial.spawnWrapped(name, spec, cwd, reference, {
        program: scope.runner,
        args: ["--user", "--scope", "--quiet", "--collect", `--unit=${unit}`, "--description=Managed terminal custody", "--"],
        env: scope.env,
      }, lifecycleUid, work?.runner);
      return work ? Object.assign(handle, { workReference: work.reference }) : handle;
    } catch (error) {
      if (error instanceof SpawnRefused) throw error;
      throw new Error(`${name} was not started: systemd-run could not start its custodian in a scope of its own (${rejectionText(error)}).`, { cause: error });
    }
  }

  adopt(reference: RuntimeReference): AgentHandle {
    const handle = this.custodial.adopt(reference);
    const workReference = this.inProcess.workScopes.readCustody(reference);
    return workReference ? Object.assign(handle, { workReference }) : handle;
  }

  async claimRunning(record: SeatRecord): Promise<AgentHandle & Pick<SeatHandle, "close" | "onSuperseded">> {
    const workReference = this.inProcess.workScopes.readCustody({ kind: this.kind, id: record.id });
    const handle = await this.custodial.claimRunning(record);
    return workReference ? Object.assign(handle, { workReference }) : handle;
  }

  reap(reference: RuntimeReference): Promise<RuntimeReapEvidence> {
    return this.custodial.reap(reference);
  }
}
