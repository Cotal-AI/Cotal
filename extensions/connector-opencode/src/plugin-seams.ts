// The OpenCode plugin's shared seams, moved verbatim from plugin.ts. plugin.ts re-exports the public
// names so importers keep their paths.
import { formatUnheld, heldAmong, takeShowable, type InboxItem, type MeshAgent, type Showable } from "@cotal-ai/connector-core";
import { OPENCODE_MODEL_MISSING, OPENCODE_SIGNED_OUT } from "./startup.js";

export function log(msg: string): void {
  process.stderr.write(`[cotal-connector] ${msg}\n`);
}

/** The machine-stable half of the retirement line. The suite asserts on THIS, never on the sentence
 *  around it: a guard keyed on human prose dies the first time someone rewords a log message, and it
 *  dies silently, which is the failure mode a guard exists to prevent. Reword the sentence freely;
 *  do not change this token without updating the cells that import it. */
export const SESSION_RETIRED = "opencode-session-retired";
/** A bounded wait gave up. Exported so a cell keys on the token rather than on the sentence. */
export const SETTLE_ABANDONED = "opencode-settle-abandoned";
/** A retired session's write-ahead log was removed. Exported for the same reason as the two above:
 *  a cell keys on the token, never on the sentence around it. */
export const WAL_REAPED = "opencode-wal-reaped";
/** A retired session's write-ahead log was KEPT, and the line says which of the reasons applied.
 *  This is the token the reaping cell grades, because the lifetime is the claim and the deletion is
 *  only the easy half of it. */
export const WAL_KEPT = "opencode-wal-kept";
/** The shared shape of a pre-join model refusal: `"<model>: <detail>. Refusing before join"`.
 *  Exported so the 2.x adapter's own check (a different route, `/api/model`) produces the same
 *  sentence shape as `verifyServerModel` below without duplicating it. */
export function modelRefusalSentence(selectedModel: string, detail: string): string {
  return `${selectedModel}: ${detail}. Refusing before join`;
}
export async function verifyServerModel(serverUrl: string, serverAuth: string, selectedModel: string): Promise<void> {
  const response = await fetch(`${serverUrl}/provider`, {
    headers: { authorization: serverAuth },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`opencode connector: server /provider returned HTTP ${response.status} while checking model ${selectedModel}`);
  const listing = await response.json() as { all?: Array<{ id?: string; models?: Record<string, unknown> }>; connected?: unknown };
  const slash = selectedModel.indexOf("/");
  const provider = selectedModel.slice(0, slash);
  const model = selectedModel.slice(slash + 1);
  if (!Array.isArray(listing.all) || !Array.isArray(listing.connected)) throw new Error("opencode connector: server /provider did not return a model catalog");
  if (slash < 1 || !model || !listing.all.some((entry) => entry.id === provider && Object.hasOwn(entry.models ?? {}, model))) {
    process.stderr.write(`${OPENCODE_MODEL_MISSING}\n`);
    throw new Error(modelRefusalSentence(selectedModel, "CLI opencode models --pure --verbose may list it; server /provider does not"));
  }
  // `all` holds the models of every provider that OpenCode knows. It can use only a connected one, and
  // with another its screen may go on with a model that nobody chose.
  if (!listing.connected.includes(provider)) {
    process.stderr.write(`${OPENCODE_SIGNED_OUT}\n`);
    throw new Error(modelRefusalSentence(selectedModel, `OpenCode isn't signed in to ${provider}`));
  }
}
/**
 * How long one swap step may hold the chain, or a teardown may hold the process, before it is
 * abandoned out loud rather than waited on forever.
 *
 * A GENUINE-HANG BACKSTOP, deliberately far above normal settle latency. The distance is the point:
 * a bound near normal latency would fire on steps that were merely slow, and releasing those early
 * is the cost the distance buys down. It does NOT drop them, because nothing here cancels: a
 * released step keeps running and can publish late and out of order. The
 * measure comes from a cell rather than a guess: `reset:the /new drain puts the old session's tail
 * and its close ON THE WIRE` asserts that a whole drain, flush plus run close plus settle plus the
 * broker round trip, AND a read-back of the subject both complete inside the 2s the suite waits.
 * So a healthy settle in that fixture is comfortably under two seconds and this is five times that.
 * Reaching it is treated as a hang; it is NOT proof the step will never return. A broker or network
 * pause can outlast the bound and then recover, which is exactly why the abandoned step is left
 * uncancelled and may still publish afterwards.
 */
export const SWAP_SETTLE_MS = 10_000;
/**
 * How long teardown waits for interactive work it ALREADY ADMITTED before it attempts departure.
 *
 * DERIVED, NOT PICKED. It has to be under the shortest runtime grace window, which is 1.5s for tmux
 * and cmux against 3s for the built-in pty, because a stop that spends longer than that waiting is a
 * stop whose offline publish is killed before it lands. That is the failure the publish-before-join
 * ordering exists to prevent, so a bound above the grace window would reintroduce it here. 1s leaves
 * room for the publish itself, and what it waits on is one presence round trip or one tool call, not
 * an event drain: those are excluded and joined afterwards.
 */
export const INTAKE_SETTLE_MS = 1_000;

/**
 * Races `work` against a `ms` timeout so a stuck settle is abandoned out loud rather than waited on
 * forever (see the note at its call sites in `quiesce`). Exported: the 2.x adapter's own teardown
 * uses the same bounded-settle shape rather than a second copy of it.
 */
async function settleWithin(work: Promise<unknown> | undefined, ms: number, what: string): Promise<boolean> {
  if (work === undefined) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    const settled = await Promise.race([work.then(() => true, () => true), expired]);
    if (!settled)
      log(
        `${SETTLE_ABANDONED} ${what} did not settle within ${ms}ms, so it is abandoned: the WAIT ` +
          `stopped, the work did not, and nothing here can cancel it. It may still publish, ` +
          `possibly after frames from whatever replaced it, and a run it had open may stay open. ` +
          `Ordering is guaranteed for a step that settles inside the bound, not for this one. The ` +
          `plane continues rather than wedging every later step behind it.`,
      );
    return settled;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
export { settleWithin };

/**
 * The inbox + pending-run-turn composition that goes out ahead of a native prompt, read by
 * {@link SurfacedBatch.inject}. Returns `undefined` when there is nothing to prepend.
 */
function computeInjection(agent: MeshAgent, { items, held }: Showable): {
  prefix: string;
  surfacedIds: string[];
  turnIds: string[];
} | undefined {
  const turnPeek = agent.peekPendingTurns();
  if (items.length === 0 && !turnPeek) return undefined;
  const inj = items.length > 0 ? formatUnheld(items, held) : undefined;
  if (!inj && !turnPeek) return undefined;
  const prefix = [inj, turnPeek?.text].filter(Boolean).join("\n\n");
  return { prefix, surfacedIds: inj ? items.map((i) => i.recvKey) : [], turnIds: turnPeek?.goalIds ?? [] };
}

/**
 * The inbox batch a turn carries, by receive key: THE SEAT'S ACK BOUNDARY, defined here once and
 * driven by both adapters (the 1.x hooks below and `plugin2.ts`), so they cannot drift on what is
 * acked when a turn ends and what is left to redeliver. A batch is surfaced into a turn and held in
 * flight while it runs; the turn's end acks it when the turn finished or was stopped, and releases
 * it when the turn failed. It is OPEN from the surface until that end, and a native prompt carries
 * nothing while it is: its deliveries are still in the inbox, so a second batch would carry them
 * again and settle them with a turn that never ran them.
 *
 * A failed turn leaves its messages in the inbox, and the session may hold them too. So the next
 * prompt asks the session first ({@link SurfacedBatch.showable}) and does not repeat those.
 */
export class SurfacedBatch {
  private carried: string[] = [];
  private inTurn = false;
  /** The receive keys of messages whose last turn did not finish. */
  private readonly unfinished = new Set<string>();

  /** `said` reads the texts of the session's user messages. */
  constructor(private readonly agent: MeshAgent, private readonly said: () => AsyncIterable<readonly string[]>) {}

  /** A surfaced batch's turn has not ended yet. */
  get open(): boolean {
    return this.inTurn;
  }

  /** The receive keys the batch carries. */
  get keys(): readonly string[] {
    return this.carried;
  }

  /** Make `keys` the batch, HELD IN FLIGHT for as long as its turn runs. A turn outlasting the
   *  consumer's ack wait is ordinary, and while the batch is held the agent restarts that wait, so
   *  the broker does not hand a role request this seat is still working on to another reader of its
   *  role. Refused at the hold ceiling, and then nothing may be surfaced. */
  surface(keys: string[]): boolean {
    if (!this.agent.holdInFlight(keys)) return false;
    this.agent.releaseInFlight(this.carried);
    this.carried = keys;
    this.inTurn = true;
    return true;
  }

  /** What the next prompt may show ({@link takeShowable}). The answer is also `undefined`, with nothing taken, while the
   *  session cannot be read. */
  async showable(closed: () => boolean): Promise<Showable | undefined> {
    try {
      return await takeShowable(this.agent, { given: (item) => this.unfinished.has(item.recvKey), read: (asked) => this.heldBySession(asked), closed });
    } catch (e) {
      log(`cannot read what the session holds of a failed turn's messages: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** The receive keys of those the session holds. */
  private async heldBySession(asked: readonly InboxItem[]): Promise<ReadonlySet<string>> {
    const held = new Set<string>();
    for await (const texts of this.said()) {
      for (const key of heldAmong(asked, texts)) held.add(key);
      if (held.size === asked.length) break;
    }
    return held;
  }

  /** Carry `shown` and pending run turns into a native prompt, returning the prefix that
   *  goes ahead of its text, or `undefined` when there is nothing to carry or a batch is open. The
   *  inbox keys it carries become the open batch; run turns alone open none, having nothing to ack.
   *  The prompt running with the prefix in place IS the delivery, so the run turns commit here. */
  inject(shown: Showable): string | undefined {
    if (this.inTurn) return undefined;
    const computed = computeInjection(this.agent, shown);
    if (!computed) return undefined;
    if (computed.surfacedIds.length > 0 && !this.surface(computed.surfacedIds)) return undefined;
    if (computed.turnIds.length) this.agent.commitSurfacedTurns(computed.turnIds);
    return computed.prefix;
  }

  /** Ack exactly the surfaced deliveries by their receive keys (#624: an id-less item's wire id
   *  would be "", unaddressable). Overflow may already have removed some; MeshAgent marks every
   *  confirmed delivery handled while only acking entries still present. */
  ack(): void {
    if (this.carried.length > 0) {
      this.agent.drainInboxDeliveries(this.carried);
      for (const key of this.carried) this.unfinished.delete(key);
    }
    this.release();
  }

  /** Give the batch up unacked, because its turn failed or never ran. */
  abandon(): void {
    for (const key of this.carried) this.unfinished.add(key);
    this.release();
  }

  /** Stop holding the batch: its deliveries are no longer renewed, so whatever is still unacked
   *  redelivers once its ack wait runs out. */
  private release(): void {
    this.agent.releaseInFlight(this.carried);
    this.carried = [];
    this.inTurn = false;
  }
}
