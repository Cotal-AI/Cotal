import type { AgentHandle, LaunchSpec, RuntimeReference } from "@cotal-ai/core";
import { adoptSeatSync, launchSeat, loadSeat } from "@cotal-ai/seat";
import { CustodialPtyRuntime, custodyRoot } from "./custodial-pty.js";
import type { RuntimeReapEvidence } from "./index.js";
import { LegacyPtyRuntime } from "./pty.js";

/** The space and Manager instance a seat is launched for. Read at each launch: the instance id is
 *  selected after the runtime is built. */
export type SeatAssignmentSource = () => { space: string; managerInstanceId: string };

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

  constructor(private readonly assignment: SeatAssignmentSource, private readonly root: string = custodyRoot()) {
    super();
    this.custody = new CustodialPtyRuntime(root);
  }

  override spawn(name: string, spec: LaunchSpec, cwd: string, reference?: RuntimeReference): AgentHandle {
    if (spec.headless) return super.spawn(name, spec, cwd);
    if (reference !== undefined) throw new Error(`the scoped pty runtime mints its own custody reference; got ${reference.kind}:${reference.id}`);
    const rec = launchSeat({
      root: this.root,
      name,
      spec: { command: spec.command, args: spec.args, env: spec.env ?? {}, confirm: spec.confirm, confirmBefore: spec.confirmBefore, confirmReady: spec.confirmReady, confirmBlockers: spec.confirmBlockers, confirmNotice: spec.confirmNotice, artifacts: spec.artifacts },
      cwd,
      ...this.assignment(),
    });
    return withoutRelease(adoptSeatSync(rec) as unknown as AgentHandle);
  }

  /** A seat assigned to another space or Manager instance is refused here, before any connection; the
   *  custodian would accept the record's own assignment, so this Manager could otherwise claim it. A
   *  seat with no assignment, which an earlier Manager left, is adopted as the plain runtime adopts it. */
  override adopt(reference: RuntimeReference): AgentHandle {
    const rec = loadSeat(this.root, reference.id);
    if (rec.space !== undefined || rec.managerInstanceId !== undefined) {
      const own = this.assignment();
      if (rec.space !== own.space || rec.managerInstanceId !== own.managerInstanceId)
        throw new Error(`seat ${reference.id} is assigned to another space or Manager instance; this Manager does not adopt it`);
    }
    return this.custody.adopt(reference);
  }

  reap(reference: RuntimeReference): Promise<RuntimeReapEvidence> {
    return this.custody.reap(reference);
  }
}

/** A handle with no `release`: the Manager's default stop stops such a seat instead of leaving it
 *  running. Release is for a caller that chooses it, such as a future replacement path. */
function withoutRelease(handle: AgentHandle): AgentHandle {
  const { release: _release, ...rest } = handle;
  return rest as AgentHandle;
}
