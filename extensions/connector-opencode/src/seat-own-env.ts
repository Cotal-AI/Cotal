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
export const SEAT_DATA_ENV = "XDG_DATA_HOME";
export const SEAT_CREDENTIAL_PROOF_ENV = "COTAL_OPENCODE_CREDENTIAL_LIFECYCLE";
export const SEAT_CREDENTIAL_REFUSAL_ENV = "COTAL_OPENCODE_CREDENTIAL_REFUSAL";

const SEAT_OWN_ENV = [SEAT_CONFIG_ENV, SEAT_USERNAME_ENV, SEAT_DB_ENV];

/** `env` without the seat's own names, matched case-insensitively as the allow-list copy is. */
export function withoutSeatOwnEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SEAT_OWN_ENV.some((own) => own.toLowerCase() === name.toLowerCase())));
}

/** Remove every casing before assigning the private data path. Other launch modes keep their data root. */
export function withoutCredentialEnv(env: NodeJS.ProcessEnv, privateData: boolean): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => {
    const key = name.toUpperCase();
    return key !== SEAT_CREDENTIAL_PROOF_ENV && key !== SEAT_CREDENTIAL_REFUSAL_ENV && (!privateData || (key !== SEAT_DATA_ENV && key !== SEAT_DB_ENV));
  }));
}

/** The inline config's skill folders in the shape the resolved OpenCode line reads. The 2.x line
 *  documents `skills` as a list of folders, which is what a launch writes; the 1.x line documents
 *  `skills.paths`. The launcher is the first point that knows the line, because it reads it from
 *  `opencode --version` of the binary it is about to start, so the launch writes one shape and this
 *  converts it. A config with no skill folders is returned unchanged. */
export function seatSkillsForLine(config: Record<string, unknown>, line: 1 | 2): Record<string, unknown> {
  const skills = config.skills;
  if (!Array.isArray(skills) || skills.length === 0 || line === 2) return config;
  return { ...config, skills: { paths: [...skills] } };
}
