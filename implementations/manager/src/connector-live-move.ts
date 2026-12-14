import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { controlCall, type ControlEndpoint, type CotalEndpoint, type PresenceEvent, type PresenceStatus } from "@cotal-ai/core";
import {
  extensionsDir,
  installedExtensionPackage,
  isReleaseExtension,
  loadExtensionsManifest,
  pinConnectorConfig,
  retainConnectorSeat,
} from "@cotal-ai/workspace";
import { watchProvedExit } from "./runtime/index.js";
import type { ManagedAgent } from "./seat-types.js";

const CODEX_PKG = "@cotal-ai/connector-codex";
const CONTROL_TIMEOUT_MS = 10_000;
const SWAP_TIMEOUT_MS = 25_000;

export interface LiveMoveCandidate {
  readonly targetVersion: string;
  readonly workerSha256: string;
}

function hashRegularFileNoFollow(filePath: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** Resolve and hash the installed seeded Codex worker matching `expectedGeneration`. */
export function resolveInstalledCodexWorker(expectedGeneration: string): LiveMoveCandidate | undefined {
  try {
    pinConnectorConfig();
    const manifest = loadExtensionsManifest();
    const entry = manifest.extensions.find((ext) => ext.pkg === CODEX_PKG);
    if (!entry || !isReleaseExtension(entry) || entry.source !== "seeded" || entry.version !== expectedGeneration) return undefined;
    const onDisk = installedExtensionPackage(CODEX_PKG);
    if (!onDisk || onDisk.version !== expectedGeneration) return undefined;
    const workerPath = join(extensionsDir(), "node_modules", "@cotal-ai", "connector-codex", "dist", "host-worker.js");
    const workerSha256 = hashRegularFileNoFollow(workerPath);
    if (!workerSha256) return undefined;
    return { targetVersion: expectedGeneration, workerSha256 };
  } catch {
    return undefined;
  }
}

async function callControl(control: ControlEndpoint, frame: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await controlCall(control, frame, { timeoutMs, maxReplyBytes: 64 * 1024 });
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

interface MoverContext {
  readonly ep: CotalEndpoint;
  readonly agents: Map<string, ManagedAgent>;
  readonly managerInstanceId: string;
  readonly expectedGeneration: string;
}

class ConnectorLiveMover {
  private readonly pendingSeats = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly lastStatus = new Map<string, PresenceStatus>();
  private listening = false;
  private readonly onPresence = (ev: PresenceEvent): void => {
    const uid = ev.presence.lifecycleUid;
    if (!uid) return;
    const next = ev.presence.status;
    const prev = this.lastStatus.get(uid);
    this.lastStatus.set(uid, next);
    if (next !== "idle" || (prev !== "working" && prev !== "waiting")) return;
    for (const name of [...this.pendingSeats]) {
      const seat = this.ctx.agents.get(name);
      if (seat && seat.lifecycleUid === uid) void this.maybeUpgradeSeat(seat);
    }
  };

  constructor(private readonly ctx: MoverContext) {}

  private ensureWatching(): void {
    if (this.listening || this.pendingSeats.size === 0) return;
    this.listening = true;
    this.ctx.ep.on("presence", this.onPresence);
  }

  private stopWatchingIfEmpty(): void {
    if (!this.listening || this.pendingSeats.size > 0) return;
    this.listening = false;
    this.ctx.ep.off("presence", this.onPresence);
  }

  async maybeUpgradeSeat(agent: ManagedAgent): Promise<void> {
    if (agent.agent !== "codex" || !agent.control) return;
    if (this.inFlight.has(agent.name)) return;
    this.inFlight.add(agent.name);
    try {
      const current = await callControl(agent.control, { op: "version" }, CONTROL_TIMEOUT_MS);
      if (current?.ok !== true || typeof current.version !== "string") return;
      if (current.version === this.ctx.expectedGeneration) {
        this.pendingSeats.delete(agent.name);
        this.stopWatchingIfEmpty();
        return;
      }
      this.pendingSeats.add(agent.name);
      this.ensureWatching();

      const candidate = resolveInstalledCodexWorker(this.ctx.expectedGeneration);
      if (!candidate) return;

      await callControl(
        agent.control,
        { op: "upgrade-connector", targetVersion: candidate.targetVersion, workerSha256: candidate.workerSha256 },
        SWAP_TIMEOUT_MS,
      );

      const afterVer = await callControl(agent.control, { op: "version" }, CONTROL_TIMEOUT_MS);
      const afterSess = await callControl(agent.control, { op: "session" }, CONTROL_TIMEOUT_MS);
      if (afterVer?.ok === true && afterVer.version === candidate.targetVersion && afterSess?.ok === true) {
        this.pendingSeats.delete(agent.name);
        this.stopWatchingIfEmpty();
        try {
          const holder = await retainConnectorSeat(this.ctx.managerInstanceId, agent.name);
          if (holder.active) {
            holder.launched(agent.handle.pid);
            watchProvedExit(agent.handle, () => holder.ended(), () => true);
          }
        } catch { /* holder pin is best-effort when running outside a seeded set */ }
      }
    } finally {
      this.inFlight.delete(agent.name);
    }
  }
}

const movers = new WeakMap<CotalEndpoint, ConnectorLiveMover>();

/** Trigger an internal live connector move on an adopted seat, retrying only on observed turn end. */
export function triggerLiveConnectorMove(ctx: MoverContext & { agent: ManagedAgent }): Promise<void> {
  let mover = movers.get(ctx.ep);
  if (!mover) {
    mover = new ConnectorLiveMover(ctx);
    movers.set(ctx.ep, mover);
  }
  return mover.maybeUpgradeSeat(ctx.agent);
}
