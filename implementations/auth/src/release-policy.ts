import { EpEnvelopeError, type EpEffectOutcome } from "@cotal-ai/core";

export type ReleaseSubject =
  | { kind: "person"; owner: string }
  | { kind: "chat-session"; owner: string }
  | { kind: "agent"; owner: string; actor: string; lifecycleUid: string }
  /** A managed agent before admission records its lifecycle. */
  | { kind: "new-agent"; owner: string; parent: string };

export interface ReleasePolicy {
  /** Before minting, rotating or stamping a credential. */
  admit(subject: ReleaseSubject): Promise<void>;
  /** After issuance is recorded and before handing out the credential. */
  release(subject: ReleaseSubject): Promise<void>;
}

export type CredentialRelease = { policy: ReleasePolicy; subject: ReleaseSubject };

export class IssuanceFenced extends Error {
  readonly retryAfterSeconds = 2;

  constructor(readonly outcome?: EpEffectOutcome) {
    super("An access change is in progress. Try again in 2 seconds.");
    this.name = "IssuanceFenced";
  }
}

export class NotAMember extends EpEnvelopeError {
  constructor(kind: ReleaseSubject["kind"]) {
    super("permission-denied", kind === "agent" || kind === "new-agent"
      ? "The owner of this agent isn't a member of this space."
      : "This account isn't a member of this space.");
    this.name = "NotAMember";
  }
}

export class StartersUnknown extends EpEnvelopeError {
  constructor() {
    super("permission-denied", "The starters of this agent aren't recorded, so its access can't be checked. A person can start it again.");
    this.name = "StartersUnknown";
  }
}

/** Managed admission answers with an endpoint code and a fresh start after a spent observation. */
export async function assertManagedReleaseAdmission(policy: ReleasePolicy, subject: Extract<ReleaseSubject, { kind: "person" | "new-agent" }>): Promise<void> {
  try {
    await policy.admit(subject);
  } catch (error) {
    if (error instanceof IssuanceFenced) throw new EpEnvelopeError("unavailable", subject.kind === "new-agent"
      ? "An access change is in progress. Start the agent again in a moment." : error.message);
    throw error;
  }
}

/** An answer that hands a person's access to a host, or decides about it: the policy is asked before the
 *  work and again before the answer goes out. A fence raised by the second look says that the effect is
 *  unknown, because the work ran. */
export async function releasedToPerson<T>(policy: ReleasePolicy | undefined, owner: string, work: () => Promise<T>): Promise<T> {
  if (policy === undefined) return work();
  const subject = { kind: "person", owner } as const;
  const asked = async (look: Promise<void>, outcome: EpEffectOutcome) => {
    try { await look; }
    catch (error) { throw error instanceof IssuanceFenced ? new IssuanceFenced(outcome) : error; }
  };
  await asked(policy.admit(subject), "not-executed");
  const answer = await work();
  await asked(policy.release(subject), "unknown");
  return answer;
}
