import { registry, type Command } from "@cotal-ai/core";
import { serverFlag, spaceFlag } from "@cotal-ai/workspace";
import { browserUse, serveOptions, SERVE_FLAGS, USAGE } from "./cli.js";

/**
 * `@cotal-ai/browser-use`: hosted Browser Use browsers as a registered Cotal endpoint, as an
 * operator-installed CLI extension. `cotal ext add @cotal-ai/browser-use` makes `cotal browser-use`
 * appear in help, completion and dispatch. Self-registers into the shared core Registry on import.
 */
const browserUseCommand: Command = {
  kind: "command",
  name: "browser-use",
  group: "Integrations",
  summary: "Browser Use: a registered endpoint that lets granted agents drive hosted browsers while a person watches",
  usage: USAGE,
  positionals: "<subcommand> …",
  prepareMeshTarget: false,
  subcommands: [{ name: "serve", summary: "register the endpoint and serve it until interrupted, then stop every browser it opened", usage: USAGE, flagNames: [...SERVE_FLAGS], prepareMeshTarget: false }],
  validate: (args) => { serveOptions(args); },
  flags: [
    { name: "key-file", type: "string", value: "<path>", description: "a private 0600 file holding the Browser Use API key", completion: "files" },
    { name: "endpoint", type: "string", value: "<name>", description: "the reverse-DNS endpoint name, in a namespace you own" },
    { name: "lease", type: "string", value: "<s>", description: "seconds a session lives without a call from its caller (default 180)" },
    { name: "max-sessions", type: "string", value: "<n>", description: "open sessions this server allows at once (default 2)" },
    { name: "max-run-cost", type: "string", value: "<usd>", description: "Browser Use's model and search budget for each run, in USD (default 1)" },
    { name: "model", type: "string", value: "<id>", description: "the Browser Use model for every run (default: the project's default)" },
    { name: "release-start", type: "string", value: "<id>", description: "release a run start that got no definite answer, only once Browser Use positively shows every run from it ended and every browser of its session stopped, or that it never accepted the start" },
    spaceFlag,
    serverFlag,
  ],
  run: browserUse,
};
registry.register(browserUseCommand);

export { BrowserUseApi, BrowserUseError, BROWSER_USE_ORIGIN, readKeyFile, type RunId, type RunSummary, type SessionId } from "./api.js";
export { BrowserUseSessions, type Caller, type RunArgs, type SessionChange, type SessionLimits, type SessionOptions, type WatchedSession } from "./sessions.js";
export type { CustodyEntry, CustodyStore } from "./custody.js";
export {
  browserUseClusterArtifacts, browserUseClusterDocument, browserUseCommandDefs, browserUseContractArtifactValues, commandsFor,
  BROWSER_USE_CLUSTER_URN, BROWSER_USE_COMMANDS, DRIVE_CAPABILITY, WATCH_CAPABILITY, type BrowserUseSessionsFor,
} from "./contract.js";
export {
  assertBrowserUseEndpointName, registerBrowserUseEndpoint, renewalDelayMs, runBrowserUseEndpoint,
  type BrowserUseEndpointHandle, type BrowserUseRegistration, type BrowserUseServeBundle,
} from "./serve.js";
export { serveBrowserUseUserAuth } from "./user-auth-serve.js";
