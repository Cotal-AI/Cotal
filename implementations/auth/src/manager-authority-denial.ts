/**
 * Why `POST /manager-service-authority` answered 403, for the refusals a starting Manager can meet
 * and that have a next step of their own. The answer carries the kind as `refusal` beside its `error`
 * sentence and says no more than that sentence does. The field is optional: another request may be
 * refused for the same reason without it. A reader chooses its next step from the kind, never from
 * the wording, and treats a missing or unknown kind as a refusal it cannot explain.
 */
import { EpEnvelopeError } from "@cotal-ai/core";

/** `instance-retired` answers `prepare` and nothing else, and only the owner of an instance that
 *  `endOwnManagers` ended: the computer may register once more, under a new identity. */
const MANAGER_AUTHORITY_DENIALS = ["scope-missing", "instance-owned-by-another", "instance-retired"] as const;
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
