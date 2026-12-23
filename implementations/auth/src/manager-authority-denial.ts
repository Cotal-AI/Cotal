/**
 * Why `POST /manager-service-authority` answered 403, for the refusals with a next step of their own.
 * The answer carries the kind as `refusal` beside its `error` sentence and says no more than that
 * sentence does. Every other refusal carries none. A reader chooses its next step from the kind,
 * never from the wording, and treats a missing or unknown kind as a refusal it cannot explain.
 */
import { EpEnvelopeError } from "@cotal-ai/core";

const MANAGER_AUTHORITY_DENIALS = ["scope-missing", "instance-owned-by-another"] as const;
export type ManagerAuthorityDenialKind = (typeof MANAGER_AUTHORITY_DENIALS)[number];

/** A `permission-denied` refusal whose {@link ManagerAuthorityDenialKind} the route answers. */
export class ManagerAuthorityDenied extends EpEnvelopeError {
  constructor(readonly refusal: ManagerAuthorityDenialKind, message: string) {
    super("permission-denied", message);
  }
}

/** The kind `value` names, or `undefined` for anything else, such as an older host's answer. */
export function managerAuthorityDenialKind(value: unknown): ManagerAuthorityDenialKind | undefined {
  return MANAGER_AUTHORITY_DENIALS.find((kind) => kind === value);
}
