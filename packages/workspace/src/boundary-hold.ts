import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { JetStreamApiCodes, JetStreamApiError, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import {
  deprovisionTargetPrincipal,
  dlvDurable,
  dlvStream,
  dmDurable,
  dmStream,
  mintCreds,
  newIdentity,
  type SpaceAuth,
} from "@cotal-ai/core";

const MAX_PAUSE_SLICE_MS = 30_000;

export const BOUNDARY_HOLD_LOG = {
  placed: "boundary-hold: placed",
  lifted: "boundary-hold: lifted",
  liftFailed: "boundary-hold: lift-failed",
  capReached: "boundary-hold: cap-reached",
  abandoned: "boundary-hold: abandoned",
  abandonFailed: "boundary-hold: abandon-failed",
} as const;

export interface BoundaryHoldSeat {
  readonly name: string;
  readonly principal: string;
  readonly lifecycleUid: string;
  readonly role?: string;
}

export interface BoundaryHoldOptions {
  readonly space: string;
  readonly servers: string;
  readonly auth: SpaceAuth;
  readonly capMs: number;
  readonly pauseSliceMs?: number;
  readonly log?: (line: string) => void;
}

export interface BoundaryHoldResumeFailure {
  readonly stream: string;
  readonly durable: string;
  readonly reason: string;
}

export interface BoundaryHoldReleaseResult {
  readonly ok: boolean;
  readonly failed: readonly BoundaryHoldResumeFailure[];
}

export interface BoundaryHoldHandle {
  holdSeat(seat: BoundaryHoldSeat): Promise<{ paused: boolean; pauseUntilMs: number }>;
  liftAll(): Promise<BoundaryHoldReleaseResult>;
  abandon(): Promise<BoundaryHoldReleaseResult>;
  readonly capAtMs: number;
  readonly capReached: boolean;
  readonly heldSeats: ReadonlySet<string>;
  close(): Promise<void>;
}

interface HeldEntry {
  readonly seatKey: string;
  readonly dm: string;
  readonly dlv: string;
  readonly nc: NatsConnection;
  readonly jsm: JetStreamManager;
}

function isConsumerNotFoundError(error: unknown): boolean {
  return error instanceof JetStreamApiError && error.code === JetStreamApiCodes.ConsumerNotFound;
}

async function resumeDurable(
  jsm: JetStreamManager,
  stream: string,
  durable: string,
): Promise<BoundaryHoldResumeFailure | undefined> {
  try {
    // Workaround for brokers below 2.15.3 where early resume does not wake waiting pull consumers.
    const wakeAt = new Date(Date.now() + 20);
    await jsm.consumers.pause(stream, durable, wakeAt);
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      const info = await jsm.consumers.info(stream, durable);
      if (info.paused !== true) break;
      await new Promise((done) => setTimeout(done, 15));
    }
    await jsm.consumers.resume(stream, durable);
    return undefined;
  } catch (error) {
    if (isConsumerNotFoundError(error)) return undefined;
    return {
      stream,
      durable,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

async function openPauserClient(
  servers: string,
  auth: SpaceAuth,
  seat: BoundaryHoldSeat,
  remainingMs: number,
): Promise<{ nc: NatsConnection; jsm: JetStreamManager }> {
  const id = newIdentity();
  const ttlSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const creds = await mintCreds(auth, id, "boundary-pauser", {
    boundaryTarget: { principal: seat.principal, lifecycleUid: seat.lifecycleUid },
    expiresInSeconds: ttlSec,
  });
  const nc = await connect({
    servers,
    authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
    inboxPrefix: `_INBOX_${id.id}`,
    maxReconnectAttempts: 0,
  });
  const jsm = await jetstreamManager(nc);
  return { nc, jsm };
}

/**
 * Local-mesh turn-boundary hold coordinator backed by target-pinned ephemeral `boundary-pauser`
 * credentials. Computes `pause_until = min(now + 30s, capAt)` internally, never pauses `svc_<role>`,
 * explicitly unpauses on lift/abandon/cap, reports any non-ConsumerNotFound resume failure without
 * logging lifted/abandoned, and emits fixed-word log lines only.
 */
export function createBoundaryHoldLoop(opts: BoundaryHoldOptions): BoundaryHoldHandle {
  const dmS = dmStream(opts.space);
  const dlvS = dlvStream(opts.space);
  const capMs = Math.max(1, Math.floor(opts.capMs));
  const sliceMs = Math.min(Math.max(100, Math.floor(opts.pauseSliceMs ?? MAX_PAUSE_SLICE_MS)), MAX_PAUSE_SLICE_MS);
  const capAtMs = Date.now() + capMs;
  const emit = (line: string): void => { opts.log?.(line); };

  const entries = new Map<string, HeldEntry>();
  const heldNames = new Set<string>();
  let capReached = false;
  let closed = false;
  let capSettling: Promise<BoundaryHoldReleaseResult> | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let capTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = (): void => {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = undefined; }
    if (capTimer) { clearTimeout(capTimer); capTimer = undefined; }
  };

  const pausePair = async (entry: HeldEntry): Promise<{ paused: boolean; pauseUntilMs: number }> => {
    const untilMs = Math.min(Date.now() + sliceMs, capAtMs);
    if (untilMs <= Date.now()) return { paused: false, pauseUntilMs: capAtMs };
    const until = new Date(untilMs);
    const [dmRes, dlvRes] = await Promise.all([
      entry.jsm.consumers.pause(dmS, entry.dm, until),
      entry.jsm.consumers.pause(dlvS, entry.dlv, until),
    ]);
    return { paused: dmRes.paused && dlvRes.paused, pauseUntilMs: untilMs };
  };

  const releaseAll = async (okLog?: string, failLog?: string): Promise<BoundaryHoldReleaseResult> => {
    clearTimers();
    const list = [...entries.values()];
    entries.clear();
    heldNames.clear();
    const failed: BoundaryHoldResumeFailure[] = [];
    await Promise.all(list.map(async (entry) => {
      const [dmFail, dlvFail] = await Promise.all([
        resumeDurable(entry.jsm, dmS, entry.dm),
        resumeDurable(entry.jsm, dlvS, entry.dlv),
      ]);
      if (dmFail) failed.push(dmFail);
      if (dlvFail) failed.push(dlvFail);
      await entry.nc.close().catch(() => {});
    }));
    const ok = failed.length === 0;
    const logLine = ok ? okLog : failLog;
    if (logLine) emit(logLine);
    return { ok, failed };
  };

  const triggerCap = (): Promise<BoundaryHoldReleaseResult> => {
    if (capSettling) return capSettling;
    capReached = true;
    closed = true;
    capSettling = releaseAll(BOUNDARY_HOLD_LOG.capReached, BOUNDARY_HOLD_LOG.liftFailed);
    return capSettling;
  };

  const armTimers = (): void => {
    if (capTimer || closed) return;
    const remaining = Math.max(0, capAtMs - Date.now());
    capTimer = setTimeout(() => { void triggerCap(); }, remaining);
    capTimer.unref?.();
    const interval = Math.max(100, Math.floor(sliceMs / 2));
    refreshTimer = setInterval(() => {
      if (closed) { clearTimers(); return; }
      if (Date.now() >= capAtMs) { void triggerCap(); return; }
      for (const entry of entries.values()) void pausePair(entry).catch(() => {});
    }, interval);
    refreshTimer.unref?.();
  };

  return {
    get capAtMs() { return capAtMs; },
    get capReached() { return capReached; },
    get heldSeats(): ReadonlySet<string> { return heldNames; },

    async holdSeat(seat: BoundaryHoldSeat): Promise<{ paused: boolean; pauseUntilMs: number }> {
      if (closed || Date.now() >= capAtMs) {
        if (!closed) await triggerCap();
        return { paused: false, pauseUntilMs: capAtMs };
      }
      const target = deprovisionTargetPrincipal({ principal: seat.principal, lifecycleUid: seat.lifecycleUid });
      const seatKey = `${target.owner}.${target.actor}:${target.lifecycleUid}`;
      let entry = entries.get(seatKey);
      if (!entry) {
        const { nc, jsm } = await openPauserClient(opts.servers, opts.auth, seat, capAtMs - Date.now());
        entry = {
          seatKey,
          dm: dmDurable(target.owner, target.actor, target.lifecycleUid),
          dlv: dlvDurable(target.owner, target.actor, target.lifecycleUid),
          nc,
          jsm,
        };
        entries.set(seatKey, entry);
      }
      const res = await pausePair(entry);
      if (res.paused) {
        heldNames.add(seat.name);
        armTimers();
        emit(BOUNDARY_HOLD_LOG.placed);
      }
      return res;
    },

    async liftAll(): Promise<BoundaryHoldReleaseResult> {
      closed = true;
      if (capSettling) return await capSettling;
      return await releaseAll(BOUNDARY_HOLD_LOG.lifted, BOUNDARY_HOLD_LOG.liftFailed);
    },

    async abandon(): Promise<BoundaryHoldReleaseResult> {
      closed = true;
      if (capSettling) return await capSettling;
      return await releaseAll(BOUNDARY_HOLD_LOG.abandoned, BOUNDARY_HOLD_LOG.abandonFailed);
    },

    async close(): Promise<void> {
      clearTimers();
      if (capSettling) { await capSettling; return; }
      closed = true;
      await releaseAll();
    },
  };
}
