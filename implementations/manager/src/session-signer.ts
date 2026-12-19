import { RotatingSigner, SESSION_GRANT_MAX_TTL_MS, generationAnchor, newArtifactSigner, type SignerAnchor } from "@cotal-ai/core";
import { MANAGER_ENDPOINT } from "./manager-service-contract.js";

/** How long a failed publish holds off the next attempt, so a signature does not retry it each time. */
const PUBLISH_RETRY_MS = 60_000;

/** What the session plane needs from its signing key. An interface, so a caller built against the
 *  published package can hand its signer to a manager loaded from another copy of this module. */
export interface SessionSigner {
  /** The key id grants are signed under now. */
  readonly keyId: string;
  sign(input: Uint8Array): Uint8Array;
  /** An anchor this process holds, for its own checks. A verifier elsewhere reads the status. */
  resolve(keyId: string): SignerAnchor | undefined;
  /** The anchors the status carries now: every generation still inside its overlap. */
  anchors(now?: number): SignerAnchor[];
  /** Renew when due, publishing the next anchor before the next key signs. */
  renew(publish: (anchors: SignerAnchor[]) => Promise<void>, now?: number): Promise<string | undefined>;
  /** Record the anchor list this manager's status was last written with. Whoever writes the status
   *  calls it once the write is acknowledged. `sign` refuses under a key that list does not name. */
  notePublished(anchors: readonly SignerAnchor[]): void;
}

/**
 * The key that signs this Manager's session grants (SPEC 13.6), and the anchors a verifier reads
 * for it from the Manager's service status.
 *
 * A generation's anchor is in the status before that generation signs. The first one rides in the
 * registration's first status. A later one is minted, published with the anchors still inside
 * their overlap, and only then adopted. When the publish fails the minted generation is dropped
 * and the current one keeps signing until its own window ends.
 *
 * The signer keeps the key ids of the last anchor list the status was written with, as the writer
 * of the status reports them through `notePublished`. A key outside that list does not sign,
 * because a verifier could not check what it signed. A write that drops a key still in use
 * therefore fails at the next signature.
 */
export class ManagerSessionSigner implements SessionSigner {
  readonly #rotating: RotatingSigner;
  #renewing: Promise<string | undefined> | undefined;
  #retryAt = 0;
  #published: ReadonlySet<string> = new Set();

  /** `ownerId` names the key ids, as the session-ledger identity always has. */
  constructor(ownerId: string, now = Date.now()) {
    const base = `mgr-sessions-${ownerId.slice(0, 12)}`;
    this.#rotating = new RotatingSigner((seq, at) => {
      const keyPair = newArtifactSigner();
      const keyId = seq === 0 ? base : `${base}-g${seq}`;
      return {
        keyId,
        keyPair,
        anchor: generationAnchor({
          keyId, publicKey: keyPair.publicKey, owner: MANAGER_ENDPOINT, roles: ["sessions"],
          scope: { sessions: [MANAGER_ENDPOINT] }, now: at, ttlMs: SESSION_GRANT_MAX_TTL_MS,
        }),
      };
    }, now);
  }

  get keyId(): string {
    return this.#rotating.current().keyId;
  }

  sign(input: Uint8Array): Uint8Array {
    const current = this.#rotating.current();
    if (!this.#published.has(current.keyId))
      throw new Error(`session signing key ${current.keyId} has no anchor in this manager's service status, so nothing it signed could be verified`);
    return current.keyPair.sign(input);
  }

  notePublished(anchors: readonly SignerAnchor[]): void {
    this.#published = new Set(anchors.map((anchor) => anchor.keyId));
  }

  resolve(keyId: string): SignerAnchor | undefined {
    return this.#rotating.resolve(keyId);
  }

  anchors(now = Date.now()): SignerAnchor[] {
    this.#rotating.prune(now);
    return this.#rotating.generations().map((generation) => generation.anchor);
  }

  /**
   * Renew when the signing generation has reached its renewal point. `publish` writes the anchor
   * list to the status, reports it through `notePublished`, and throws when the write did not land. Resolves the new key id, or
   * undefined when nothing was due or a failed publish is still holding off. One renewal runs at a
   * time: a second caller gets the one in flight.
   */
  renew(publish: (anchors: SignerAnchor[]) => Promise<void>, now = Date.now()): Promise<string | undefined> {
    if (this.#renewing) return this.#renewing;
    if (!this.#rotating.renewalDue(now) || now < this.#retryAt) return Promise.resolve(undefined);
    const next = this.#rotating.mintNext(now);
    const run = (async () => {
      try {
        await publish([...this.anchors(now), next.anchor]);
      } catch (error) {
        this.#retryAt = now + PUBLISH_RETRY_MS;
        throw error;
      }
      this.#rotating.adopt(next, now);
      return next.keyId;
    })();
    this.#renewing = run;
    void run.then(() => { this.#renewing = undefined; }, () => { this.#renewing = undefined; });
    return run;
  }
}

/** What a remote manager's caller hands over beside its host-issued material. */
export interface RemoteSessionSigner {
  /** The session signing key whose anchors the caller put in the registration's first status. The
   *  caller tells it so with `notePublished` once that registration is acknowledged. When absent
   *  the manager makes its own and publishes its anchor before the session plane stands. */
  sessionSigner?: SessionSigner;
}
