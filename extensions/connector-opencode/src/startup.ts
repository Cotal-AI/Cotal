/** OpenCode 1 can spend several minutes installing its own dependencies in a fresh home, and answers no
 *  request while it does. Stopping it starts the installation over, so it gets the whole time. */
export const opencodeBootTimeoutMs = (line: 1 | 2): number => line === 1 ? 400_000 : 120_000;
export const OPENCODE_SLOW_START_NOTICE = "OpenCode is still starting. If this is its first start, setup can take a few minutes.";
export const OPENCODE_MODEL_MISSING = "[cotal-model-missing]";
export const OPENCODE_SIGNED_OUT = "[cotal-provider-signed-out]";
/** Why OpenCode can't use `model`, `provider/model`, and what to do. A server that is running needs the new start too: it reads the
 *  sign-ins at its start. */
export const signedOutSentence = (model: string): string =>
  `OpenCode isn't signed in to ${model.slice(0, model.indexOf("/"))}, so it can't use model ${JSON.stringify(model)}. Run \`opencode auth login\`, then start the agent again`;
/** What the plugin writes on a line of its own when it refuses the chosen model, and what the launcher says then. The folder decides what
 *  OpenCode offers, and `cotal models` may read another one. */
export const MODEL_REFUSALS: ReadonlyMap<string, (model: string) => string> = new Map([
  [OPENCODE_MODEL_MISSING, (model: string) => `OpenCode doesn't offer model ${JSON.stringify(model)} in this agent's folder. To see models, run \`cotal models -H opencode\` (model)`],
  [OPENCODE_SIGNED_OUT, (model: string) => `${signedOutSentence(model)} (model)`],
]);
export const OPENCODE_UNLOADED = "OpenCode unloaded the Cotal plugin without a replacement; the seat is exiting";
export const OPENCODE_NOT_RECOVERED = "OpenCode did not recover the Cotal plugin after replacement failed; the seat is exiting";
/** Why the plugin ends an agent that was running, each on a line of its own. The launcher repeats these sentences and no other
 *  line of the server's output. */
export const SEAT_ENDINGS: readonly string[] = [OPENCODE_UNLOADED, OPENCODE_NOT_RECOVERED];
/** Let the launcher stop its server and report the boot failure before the manager settles. */
export const OPENCODE_READINESS_TIMEOUT_MS = opencodeBootTimeoutMs(1) + 5_000;
