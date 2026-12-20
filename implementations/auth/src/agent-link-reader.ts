import {
  agentChainKey, agentIdentityKey, canonicalJson, EpEnvelopeError, parseAgentChainRecord, parseAgentIdentityRecord, parseAgentStartChain,
  type AgentChainEntry, type AgentIdentityRecord,
} from "@cotal-ai/core";
import { committedLinkOf } from "./agent-link-authority.js";
import { observeGate, readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";

/** One lifecycle of one agent: the coordinates a bearer and its grant row name. */
export interface LinkedRun {
  owner: string;
  actor: string;
  lifecycleUid: string;
}

/** Reads whether a lifecycle is the current committed link of a permanent agent ID. */
export interface LinkReader {
  /**
   * The agent ID this lifecycle is linked to, read fresh from the authority store. Undefined when
   * it has no committed link that is current. Never trusts an agent ID a bearer carries. Throws
   * {@link LinkUnreadable} when the store cannot be read or holds a row it cannot parse.
   */
  linkedAgent(run: LinkedRun): Promise<{ agentUid: string; linkSeq: number } | undefined>;
}

/** The sentence a refusal carries out of the auth service when a link cannot be read. */
export const LINK_UNREADABLE = "agent link could not be read";

/** A link that could not be read. Its message is {@link LINK_UNREADABLE}; `cause` keeps what failed. */
export class LinkUnreadable extends EpEnvelopeError {
  constructor(cause: unknown) {
    super("unavailable", LINK_UNREADABLE);
    this.cause = cause;
  }
}

/** A reader for a composition with no permanent agent links: it reads every lifecycle as unlinked,
 *  so every linked bearer and linked grant is refused. */
export const NO_AGENT_LINKS: LinkReader = Object.freeze({ linkedAgent: async () => undefined });

/** The reader over one space's registry. */
export function registryLinkReader(reg: LifecycleRegistry): LinkReader {
  return {
    async linkedAgent(run) {
      try {
        const link = await committedLinkOf(reg, run);
        if (!link) return undefined;
        const { authKv } = registryStores(reg);
        const key = agentIdentityKey(link.agentUid);
        const [identity, head, gate] = await Promise.all([
          authKv.get(key), readLifecycleHeadForOperation(reg, run.owner, run.actor), observeGate(reg, run.lifecycleUid),
        ]);
        if (!identity || identity.operation !== "PUT") return undefined;
        const record = parseAgentIdentityRecord(key, JSON.parse(new TextDecoder().decode(identity.value)));
        const current = record.state === "active" && record.owner === run.owner && record.linkSeq === link.linkSeq &&
          record.current.lifecycleUid === run.lifecycleUid && record.current.actor === run.actor;
        const live = head?.mapping.state === "active" && head.mapping.lifecycleUid === run.lifecycleUid && gate?.row.state === "open";
        return current && live ? { agentUid: record.agentUid, linkSeq: record.linkSeq } : undefined;
      } catch (error) {
        throw new LinkUnreadable(error);
      }
    },
  };
}

/**
 * An agent's identity record and its recorded chain, read by permanent ID, for a committed link
 * only. A link is committed once `agentlinkwinner.<agentUid>` exists, and the chain record and the
 * identity record are written before it. Undefined when no winner exists, whatever else is stored:
 * the first link has not committed. `startChain` is undefined for an ID that records none. The
 * chain is kept after the identity is revoked.
 *
 * Throws {@link LinkUnreadable} when a row is deleted or unparsable, and when the identity record's
 * current link is not the winner's run. The identity record moves before the winner does, so that
 * holds while a successor link is mid-commit, and it holds for good for a successor that can never
 * finish, such as one whose gate retired. Neither the earlier run's view nor the successor's is
 * returned then. This is a residual of that write order: the read fails closed.
 */
export async function readAgentChain(reg: LifecycleRegistry, agentUid: string):
  Promise<{ identity: AgentIdentityRecord; startChain: AgentChainEntry[] | undefined } | undefined> {
  const { authKv } = registryStores(reg);
  try {
    const identityKey = agentIdentityKey(agentUid), chainKey = agentChainKey(agentUid);
    const parse = (value: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value));
    const stored = async (key: string) => {
      const found = await authKv.get(key);
      if (found && found.operation !== "PUT") throw new Error("deleted private row");
      return found;
    };
    // The write order is chain, identity, winner, so the reads run the other way round.
    const winner = await stored(`agentlinkwinner.${agentUid}`);
    if (!winner) return undefined;
    const identity = await stored(identityKey);
    const chain = await stored(chainKey);
    const run = parse(winner.value);
    const field = (name: string): unknown => typeof run === "object" && run !== null ? Reflect.get(run, name) : undefined;
    if (!identity || field("agentUid") !== agentUid) throw new Error("winner row has no identity record");
    const record = parseAgentIdentityRecord(identityKey, parse(identity.value));
    if (field("lifecycleUid") !== record.current.lifecycleUid || field("actor") !== record.current.actor) {
      throw new Error("identity record names a link the winner row does not");
    }
    return { identity: record, startChain: chain ? parseAgentChainRecord(chainKey, parse(chain.value)).startChain : undefined };
  } catch (error) {
    throw new LinkUnreadable(error);
  }
}

/**
 * A managed row whose chain differs from the recorded chain of `agentUid` is an unreadable record.
 * The row's chain is read by the same parser as the record, so a hole, an extra field, an inherited
 * field or a getter is unreadable, and only then is it compared by canonical JSON.
 */
export function assertChainAgrees(agentUid: string, recorded: readonly AgentChainEntry[], rowChain: unknown): void {
  let row: AgentChainEntry[] | undefined;
  try { row = parseAgentStartChain(rowChain, agentUid); } catch { row = undefined; }
  if (row === undefined || canonicalJson(row) !== canonicalJson(recorded)) {
    throw new EpEnvelopeError("unavailable", "The managed row's start chain differs from the chain recorded for its permanent agent ID.");
  }
}

/** Admit a linked principal only while its link holds. `claimed` is the agent ID the bearer or grant
 *  row names; the reader's answer decides, and a read failure refuses with {@link LINK_UNREADABLE}. */
export async function assertLinkHolds(links: LinkReader, run: LinkedRun, claimed: string): Promise<void> {
  let link: Awaited<ReturnType<LinkReader["linkedAgent"]>>;
  // Any reader's failure is a link that could not be read, whatever reader the composition supplied.
  try { link = await links.linkedAgent(run); } catch (error) { throw error instanceof LinkUnreadable ? error : new LinkUnreadable(error); }
  if (link?.agentUid !== claimed)
    throw new EpEnvelopeError("permission-denied", "the permanent agent link this bearer names is not the current link");
}
