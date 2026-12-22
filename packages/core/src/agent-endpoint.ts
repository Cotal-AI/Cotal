/**
 * The `agent` endpoint, revision 19 (SPEC 13.22): the fixed command set an agent serves about itself
 * on the principal route (SPEC 13.21). `prompts`, `prompt` and `prompt-answer` serve the questions
 * an agent's harness stops to ask: a tool permission, a question, a plan, a form. `commands` lists
 * the harness commands and skills the agent runs, `command` queues one, `command-cancel` cancels a
 * queued one and `command-state` reads how far one got. `turn` queues the owner's own words as a
 * turn on the same queue. `interrupt` stops the turn the agent is running. `usage` reads what the
 * harness reports about its context window and cost. `set-model` switches the model or the variant
 * the harness runs from its next turn. `set-name` changes the agent's display name, and `set-label`
 * the label it shows in place of that name. `sent` lists what the owner sent it this endpoint open,
 * and `sent-item` reads one item's words, answer and state. `steer` hands the owner's words to the
 * turn the agent is running, for the run the owner is looking at. `session-steer` hands them once to
 * the harness's session where the harness cannot pin them to one turn. `turn-now` stops the turn the agent
 * is running and puts the owner's new or queued turn ahead of ordinary work. `queue` reads the take
 * order and `queue-move` reorders a queued turn within its part. `options` and `set-option` read and
 * change the harness's session settings. `native-controls` reads the harness's native controls (its
 * MCP servers, extensions, saved sessions and the like) as closed typed rows, `native-action` acts on
 * one row, and `native-action-state` reads how far an action got. `model-choices` searches the
 * model and variant IDs available to the running harness. `mcp-templates`, `mcp-change` and
 * `mcp-change-state` add, enable, disable and remove an MCP server of any transport.
 *
 * The names, bounds, types and schemas live in the node-free `agent-endpoint-schema.ts`; this module
 * adds what needs Node's hashing: the synchronous prompt digest, the compiled contracts, the cluster
 * document and its artifacts, and the browser contract source.
 */
import { contractDigest } from "./canonical.js";
import { buildClusterArtifacts, buildClusterDocument, type ClusterDocument } from "./endpoint-cluster.js";
import type { ContractClosureManifest } from "./contract-manifest.js";
import { compileContract, serviceContractTable, singleDocumentClosure, type CompiledContract } from "./schema-profile.js";
import type { BrowserContractSource } from "./browser-validators-build.js";
import { AGENT_CLUSTER_REVISION, AGENT_CLUSTER_URN, AGENT_CMD_TURN_NOW, AGENT_COMMANDS, AGENT_TURN_NOW_R13_INPUT_SCHEMA, type PromptContent } from "./agent-endpoint-schema.js";
import { AGENT_NATIVE_CONTROLS_INPUT_SCHEMA, AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA } from "./agent-native-schema.js";

export * from "./agent-endpoint-schema.js";

/** The digest of a prompt's content: `sha256:<hex>` over its RFC 8785 canonical JSON. A reader
 *  recomputes it over the content it received, and renders or answers nothing on a mismatch.
 *  `agentPromptDigestAsync` computes the same digest with Web Crypto. */
export function agentPromptDigest(content: PromptContent): string {
  return contractDigest(content);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const TABLE = serviceContractTable(AGENT_COMMANDS);

/** The compiled input and output pair per command, compiled on first access. */
export const AGENT_CONTRACTS = TABLE.contracts;

const LEGACY_NATIVE_CONTROLS = serviceContractTable([{
  name: "native-controls", input: AGENT_NATIVE_CONTROLS_INPUT_SCHEMA, output: AGENT_NATIVE_CONTROLS_LEGACY_OUTPUT_SCHEMA,
}]).contracts;

/** Legacy is the common contract. The current pin needs both runtime discovery and reader opt-in. */
export function nativeControlsContractFor(opts?: { seatOutputDigest?: string; readerAccepts?: undefined }):
  Readonly<{ input: CompiledContract; output: CompiledContract }>;
export function nativeControlsContractFor(opts: { seatOutputDigest?: string; readerAccepts?: readonly string[] }):
  Readonly<{ input: CompiledContract; output: CompiledContract }> | undefined;
export function nativeControlsContractFor(opts: { seatOutputDigest?: string; readerAccepts?: readonly string[] } = {}):
  Readonly<{ input: CompiledContract; output: CompiledContract }> | undefined {
  const current = AGENT_CONTRACTS["native-controls"]!;
  const legacy = LEGACY_NATIVE_CONTROLS["native-controls"]!;
  if (opts.readerAccepts === undefined) return legacy;
  if (opts.seatOutputDigest === current.output.closureDigest && opts.readerAccepts.includes(opts.seatOutputDigest)) return current;
  // A seat advertising the current digest also serves the legacy pin.
  if ((opts.seatOutputDigest === current.output.closureDigest || opts.seatOutputDigest === legacy.output.closureDigest) &&
      opts.readerAccepts.includes(legacy.output.closureDigest)) return legacy;
  return undefined;
}

let turnNowText: (typeof AGENT_CONTRACTS)[string] | undefined;

/** The original text-only pin for a `turn-now` call that must also reach revision 13 agents. */
export function turnNowTextContract(): Readonly<{ input: CompiledContract; output: CompiledContract }> {
  return turnNowText ??= Object.freeze({
    input: compileContract({ root: AGENT_TURN_NOW_R13_INPUT_SCHEMA }),
    output: AGENT_CONTRACTS[AGENT_CMD_TURN_NOW].output,
  });
}

/** The cluster document of the current revision, deep-frozen. */
export const AGENT_CLUSTER: Readonly<ClusterDocument> = deepFreeze(buildClusterDocument(AGENT_CLUSTER_URN, AGENT_CLUSTER_REVISION, AGENT_COMMANDS));

/** The cluster document's two digests: the root artifact and the closure manifest a caller pins
 *  and `describe` names. */
export function agentClusterArtifacts(): { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string } {
  return buildClusterArtifacts(structuredClone(AGENT_CLUSTER) as ClusterDocument);
}

/** The agent cluster's contract data as a host's build-time generator takes it
 *  (`generateBrowserContracts` from `@cotal-ai/core/browser-validators-build`): the cluster document,
 *  its closure digest and each distinct schema root its commands name. The generator recomputes
 *  every digest from the document and roots and refuses any mismatch. */
export function agentBrowserContractSource(): BrowserContractSource {
  const { document, closureDigest } = agentClusterArtifacts();
  const roots = new Map<string, unknown>();
  for (const row of AGENT_COMMANDS) for (const root of [row.input, row.output]) roots.set(singleDocumentClosure(root).manifest.root, root);
  return { label: `${AGENT_CLUSTER_URN}@${document.revision}`, clusterDigest: closureDigest, document, roots: [...roots.values()] };
}
