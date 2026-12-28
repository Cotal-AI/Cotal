/** How long an OpenCode 2.x server may take until the agent's session. */
export const OPENCODE_BOOT_TIMEOUT_MS = 120_000;
/**
 * The same for 1.x. With a plugin configured, a 1.x server answers nothing until it has installed its
 * own plugin package in every config folder that lacks it. On a fresh home 1.19.6 needs about 110s of
 * one core for that, after up to 60s for the lock an interrupted install left. Stopping the server
 * starts the install over, so a limit shorter than the install fails every launch.
 */
export const OPENCODE1_BOOT_TIMEOUT_MS = 300_000;
/** Let the launcher stop its server and report the boot failure before the manager settles. */
export const OPENCODE_READINESS_TIMEOUT_MS = OPENCODE1_BOOT_TIMEOUT_MS + 5_000;
