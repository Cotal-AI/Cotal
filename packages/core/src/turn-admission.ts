/**
 * Held turns (SPEC 13.23.3, proposed): what a hosting Manager and its seat exchange for a Session turn
 * that carries attachments.
 *
 * The owner gives the turn with the Manager command `admit-turn`. The seat holds it: a `held` turn
 * counts toward the queue's bound but the agent never takes it. The owner presents the Manager's
 * statements with `attach-accept` and then calls `release-turn`. The seat reads each attempt the turn
 * names as its `to`. When every one is readable the turn becomes `queued`; when one is not, the turn
 * ends `refused` and the seat cancels its attempts. A turn still `held` {@link TURN_HELD_MS} after the
 * seat queued it ends `refused`, `not released`.
 *
 * Every step on the seat is keyed by the operation's identity, the caller's principal and lifecycle and
 * `requestId`, so two caller lifecycles that choose the same `requestId` are two operations.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import type { TurnImage } from "./agent-endpoint-schema.js";
import type { ArtifactAttemptEnd } from "./artifacts-contract.js";
import type { EpErrorCode } from "./endpoint-error.js";

/** The Manager command that gives a seat a turn carrying attachments, held until it is released. */
export const ADMIT_TURN_COMMAND = "admit-turn";
/** The Manager command that makes a held turn runnable once the seat can read every attachment. */
export const RELEASE_TURN_COMMAND = "release-turn";
/** How long a turn may stay `held` before it ends `refused`, `not released`. */
export const TURN_HELD_MS = 15 * 60_000;
/** The reason a held turn ends with when no release came within {@link TURN_HELD_MS}. */
export const TURN_NOT_RELEASED = "not released";
/** The most operations a seat's admission ledger holds. */
export const ADMISSION_LEDGER_MAX = 256;
/** The most attempts one admitted turn names. */
export const ADMIT_TURN_MAX_ATTEMPTS = 16;
/** A caller-chosen `requestId`. */
export const ADMISSION_REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** The detail kind of a `release-turn` refused because the seat could not read some of the turn's
 *  attempts: `{ kind, attemptIds }`, the attempts that were not readable. */
export const TURN_ATTEMPTS_UNREADABLE_DETAIL = "ai.cotal.turn.attempts-unreadable";

/** One admission operation on a seat: who asked, from which lifecycle, and the id they chose. The seat
 *  is itself, so this is the whole key on the seat's side. */
export interface AdmissionIdentity {
  readonly caller: ArtifactAttemptEnd;
  readonly requestId: string;
}

/** The ledger key of an operation. Owner, actor, lifecycle and `requestId` all take part, so two
 *  lifecycles of one principal that pick the same `requestId` never share an entry. */
export function turnAdmissionKey(identity: AdmissionIdentity): string {
  const { caller, requestId } = identity;
  return JSON.stringify([caller.owner, caller.actor, caller.lifecycleUid, requestId]);
}

/** The turn as the Manager hands it to the seat. */
export interface AdmittedTurn {
  readonly text: string;
  readonly images?: readonly TurnImage[];
  readonly attempts: readonly string[];
}

/** `sha256:<hex>` over the canonical form of `{ text, attempts, images? }` as handed to the seat. */
export function turnDigestOf(turn: AdmittedTurn): string {
  const body = { text: turn.text, attempts: [...turn.attempts], ...(turn.images?.length ? { images: turn.images } : {}) };
  return `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
}

/** A frame the Manager sends on a seat's admission channel. `admit` hands the turn over, `release`
 *  asks the seat to check readiness, `ask` reads the ledger, and `settled` says the Manager recorded
 *  the operation's final outcome. */
export type AdmissionFrame =
  | { readonly op: "admit"; readonly identity: AdmissionIdentity; readonly turn: AdmittedTurn }
  | { readonly op: "release"; readonly identity: AdmissionIdentity }
  | { readonly op: "ask"; readonly identity: AdmissionIdentity }
  | { readonly op: "settled"; readonly identity: AdmissionIdentity };

/** Where one operation stands in the seat's ledger. `released` is present once a release decided the
 *  outcome: `queued` when every attempt was readable, `refused` when one was not. */
export type AdmissionEntry =
  | { readonly state: "held"; readonly id: string }
  | { readonly state: "queued"; readonly id: string; readonly released?: true }
  | { readonly state: "cancelled"; readonly id: string; readonly released?: true }
  | { readonly state: "refused"; readonly code: EpErrorCode; readonly message: string; readonly id?: string; readonly unreadable?: readonly string[]; readonly released?: true };

/** The seat's answer to one frame. Every answer names the seat's process. `entry: "none"` means the
 *  process never received the operation. `error` is a refusal the seat did not record. */
export type AdmissionAnswer =
  | { readonly runtimeId: string; readonly entry: AdmissionEntry | "none" }
  | { readonly runtimeId: string; readonly error: { readonly code: EpErrorCode; readonly message: string } };

/** A seat's admission channel as its Manager reaches it: one ordered exchange of a frame for the
 *  seat's answer. `runtimeId` is the seat process the channel was created for. */
export interface TurnAdmissionPort {
  readonly runtimeId: string;
  exchange(frame: AdmissionFrame): Promise<AdmissionAnswer>;
}
