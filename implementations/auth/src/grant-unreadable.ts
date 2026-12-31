/** The sentence a refusal carries out of the auth service when an actor grant cannot be read. */
export const GRANT_UNREADABLE = "actor grant could not be read";

/** A grant file that could not be read, or whose content contradicts its own path. Its message names
 *  the file, so it stays in the service's own log and never rides a reply out of the service. */
export class GrantUnreadable extends Error {}

/** A file-system failure met while reading a grant or chat-session file, with its message unchanged. */
export function grantReadFailure(e: unknown): GrantUnreadable {
  return new GrantUnreadable(e instanceof Error ? e.message : String(e), { cause: e });
}
