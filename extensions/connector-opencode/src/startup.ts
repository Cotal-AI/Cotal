/** OpenCode 1 can spend several minutes installing its own dependencies in a fresh home. */
export const opencodeBootTimeoutMs = (line: 1 | 2): number => line === 1 ? 400_000 : 120_000;
export const OPENCODE_SLOW_START_NOTICE = "OpenCode is still starting. If this is its first start, setup can take a few minutes.";
export const OPENCODE_MODEL_MISSING = "[cotal-model-missing]";
/** A pin is never replaced by another program, and never started by its name: Windows would look in the project folder first. */
export const opencodePinMissing = (pin: string): string => `COTAL_OPENCODE_BIN names "${pin}", which is not on PATH. Set it to the full path of the OpenCode program.`;
/** Let the launcher stop its server and report the boot failure before the manager settles. */
export const OPENCODE_READINESS_TIMEOUT_MS = opencodeBootTimeoutMs(1) + 5_000;
