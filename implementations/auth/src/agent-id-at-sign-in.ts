import { randomBytes } from "node:crypto";
import { contractDigest, EpEnvelopeError, mintAgentUid } from "@cotal-ai/core";
import {
  agentLinkWasAdopted, agentLinkWasCommitted, agentRunState, bindAgentLinkIncarnation, boundAgentLink, readAgentLinkSwitch, reserveAgentLinkJournal,
} from "./agent-link-authority.js";
import type { LinkPlan, LinkTarget } from "./agent-link-rows.js";
import { findManagedActor, withManagedGrantTransaction, type ActorRow } from "./ledger.js";
import { activateLifecycleAtUid, readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { readRevocationTombstone } from "./managed-revocations.js";

type Run = { owner: string; actor: string; lifecycleUid: string };
type SignIn = { reg: LifecycleRegistry; dir: string; run: Run; row: ActorRow; managerInstance: string; now: number };
type Drawn = { agentUid: string; operationId: string };

/** What a journal records of a link drawn at a sign-in. It comes from the managed row and the head alone, so the same
 *  row gives the same journal again. */
function drawnPlan(target: LinkTarget, row: ActorRow, managerInstance: string): LinkPlan {
  return {
    ...target,
    authorization: {
      kind: "mint", principalRef: "auth-service", requestDigest: contractDigest({ ...target }),
      proofDigest: contractDigest({ v: 1, kind: "sign-in", ...target }),
    },
    custody: {
      incarnation: target.lifecycleUid,
      custodianId: row.custody && row.custody.kind !== "foreground" ? row.custody.instanceId : "foreground",
      managerInstance,
      originalDelegation: row.parent === undefined ? { kind: "independent" } : { kind: "started", parent: row.parent },
    },
    expectedIdentityRevision: 0, linkSeq: 1,
    ...(row.startChain !== undefined ? { startChain: row.startChain } : {}),
  };
}

/** Store the journal and then the binding, the one durable choice for the lifecycle. Of two sign-ins at once one
 *  binding is stored and both go on with it. */
async function bindDrawnLink({ reg, run, row, managerInstance }: SignIn, drawn: Drawn): Promise<LinkTarget> {
  // The binding rests on the lifecycle's own reservation, which activation writes.
  await activateLifecycleAtUid(reg, { ...run, managerInstance });
  const head = await readLifecycleHeadForOperation(reg, run.owner, run.actor);
  if (head?.mapping.state !== "active" || head.mapping.lifecycleUid !== run.lifecycleUid)
    throw new EpEnvelopeError("failed-precondition", "The agent's run ended while it signed in.");
  const target: LinkTarget = { space: registryStores(reg).space, ...drawn, ...run };
  const plan = drawnPlan(target, row, head.mapping.managerInstance);
  try {
    await reserveAgentLinkJournal(reg, plan);
    await bindAgentLinkIncarnation(reg, target, plan.authorization.proofDigest, plan.custody);
    return target;
  } catch (error) {
    if (!(error instanceof EpEnvelopeError) || (error.code !== "conflict" && error.code !== "failed-precondition")) throw error;
    const stored = await boundAgentLink(reg, run);
    if (stored === undefined) throw error;
    return stored;
  }
}

const unconfirmed = () => new EpEnvelopeError("failed-precondition",
  "This agent's permanent ID can't be confirmed from the space's records. Stop the agent and start it again. The new start gets a new ID.");

/** Whether a restore lost this link: the operator adopted the empty store and recorded exactly this link there, the store
 *  holds nothing newer of the run or the ID, and the ledger holds no removal of the lifecycle. */
async function lostToRestore({ reg, dir, run, now }: SignIn, recorded: Drawn): Promise<boolean> {
  return readRevocationTombstone(dir, run.owner, run.actor, run.lifecycleUid) === undefined &&
    await agentLinkWasAdopted(reg, { space: registryStores(reg).space, ...recorded, ...run }) &&
    await agentRunState(reg, run, now) === "unminted" && !await agentLinkWasCommitted(reg, recorded.agentUid);
}

/** The link of a row that records an ID. The row is held to exactly that ID, whatever the switch says. Without its binding
 *  the same ID is linked again only after a restore the operator adopted. Everything else is damage and refuses. */
async function linkRecordedId(at: SignIn, recorded: Drawn): Promise<void> {
  const { reg, run } = at;
  let bound = await boundAgentLink(reg, run);
  if (bound === undefined && !await lostToRestore(at, recorded)) {
    // A binding is stored before a root or an identity, so the one of a sign-in at the same time shows on a second look.
    bound = await boundAgentLink(reg, run);
    if (bound === undefined) throw unconfirmed();
  }
  const link = bound ?? await bindDrawnLink(at, recorded);
  if (link.agentUid !== recorded.agentUid || link.operationId !== recorded.operationId) throw unconfirmed();
}

/**
 * Bind a managed agent's lifecycle to a permanent agent ID before its root is minted or released (SPEC 13.1). The
 * authority draws the ID: nobody asks for one and nobody can name one. The root mint commits the link, and `record`
 * then stores the ID on the managed row, before the exchange releases a bearer. Undefined when this sign-in gives no
 * ID: the switch is off, the run has ended, or no managed row of this version stands for the lifecycle.
 */
export async function bindAgentIdAtSignIn(reg: LifecycleRegistry, dir: string, run: Run, managerInstance: string, now = Date.now()):
  Promise<{ record: () => void } | undefined> {
  const row = findManagedActor(dir, run.owner, run.actor);
  if (row?.lifecycleUid !== run.lifecycleUid || row.custody === undefined) return undefined;
  const at: SignIn = { reg, dir, run, row, managerInstance, now };
  if (row.agentUid !== undefined && row.linkOperationId !== undefined) {
    await linkRecordedId(at, { agentUid: row.agentUid, operationId: row.linkOperationId });
    return { record: () => {} };
  }
  let link = await boundAgentLink(reg, run);
  if (link === undefined) {
    if (!(await readAgentLinkSwitch(reg)).enabled) return undefined;
    // The root mint says why an ended run gets no credential. It gets no ID either.
    if (await agentRunState(reg, run, now) === "ended") return undefined;
    link = await bindDrawnLink(at, { agentUid: mintAgentUid(), operationId: randomBytes(16).toString("hex") });
  }
  const { agentUid, operationId } = link;
  return { record: () => { withManagedGrantTransaction(dir, tx => tx.recordAgentId(run, { agentUid, linkOperationId: operationId })); } };
}
