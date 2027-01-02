// The console's control door: every operator action (kill / spawn / purge / status) is ONE call
// through the CLI's own per-action path (`ps` is the scatter below, one call per manager) — `resolveControlTarget` resolves
// the mesh and mints a one-shot instrument (or connects bare on an open mesh), `askManager` rides
// the ep rails, and nothing survives the call. The observer endpoint the console watches through
// never carries control, and the console never holds a seed or a standing instrument: the only
// thing it keeps is the `--space` / `--server` / `--creds` triple the CLI's control commands take.
//
// Every refusal comes back as a `{ok:false, error}` the status line can show. The THROWING resolve
// form is used throughout (`onRefusal: "throw"`): the CLI commands' default prints a sentence and
// exits the process, which inside a TUI would blank the screen mid-session.
import { assertValidChannel, clearChannel, isConcreteChannel, purgeFailureText } from "@cotal-ai/core";
import { connectOrThrow, userViewAuth, type ConnectFlags } from "../connect.js";
import { resolveControlTarget } from "../control-target.js";
import { staticLabelPurgerCreds } from "../static-label-purger.js";
import { askManager, scatterManager, START_TIMEOUT_MS, type ControlClient, type ManagerPin, type ManagerReply } from "./manager.js";
import { locateSeat, seatMissRefusal, seatNotFoundMessage } from "./seat.js";

/** The console's control coordinates: the same `ConnectFlags` triple the CLI's control commands
 *  resolve from. `space` is the one the console is currently watching. */
export type ControlCtx = ConnectFlags;

/** The manager ops the console drives, each with the instrument profile the matching CLI command
 *  mints and whether the op names a seat (a targeted op resolves seat locality first, so it is
 *  served by the manager actually hosting the seat). */
const OPS = {
  // `status` is `inspect` on the manager that HOSTS the seat: a multi-manager space answers a
  // class-queue call from whichever manager is quickest, which may not be the host, and reports a
  // false miss. Located and pinned like `stop`.
  status: { profile: "control-caller-privileged", targeted: true },
  start: { profile: "control-caller-privileged", targeted: false, timeoutMs: START_TIMEOUT_MS },
  // What a spawn form offers: the manager's applications and their model catalogs.
  managerStatus: { profile: "control-caller-privileged", targeted: false },
  models: { profile: "control-caller-privileged", targeted: false },
  purge: { profile: "control-caller-admin", targeted: false },
  stop: { profile: "control-caller-admin", targeted: true },
  // Types text into the seat's terminal and presses Enter: a seat write, granted to operators and to
  // a person's own sign-in for the agents under their owner.
  input: { profile: "control-caller-admin", targeted: true },
  // Writes the connector's interrupt key into the seat: a seat write, granted like `input`.
  interrupt: { profile: "control-caller-admin", targeted: true },
} as const;
export type ControlOp = keyof typeof OPS;

/** Delete one channel: its retained history (a filtered purge) and its registry entry, through
 *  core's `clearChannel`, the operation the web dashboard's delete button runs, with the same
 *  per-action authority: a static-auth mesh mints a one-shot `channel-purger` credential from the
 *  resolved mesh's seed, a user mesh asks for a `channel-purger` view (a fresh ledger check per
 *  click), an open mesh connects bare. No manager involved. The name must be the one the mesh
 *  uses, concrete and valid: a wildcard is refused (it would purge channels the operator did not
 *  name) and a name the wire would rewrite is refused rather than quietly rewritten. */
export async function deleteChannel(ctx: ControlCtx, channel: string): Promise<{ ok: true; purged: number; displayLabels: Awaited<ReturnType<typeof clearChannel>>["displayLabels"] } | { ok: false; error: string }> {
  try {
    assertValidChannel(channel);
    if (!isConcreteChannel(channel)) return { ok: false, error: `"${channel}" is a wildcard, not a deletable channel` };
    const conn = await connectOrThrow(ctx, "channel-purger");
    const target = { servers: conn.server, space: conn.space, tls: conn.tls, channel };
    const r = conn.bearer
      ? await userViewAuth(conn, "channel-purger").then((p) =>
          clearChannel({ ...target, bearer: p.bearer, sentinelCreds: p.sentinelCreds, labelDiscoveryBearer: conn.bearer }),
        )
      : await clearChannel({ ...target, creds: conn.creds,
          staticLabelCreds: await staticLabelPurgerCreds(conn) });
    return { ok: true, purged: r.purged, displayLabels: r.displayLabels };
  } catch (e) {
    return { ok: false, error: purgeFailureText(e) };
  }
}

/** One managed-agent row as the manager's `ps` / `inspect` answer it (the fields the console reads). */
export interface ManagedRow {
  name: string;
  id: string;
  role?: string;
  agent: string;
  mode: string;
  status: string;
  uptimeMs: number;
  mesh: string;
  model?: string;
  /** The run this row reports. A seat restarted under the same name gets a new one. */
  lifecycleUid: string;
}

/** One control call. A targeted op names its seat in `args.name`; the alias is resolved to the
 *  incarnation triple inside `askManager` (the manager's `inspect` read), so the wire never carries
 *  a name as a target. `expectedTarget` pins a targeted op to the run the caller selected: when the
 *  name now resolves to another run, nothing is sent. Reach is `owner` on a user mesh (the bearer's
 *  one path; the manager decides by ledger scope) and `any` on a static or open mesh (the admin
 *  instrument's cross-agent row). */
export async function control(client: ControlClient, ctx: ControlCtx, op: ControlOp, args?: Record<string, unknown>, opts: Pick<ManagerPin, "expectedTarget"> = {}): Promise<ManagerReply> {
  const spec = OPS[op];
  try {
    let pin: ManagerPin = {};
    if (spec.targeted) {
      const name = String(args?.name ?? "").trim();
      if (!name) return { ok: false, error: `${op} requires a name` };
      const loc = await locateSeat(client, ctx, name, { onRefusal: "throw" });
      if (loc.kind === "absent") return { ok: false, error: seatNotFoundMessage(loc, name) };
      if (loc.kind === "several") return { ok: false, error: seatMissRefusal(name, `cotal ${op}`, loc) };
      if (loc.kind === "pin") pin = { instanceId: loc.instanceId, expectedSeat: loc.expectedSeat };
    }
    const t = await resolveControlTarget(ctx, spec.profile, pin.instanceId, { onRefusal: "throw" });
    const reach = t.auth.bearer ? "owner" : "any";
    const timeoutMs = "timeoutMs" in spec ? spec.timeoutMs : undefined;
    // `args` goes through as given: a void-input command is refused by the manager's schema when it
    // is handed `{}` instead of nothing, so no default is filled in here.
    return await askManager(client, t.space, t.server, op, args, t.auth, reach, timeoutMs, spec.targeted ? { ...pin, expectedTarget: opts.expectedTarget } : undefined);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** The single manager a user-mesh bearer reaches, which has no scatter and therefore no instance
 *  id of its own. A caller keeping rows per instance needs one key for it. */
const BEARER_INSTANCE = "owner";

/** The managed rows of every reachable manager in the space: the `cotal ps` read.
 *
 *  `rows` is the merged list, `silent` the instances that did not answer, `gone` those of them whose
 *  rail the broker affirmed has nothing behind it (a host that died without deregistering), `failed` the reachable
 *  instances that answered with an error, and `answered` the rows attributed to the instance that
 *  served them. The attribution is what makes a partial answer
 *  usable: a caller holding state across polls can replace exactly the instances that spoke and
 *  keep only what a silent one last said, which neither a merged list nor a flat rebuild allows.
 *  `cotal ps` prints a silent instance rather than dropping it, and the console must not be the
 *  one surface that quietly answers a narrower question than the one asked. A failure's
 *  `noLiveManager` says the registry was read and lists no live manager, as the scatter reports it. */
export type PsReply =
  | { ok: true; rows: ManagedRow[]; silent: string[]; gone: string[]; failed: { instanceId: string; error: string }[]; answered: { instanceId: string; rows: ManagedRow[] }[] }
  | { ok: false; error: string; noLiveManager?: true };

/** Fold one ps answer into the rows held per manager instance, which is the only shape that can
 *  both DROP a despawned seat and KEEP a quiet manager's seats.
 *
 *  An instance that answered has its rows replaced wholesale, so a seat it no longer lists is gone
 *  on that tick. An instance that was asked and stayed silent keeps what it last said, because a
 *  seat is not gone just because nobody could be reached to ask about it. An instance that is
 *  neither has left the registry, and its rows leave with it.
 *
 *  A flat merge across instances cannot express the first of those: it can add and overwrite but
 *  never delete, so one silent registration, which can persist indefinitely when a manager's host
 *  dies without deregistering, would freeze every other manager's seats in place forever. A flat
 *  rebuild is the opposite error, emptying a quiet manager's seats off the display. */
export function foldManagedRows(
  prev: Map<string, ManagedRow[]>,
  reply: { answered: { instanceId: string; rows: ManagedRow[] }[]; silent: string[] },
): Map<string, ManagedRow[]> {
  const next = new Map(prev);
  for (const id of [...next.keys()])
    if (!reply.answered.some((a) => a.instanceId === id) && !reply.silent.includes(id)) next.delete(id);
  for (const a of reply.answered) next.set(a.instanceId, a.rows);
  return next;
}

/** The per-instance rows flattened to the id-keyed harness facts the roster and detail card read. */
export function managedById(byInstance: Map<string, ManagedRow[]>): Map<string, { agent?: string; mode?: string }> {
  const flat = new Map<string, { agent?: string; mode?: string }>();
  for (const rows of byInstance.values()) for (const a of rows) flat.set(a.id, { agent: a.agent, mode: a.mode });
  return flat;
}

/** What one tick did, so a caller (and a test) can tell the three apart. */
export type PollOutcome = "applied" | "skipped" | "stopped";

/** The managed-row poll, SINGLE FLIGHT. One read may outlast the interval that scheduled it: the
 *  scatter alone budgets a service resolve, a gather and a reconcile, and the resolve and mint in
 *  front of it are additional. Left unguarded, two reads overlap and are applied in COMPLETION
 *  order rather than request order, so an older answer can land after a newer one and restore the
 *  very rows the newer one retired. That is the fold's own guarantee undone one layer up, and no
 *  test of the fold can see it.
 *
 *  A tick while a read is in flight is therefore skipped outright rather than queued: the state is
 *  a snapshot of the whole space, so a skipped tick loses nothing that the next one will not carry,
 *  and skipping also bounds how much control traffic a slow mesh can accumulate. Being single
 *  flight is also what keeps a STALE FAILURE from stopping the poll after a newer success, since
 *  there can be no newer success in flight to race.
 *
 *  Stopping on a failed read is deliberate and reported by the caller: an open mesh with no
 *  supervisor must not knock every tick. */
export function createManagedPoller(
  read: () => Promise<PsReply>,
  on: { rows(flat: Map<string, { agent?: string; mode?: string }>): void; partial(silent: string[], failed: { instanceId: string; error: string }[]): void; stopped(error: string): void },
): { tick(): Promise<PollOutcome> } {
  let byInstance = new Map<string, ManagedRow[]>();
  let inFlight = false;
  let stopped = false;
  let announcedPartial = "";
  return {
    async tick(): Promise<PollOutcome> {
      if (stopped) return "stopped";
      if (inFlight) return "skipped";
      inFlight = true;
      try {
        const r = await read();
        if (!r.ok) {
          stopped = true;
          on.stopped(r.error);
          return "stopped";
        }
        const partialKey = JSON.stringify({ silent: r.silent, failed: r.failed });
        if ((r.silent.length || r.failed.length) && partialKey !== announcedPartial) {
          announcedPartial = partialKey;
          on.partial(r.silent, r.failed);
        }
        if (!r.silent.length && !r.failed.length) announcedPartial = "";
        byInstance = foldManagedRows(byInstance, r);
        on.rows(managedById(byInstance));
        return "applied";
      } finally {
        inFlight = false;
      }
    },
  };
}

/** The `ps` read across the space's managers. `readOnly` resolves and connects without sweeping or
 *  pruning the local registry, for a caller that polls and must leave it as it found it. */
export async function controlPs(client: ControlClient, ctx: ControlCtx, opts: { readOnly?: boolean } = {}): Promise<PsReply> {
  try {
    const t = await resolveControlTarget(ctx, "control-caller-privileged", undefined, { onRefusal: "throw", readOnly: opts.readOnly });
    if (t.auth.bearer) {
      const r = await askManager(client, t.space, t.server, "ps", undefined, t.auth, "owner", undefined, {});
      if (!r.ok) return { ok: false, error: r.error ?? "error" };
      const rows = (r.data as ManagedRow[]) ?? [];
      return { ok: true, rows, silent: [], gone: [], failed: [], answered: [{ instanceId: BEARER_INSTANCE, rows }] };
    }
    const s = await scatterManager(client, t.space, t.server, "ps", t.auth, t.spaceAuth);
    if (!s.ok) return s;
    const answered = s.instances
      .filter((i) => i.reachable && !i.error)
      .map((i) => ({ instanceId: i.instanceId, rows: ((i.data as ManagedRow[]) ?? []) }));
    return {
      ok: true,
      rows: answered.flatMap((i) => i.rows),
      silent: s.instances.filter((i) => !i.reachable).map((i) => i.instanceId),
      gone: s.instances.filter((i) => !i.reachable && i.liveness === "gone").map((i) => i.instanceId),
      failed: s.instances.filter((i) => i.reachable && i.error).map((i) => ({ instanceId: i.instanceId, error: i.error! })),
      answered,
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
