import { SpawnRefused, type AgentHandle, type LaunchSpec, type RuntimeReference } from "@cotal-ai/core";
import { adoptSeatHeld, launchSeat, loadSeat, reapSeat, userServiceTopology, type HeldSeat, type SeatRecord, type UserServiceTopology } from "@cotal-ai/seat";
import { CustodialPtyRuntime, custodyRoot } from "./custodial-pty.js";
import type { RuntimeReapEvidence } from "./index.js";
import { LegacyPtyRuntime } from "./pty.js";

/** The space and Manager instance a seat is launched for. Read at each launch: the instance id is
 *  selected after the runtime is built. */
export type SeatAssignmentSource = () => { space: string; managerInstanceId: string };

/** Where a NEW terminal seat goes. */
export type TerminalPlacement = { place: "scoped" } | { place: "in-process" } | { place: "refused"; reason: string };

/**
 * Inside a user service a new terminal seat goes under a scoped custodian. Proved outside it stays in
 * this process, as today. When the read cannot tell, a Manager that is not a supervised hosted unit
 * keeps today's in-process seat; a supervised hosted unit refuses that one launch, because an
 * in-process seat there would end with the unit and nothing proves a scope would hold. Unknown is
 * never scoped. Adoption, existing seats and the Manager's own start never consult this.
 */
export function terminalPlacement(topology: UserServiceTopology, supervised: boolean): TerminalPlacement {
  if (topology.state === "inside") return { place: "scoped" };
  if (topology.state === "unknown" && supervised)
    return { place: "refused", reason: `this hosted Manager could not tell whether it runs inside a systemd user service (${topology.reason}), so a new terminal seat would not survive the Manager's stop; the seat was not started` };
  return { place: "in-process" };
}

/**
 * The `pty` runtime of a Manager that runs inside a systemd user service on Linux, such as a hosted
 * Manager unit. A terminal seat starts under a custodian, which the seat launcher places in a user
 * scope of its own, so stopping the Manager's unit does not end it. A headless seat runs in this
 * process, as it does under the plain `pty` runtime.
 *
 * Both kinds report their startup outcome, as the plain runtime declares: a terminal seat's comes
 * from its custodian's watch. The handles have no `release`, so a default stop still stops every seat
 * with the Manager, as it does today. It reserves no reference up front, so every spawn path keeps the plain runtime's flow;
 * the custody reference is the seat id the launcher mints, which `adopt` and `reap` address.
 */
export class ScopedPtyRuntime extends LegacyPtyRuntime {
  private readonly custody: CustodialPtyRuntime;

  /** The user-service read the last new terminal launch was placed by. */
  lastTopology: UserServiceTopology | undefined;
  /** Every scoped seat this runtime launched or adopted under its assignment, by seat id: the only
   *  way to hand one over, which no handle offers. */
  private readonly held = new Map<string, { seat: HeldSeat; record: SeatRecord }>();

  constructor(private readonly assignment: SeatAssignmentSource, private readonly root: string = custodyRoot(), private readonly supervised = false) {
    super();
    this.custody = new CustodialPtyRuntime(root);
  }

  override spawn(name: string, spec: LaunchSpec, cwd: string, reference?: RuntimeReference): AgentHandle {
    if (spec.headless) return super.spawn(name, spec, cwd);
    if (reference !== undefined) throw new Error(`the scoped pty runtime mints its own custody reference; got ${reference.kind}:${reference.id}`);
    // Read again for each new terminal launch, so a read that succeeds later enables scoped launches.
    this.lastTopology = userServiceTopology();
    const placement = terminalPlacement(this.lastTopology, this.supervised);
    if (placement.place === "refused") throw new SpawnRefused(placement.reason);
    if (placement.place === "in-process") return super.spawn(name, spec, cwd);
    // terminalPlacement says scoped only for an inside read, which names the service the launch must run in.
    if (this.lastTopology.state !== "inside") throw new SpawnRefused("a scoped terminal launch has no user service to require; the seat was not started");
    const userService = this.lastTopology.unit;
    const rec = launchSeat({
      root: this.root,
      name,
      spec: { command: spec.command, args: spec.args, env: spec.env ?? {}, confirm: spec.confirm, confirmBefore: spec.confirmBefore, confirmReady: spec.confirmReady, confirmBlockers: spec.confirmBlockers, confirmNotice: spec.confirmNotice, artifacts: spec.artifacts },
      cwd,
      ...this.assignment(),
      userService,
    });
    return this.hold(rec);
  }

  /** A seat assigned to another space or Manager instance is refused here, before any connection; the
   *  custodian would accept the record's own assignment, so this Manager could otherwise claim it. A
   *  seat with an assignment is this Manager's scoped seat, and its handle has no `release`, as a
   *  launched one has none, so a plain stop stops it. A seat with no assignment, which an earlier
   *  Manager left, is adopted as the plain runtime adopts it. */
  override adopt(reference: RuntimeReference): AgentHandle {
    const rec = loadSeat(this.root, reference.id);
    if (rec.space === undefined && rec.managerInstanceId === undefined) return this.custody.adopt(reference);
    const own = this.assignment();
    if (rec.space !== own.space || rec.managerInstanceId !== own.managerInstanceId)
      throw new Error(`seat ${reference.id} is assigned to another space or Manager instance; this Manager does not adopt it`);
    return this.hold(rec);
  }

  async reap(reference: RuntimeReference): Promise<RuntimeReapEvidence> {
    const kept = this.held.get(reference.id);
    if (!kept) return this.custody.reap(reference);
    const evidence = await reapSeat(this.root, reference.id, { pinnedRecord: kept.record });
    if (evidence.outcome === "reaped") this.held.delete(reference.id);
    // A cleared failed-launch marker proves no process gone: no seat record was ever written.
    return evidence.outcome === "reaped" ? { outcome: "reaped", detail: evidence.detail } : { outcome: "absent" };
  }

  /**
   * Why this seat cannot be handed over, or undefined when it can. Reads only. Refuses a seat this
   * runtime did not launch or adopt, one that has exited, one whose record names no scope (it would
   * end with the Manager's unit), and one whose custodian speaks protocol 1 (it has no generation).
   */
  async handoverRefusal(reference: RuntimeReference): Promise<string | undefined> {
    const kept = this.held.get(reference.id);
    if (!kept) return `seat ${reference.id} was not launched or adopted by this Manager's scoped runtime`;
    if (kept.seat.handle.status() === "exited") return `seat ${reference.id} has exited`;
    if (kept.record.scope === undefined) return `seat ${reference.id} runs in no scope of its own, so it would end with this Manager's unit`;
    const custody = await kept.seat.handle.custody().catch((e: Error) => e);
    if (custody instanceof Error) return `seat ${reference.id} could not be read: ${custody.message}`;
    if (custody.protocol !== 2 || custody.gen === undefined) return `seat ${reference.id} speaks custodian protocol 1 and has no generation to hand over`;
    return undefined;
  }

  /**
   * Releases one scoped terminal seat under the generation its handle holds, for a handover. Resolves
   * only after the custodian acknowledged; from the call on, every request on that seat's handle
   * rejects as superseded. Rejects, releasing nothing, on any refusal of {@link handoverRefusal}, and
   * rejects when the outcome is unknown. The default stop never reaches this: it sees only handles.
   */
  async handover(reference: RuntimeReference): Promise<{ id: string; gen: number }> {
    const refusal = await this.handoverRefusal(reference);
    if (refusal) throw new Error(refusal);
    const kept = this.held.get(reference.id)!;
    this.held.delete(reference.id);
    return { id: reference.id, gen: await kept.seat.handOver() };
  }

  /** The handle a plain stop sees has no `release`, so it stops the seat; only `handover` releases it. */
  private hold(record: SeatRecord): AgentHandle {
    const seat = adoptSeatHeld(record);
    this.held.set(record.id, { seat, record });
    return seat.handle as unknown as AgentHandle;
  }
}
