/**
 * The three environment names a launch sets for the seat itself: the inline config, and the user name and
 * database of the server the seat runs. Each launch step that assigns one takes its name from here, and the
 * environment the model list, the command catalog and a launch are built from drops them, so an operator's
 * `spawn.env` entry for one reaches none of them. This module has no imports and no side effects, so the
 * launcher and the connector can both load it.
 */
export const SEAT_CONFIG_ENV = "OPENCODE_CONFIG_CONTENT";
export const SEAT_USERNAME_ENV = "OPENCODE_SERVER_USERNAME";
export const SEAT_DB_ENV = "OPENCODE_DB";

const SEAT_OWN_ENV = [SEAT_CONFIG_ENV, SEAT_USERNAME_ENV, SEAT_DB_ENV];

/** `env` without the seat's own names, matched case-insensitively as the allow-list copy is. */
export function withoutSeatOwnEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SEAT_OWN_ENV.some((own) => own.toLowerCase() === name.toLowerCase())));
}
