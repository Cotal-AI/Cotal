import type { ParsedArgs } from "@cotal-ai/core";
import { stopHeldSeat } from "@cotal-ai/seat";
import { CommandFailure, presentationOf, writeResult, type Report } from "@cotal-ai/workspace";

/** The one answer for an id that is unknown, not held, or not this user's, so it says nothing about which. */
const notHeld = (id: string) => `${id} is not a held seat in this store. Nothing was stopped.`;

/** `--yes` and `--dry-run` belong to `--drain`, and `--yes` also to `--stop-held`. `--stop-held` does one
 *  thing per call, so it refuses `--drain` and `--dry-run`. */
export function validateSeatsFlags(args: ParsedArgs): void {
  const { drain, yes } = args.values;
  const stopHeld = args.values["stop-held"], dryRun = args.values["dry-run"];
  if (stopHeld !== undefined) {
    if (typeof stopHeld !== "string" || !stopHeld) throw new CommandFailure("refused", "USAGE_INVALID", "manager seats --stop-held needs one seat identity");
    if (drain !== undefined || dryRun !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "manager seats --stop-held ends one held seat and takes neither --drain nor --dry-run");
    return;
  }
  if (!drain && (yes !== undefined || dryRun !== undefined)) throw new CommandFailure("refused", "USAGE_INVALID", "manager seats --yes and --dry-run require --drain");
}

/**
 * `cotal manager seats --stop-held <seat-id>`: end one held seat for a person, after confirmation. It
 * ends the process only. The seat's secrets and its authority are left for the next start of the
 * Manager that released it, and the result says so.
 */
export async function runStopHeld(
  args: ParsedArgs,
  root: string,
  confirm: (args: ParsedArgs, target: unknown, review: Report, question: string) => Promise<boolean>,
): Promise<void> {
  const id = String(args.values["stop-held"]);
  const presentation = presentationOf(args.values);
  const target = { scope: "local-custody-store", root, seat: id };
  const question = `End held seat ${id}? Its agent stops and does not come back.`;
  const review: Report = { sections: [{ title: "End a held seat", blocks: [{ kind: "lines", lines: [question] }] }] };
  if (!await confirm(args, target, review, question)) return;
  const outcome = await stopHeldSeat(root, id);
  if (outcome.state === "not-held") throw new CommandFailure("refused", "TARGET_UNAVAILABLE", notHeld(id), { target });
  if (outcome.state === "unconfirmed")
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the custodian of held seat ${id} accepted the stop, but ${outcome.reason}; nothing was retried. \`cotal manager seats\` shows when it is gone.`, { target });
  const sentence = `Held seat ${id} ended. Its secrets and its authority were left for the next start of Manager ${outcome.instanceId} to retire.`;
  writeResult(presentation, { command: "manager", target, result: { kind: "manager-held-seat-stop", id, ended: true, instanceId: outcome.instanceId, secretsLeft: true, authorityLeft: true } },
    (): Report => ({ sections: [{ title: "Held seat ended", blocks: [{ kind: "lines", lines: [sentence] }] }] }));
}
