/**
 * The AUTH plane's v0.4 SERVICE CONTRACT (#399 M2): the §13.7 cluster document + compiled command
 * contract for the `retire-lifecycle` op the auth plane serves on the `ep.*` rails. Shaped like
 * `implementations/manager/src/manager-service-contract.ts` (the manager's own contract module):
 * ONE `CommandRow`, its compiled input/output pair, and the cluster-document/artifact/command-def
 * builders a `serveEndpoint` registration needs.
 *
 * This module is PURE DATA + schema (no broker, no barrier, no wire I/O): the registration and
 * serve WIRING lives in the plane (`openAuthAuthorityPlane` / `openAuthAdminListener`).
 */
import {
  buildClusterArtifacts,
  buildClusterDocument,
  displayLabelRows,
  serviceContractTable,
  type ClusterDocument,
  type ContractClosureManifest,
  type DisplayLabelCommand,
  type EpAuthzMode,
  type EpCommandDef,
  type EpServeContext,
} from "@cotal-ai/core";
import type { BrowserContractSource } from "@cotal-ai/core/browser-validators-build";

/** The auth plane's endpoint NAME (matches `AUTH_ENDPOINT` in `@cotal-ai/core`). */
export const AUTH_SERVICE_ENDPOINT = "auth";

/** The auth cluster document's URN (§13.7 content-addressed authority). */
const AUTH_CLUSTER_URN = "ai.cotal.auth";

// ---- input/output schemas (closed shape) --------------------------------------------------------

/** The `retireLifecycle` args — the shape `parseRetireArgs` (`auth-admin.ts:146`) accepts. The
 *  target (owner, actor, lifecycleUid) is never an argument: `exact` mode carries it in the
 *  subject, broker-enforced, so the handler reads it from `ctx.subject.target`. */
const RETIRE_LIFECYCLE_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["opId", "serveEndpoint", "serveInstanceId", "serveEpoch"],
  properties: {
    /** The requester's stable operation id (a retry sends the SAME opId). */
    opId: { type: "string" },
    /** The serve-issuance gate's endpoint name the requester's serve grant is keyed under. */
    serveEndpoint: { type: "string" },
    /** The serve-issuance gate's instance id (lookup coordinate, not an authz input). */
    serveInstanceId: { type: "string" },
    /** The declared process epoch (a superseded predecessor is refused). */
    serveEpoch: { type: "integer", minimum: 0 },
  },
} as const;

/** The `retireLifecycle` output — the object the handler returns (`auth-admin.ts:390`). */
const RETIRE_LIFECYCLE_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["retired", "lifecycleUid", "opId", "evictedPrincipals"],
  properties: {
    retired: { type: "boolean" },
    lifecycleUid: { type: "string" },
    opId: { type: "string" },
    evictedPrincipals: { type: "array", items: { type: "string" } },
  },
} as const;

interface CommandRow {
  name: string;
  capability: string;
  input: unknown;
  output: unknown;
  targeted: boolean;
  modes?: EpAuthzMode[];
  handler: keyof AuthServiceHandlers;
}

const ROWS: CommandRow[] = [
  { name: "retire-lifecycle", capability: "auth.admin", input: RETIRE_LIFECYCLE_INPUT_SCHEMA, output: RETIRE_LIFECYCLE_OUTPUT_SCHEMA, targeted: true, modes: ["exact"], handler: "retireLifecycle" },
  ...displayLabelRows,
];

const TABLE = serviceContractTable(ROWS);

/** Per-command compiled contract pairs, exported for CALLERS (mirrors `MANAGER_CONTRACTS`). Lazy:
 *  a pair compiles on its first access, so importing the module alone pays no Ajv compile. */
export const AUTH_CONTRACTS = TABLE.contracts;

/** Every §13.7 contract artifact the auth plane PUBLISHES to the EPC store at registration: each
 *  DISTINCT schema root plus its single-member closure manifest. */
export const authContractArtifactValues = TABLE.artifactValues;

/** The §13.7 cluster DOCUMENT: the content-addressed authority for the auth plane's served
 *  command surface. Revision 4 adds restore status to display label reads. */
export function authClusterDocument(): ClusterDocument {
  return buildClusterDocument(AUTH_CLUSTER_URN, 4, ROWS);
}

/** The two-digest §13.7 content addressing for the auth document: both artifacts publish to the
 *  `epc` store at their own digest; `clusterDigests` in the service spec carries the closure
 *  digest. */
export function authClusterArtifacts(): {
  document: ClusterDocument;
  rootDigest: string;
  manifest: ContractClosureManifest;
  closureDigest: string;
} {
  return buildClusterArtifacts(authClusterDocument());
}

/** The registered auth cluster and its schema roots for the host's build-time browser generator. */
export function authBrowserContractSource(): BrowserContractSource {
  const { document, closureDigest } = authClusterArtifacts();
  // The registration table emits each distinct schema root followed by its closure manifest.
  const roots = authContractArtifactValues().filter((_, index) => index % 2 === 0);
  return { label: `${document.urn}@${document.revision}`, clusterDigest: closureDigest, document, roots };
}

/** The handler the auth plane supplies to back `retire-lifecycle`. Receives the serve CONTEXT
 *  (broker-authenticated subject shape beside the validated args/target); returns the command's
 *  output value (the compiled output contract validates it at the serve boundary). Kept as a
 *  narrow interface so the contract module stays broker-free. */
export type AuthServiceHandlers = Record<DisplayLabelCommand, (ctx: EpServeContext) => unknown | Promise<unknown>> & {
  retireLifecycle(ctx: EpServeContext): unknown | Promise<unknown>;
};

/** Build the `EpCommandDef[]` `serveEndpoint` consumes. */
export function authCommandDefs(handlers: AuthServiceHandlers): EpCommandDef[] {
  // Reading a pair compiles it (the table is lazy), so a compile failure surfaces here, at
  // registration, where serve needs the validators.
  return ROWS.map((r) => ({
    command: r.name,
    contract: AUTH_CONTRACTS[r.name],
    handler: (ctx: EpServeContext) => handlers[r.handler](ctx),
  }));
}
