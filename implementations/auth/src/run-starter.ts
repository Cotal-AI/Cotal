import { EpEnvelopeError, type EpCaller, type RunStarter } from "@cotal-ai/core";
import { readAgentLinkSwitch, readIdentityNaming } from "./agent-link-authority.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import { loadActorLedger } from "./ledger.js";

type Run = { owner: string; actor: string; lifecycleUid: string };

const unavailable = () => new EpEnvelopeError("unavailable", "The run's starter could not be resolved.");

/** The identity lookup, with every damaged row and failed read refused as `unavailable`. */
async function naming(reg: LifecycleRegistry, run: Run) {
  try { return await readIdentityNaming(reg, run); } catch { throw unavailable(); }
}

/** The ledger read of the person branch. A caller may supply its own to stand in for the disk. */
type LedgerReader = (dir: string) => Promise<ReturnType<typeof loadActorLedger>>;

/** The person keys that own a live interactive ledger row of this lifecycle UID. A row is live while
 *  it exists, since a revocation deletes it. A missing ledger directory is an empty ledger and a row
 *  that cannot be read throws. Rows are matched by lifecycle UID only, never by owner and actor. */
async function interactiveOwners(dir: string, lifecycleUid: string, read: LedgerReader): Promise<ReadonlySet<string>> {
  const rows = (await read(dir)).filter(row => row.kind === "interactive" && row.lifecycleUid === lifecycleUid);
  return new Set(rows.map(row => row.owner));
}

/**
 * The entity the start chains of a run's spawns begin with, resolved once at admission from the
 * admitting caller's lifecycle UID (SPEC 14.8).
 *
 * The identity record decides whether an agent names the lifecycle. The lifecycle's binding row
 * leads to it: with no binding no record names the lifecycle, and with one the binding gives the
 * agent UID whose `agentid.<agentUid>` record is read. An active record that names the lifecycle
 * gives that agent, and a revoked one gives no starter. When none names it, the lifecycle's ledger
 * rows are read and then the identity lookup is repeated: a record that now names the lifecycle
 * refuses the admission, and otherwise the owner of a live interactive row of the lifecycle is the
 * person, or there is no starter. A ledger that cannot be read, a damaged row and a failed read
 * refuse the admission as `unavailable`, as do two person keys that own a live row of one lifecycle.
 *
 * No scan of `agentid.*` is needed to find a second record that names the lifecycle. The binding is
 * created once per lifecycle, before any link commit, and is never rewritten (`createExact` in
 * `bindAgentLinkIncarnation`). The only writer of an identity record's current link is
 * `commitIdentity`, which the commit reaches only through `boundJournal` for that binding. So at most
 * one record can name a lifecycle UID, and the binding finds it. A second writer of `agentid.*`
 * must keep that true or bring the scan.
 */
export async function resolveRunStarter(
  reg: LifecycleRegistry, dir: string, caller: EpCaller, readLedger: LedgerReader = async (d) => loadActorLedger(d),
): Promise<RunStarter | undefined> {
  const run = { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid };
  const agent = await naming(reg, run);
  if (agent) return agent.state === "active" ? { kind: "agent", id: agent.agentUid } : undefined;
  let owners: ReadonlySet<string>;
  try { owners = await interactiveOwners(dir, run.lifecycleUid, readLedger); } catch { throw unavailable(); }
  if (await naming(reg, run) || owners.size > 1) throw unavailable();
  const [person] = owners;
  return person === undefined ? undefined : { kind: "person", id: person };
}

/**
 * The starter resolver an admission receives. It reads the agent link switch first: while the switch
 * is off it returns no starter and reads nothing else, and a switch read that refuses or fails
 * refuses the admission as `unavailable`.
 */
export function runStarterOf(reg: LifecycleRegistry, dir: string): (caller: EpCaller) => Promise<RunStarter | undefined> {
  return async (caller) => {
    let enabled: boolean;
    try { ({ enabled } = await readAgentLinkSwitch(reg)); } catch { throw unavailable(); }
    return enabled ? resolveRunStarter(reg, dir, caller) : undefined;
  };
}
