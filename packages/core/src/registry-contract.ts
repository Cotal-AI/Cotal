/**
 * The registry's wire contract (SPEC 13.20). `registry` is a registered endpoint that answers
 * discovery questions: one untargeted, ephemeral, read-only command per question, each behind its
 * own capability so the broker checks a grant per question. Revision 1 defines `endpoints`;
 * revision 2 adds `resolve` and a visibility-filtered listing source; revision 3 adds what a service says about itself.
 */
import { buildClusterArtifacts, buildClusterDocument, type ClusterCommand, type ClusterDocument } from "./endpoint-cluster.js";
import type { EpCapability } from "./endpoint-grants.js";
import { EP_AUTHZ_MODES } from "./endpoint-subjects.js";
import type { ContractClosureManifest } from "./contract-manifest.js";
import { serviceContractTable } from "./schema-profile.js";
import { SERVICE_DESCRIPTION_SCHEMA, type ShownServiceDescription } from "./service-description.js";
import { LIFECYCLE_TOKEN } from "./subject-grammar.js";

export const REGISTRY_ENDPOINT = "registry";
export const REGISTRY_CLUSTER_URN = "ai.cotal.registry";
export const REGISTRY_ENDPOINTS_COMMAND = "endpoints";
export const REGISTRY_ENDPOINTS_CAPABILITY = "registry.endpoints";
export const REGISTRY_RESOLVE_COMMAND = "resolve";
export const REGISTRY_RESOLVE_CAPABILITY = "registry.resolve";

/** The most rows one `endpoints` page carries. A page is also cut short to fit a broker message. */
export const REGISTRY_PAGE_LIMIT = 100;

/** The one grant a listing needs: the `endpoints` request on the class route. */
export const REGISTRY_ENDPOINTS_GRANT: EpCapability = Object.freeze({ endpoint: REGISTRY_ENDPOINT, command: REGISTRY_ENDPOINTS_COMMAND });
/** The class request capability for `resolve`, issued only under the visibility cutover. */
export const REGISTRY_RESOLVE_GRANT: EpCapability = Object.freeze({ endpoint: REGISTRY_ENDPOINT, command: REGISTRY_RESOLVE_COMMAND });

const SEE_SOURCE = "recorded-ceiling-and-see";
export const REGISTRY_RESERVED_ENDPOINTS = Object.freeze([REGISTRY_ENDPOINT, "auth", "delivery", "manager", "artifacts", "tool-results"] as const);

/** Where a page's rows came from. `recorded-ceiling`: the caller's recorded issued publish
 *  ceiling, source liveness not checked, so the broker or the endpoint may still refuse a listed
 *  command. `recorded-ceiling-and-see`: visibility and current rows also apply (revision 2).
 *  `no-permission-system`: an open mesh, where every registered endpoint is callable. */
export type RegistrySource = "recorded-ceiling" | "no-permission-system" | typeof SEE_SOURCE;

export interface RegistryEndpointsInput {
  limit?: number;
  /** The last endpoint name of the previous page. */
  after?: string;
}

/** One registered instance as its records state it. `state` is the recorded serving state, not
 *  a liveness check; `artifacts` says whether its command declarations could be read. The description
 *  fields come with revision 3, and never on a reserved endpoint or a hidden row. */
export interface RegistryInstance extends ShownServiceDescription {
  instanceId: string;
  state: string | null;
  artifacts: "verified" | "missing" | "invalid";
}

/** One covered request form: the rail, route and mode, each parameter's named literals, and the
 *  covered combinations (a literal, `null` for any value not named, `"*"` for any value). */
export interface RegistryForm {
  rail: "ep" | "ep.v1" | "epj";
  route?: "one" | "all" | "inst";
  mode?: string;
  literals: Record<string, string[]>;
  covered: Record<string, string | null>[];
}

export interface RegistryCommand {
  name: string;
  class: "ephemeral" | "journal";
  forms: RegistryForm[];
  /** The instances declaring this command, present only when not every instance does. */
  instances?: string[];
}

export interface RegistryEndpointRow {
  endpoint: string;
  instances: RegistryInstance[];
  commands: RegistryCommand[];
  /** Commands whose coverage could not be projected within the combination limit. */
  unprojected?: string[];
}

export interface RegistryEndpointsOutput {
  rows: RegistryEndpointRow[];
  next?: string;
  source: RegistrySource;
}

export interface RegistryResolveInput {
  endpoint: string;
}

export interface RegistryResolveInstance extends RegistryInstance {
  protocol: { v: 1 | 2 };
}

export type RegistryResolveDeclaration = Omit<ClusterCommand, "authorities">;

export interface RegistryResolveVisibleRow extends RegistryEndpointRow {
  owner: string;
  instances: (RegistryResolveInstance & { clusterDigests: string[] })[];
}

/** Reserved endpoints have no owner binding. */
export type RegistryResolveReservedRow = Omit<RegistryResolveVisibleRow, "endpoint" | "owner"> & {
  endpoint: (typeof REGISTRY_RESERVED_ENDPOINTS)[number];
  owner?: never;
};

export interface RegistryResolveHiddenRow {
  endpoint: string;
  owner: string;
  instances: RegistryResolveInstance[];
  commands: { name: string; declarations: RegistryResolveDeclaration[] }[];
}

export interface RegistryResolveOutput {
  rows: [RegistryResolveVisibleRow | RegistryResolveReservedRow | RegistryResolveHiddenRow];
  source: typeof SEE_SOURCE;
}

const NAME = { type: "string", minLength: 1, maxLength: 128 } as const;
const TOKEN = { type: "string", minLength: 1, maxLength: 64 } as const;

const ENDPOINTS_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: REGISTRY_PAGE_LIMIT },
    after: NAME,
  },
} as const;

const FORM = {
  type: "object",
  additionalProperties: false,
  required: ["rail", "literals", "covered"],
  properties: {
    rail: { enum: ["ep", "ep.v1", "epj"] },
    route: { enum: ["one", "all", "inst"] },
    mode: TOKEN,
    literals: { type: "object", additionalProperties: { type: "array", items: TOKEN } },
    covered: { type: "array", items: { type: "object", additionalProperties: { type: ["string", "null"], maxLength: 64 } } },
  },
} as const;

const ENDPOINTS_OUTPUT = {
  type: "object",
  additionalProperties: false,
  required: ["rows", "source"],
  properties: {
    rows: {
      type: "array",
      maxItems: REGISTRY_PAGE_LIMIT,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["endpoint", "instances", "commands"],
        properties: {
          endpoint: NAME,
          instances: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["instanceId", "state", "artifacts"],
              properties: {
                instanceId: TOKEN,
                state: { type: ["string", "null"], maxLength: 64 },
                artifacts: { enum: ["verified", "missing", "invalid"] },
              },
            },
          },
          commands: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "class", "forms"],
              properties: {
                name: TOKEN,
                class: { enum: ["ephemeral", "journal"] },
                forms: { type: "array", items: FORM },
                instances: { type: "array", items: TOKEN },
              },
            },
          },
          unprojected: { type: "array", items: TOKEN },
        },
      },
    },
    next: NAME,
    source: { enum: ["recorded-ceiling", "no-permission-system"] },
  },
} as const;

const ENDPOINTS_ROW = ENDPOINTS_OUTPUT.properties.rows.items;
const INSTANCE = ENDPOINTS_ROW.properties.instances.items;
const RESOLVE_NAME = {
  type: "string", maxLength: 64, pattern: "^[a-z0-9][a-z0-9.-]*$",
  not: { pattern: "^.*(?:[-.]$|\\.[.-]|-\\.)" },
} as const;
const RESERVED_NAME = { enum: REGISTRY_RESERVED_ENDPOINTS } as const;
const BOUND_NAME = { ...RESOLVE_NAME, allOf: [{ not: RESERVED_NAME }] } as const;
const DIGEST = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } as const;
const COMMAND_NAME = { type: "string", pattern: "^[a-z0-9-]{1,32}$", not: { const: "describe" } } as const;
const OWNER = { ...TOKEN, pattern: "^[A-Za-z0-9_]+$" } as const;
const POSITIVE_INTEGER = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;

const RESOLVE_INSTANCE = {
  ...INSTANCE,
  required: [...INSTANCE.required, "protocol"],
  properties: {
    ...INSTANCE.properties,
    instanceId: { type: "string", pattern: LIFECYCLE_TOKEN.source },
    protocol: { type: "object", additionalProperties: false, required: ["v"], properties: { v: { enum: [1, 2] } } },
  },
} as const;

const RESOLVE_VISIBLE_INSTANCE = {
  ...RESOLVE_INSTANCE,
  required: [...RESOLVE_INSTANCE.required, "clusterDigests"],
  properties: { ...RESOLVE_INSTANCE.properties, clusterDigests: { type: "array", minItems: 1, items: DIGEST } },
} as const;

const RESOLVE_VISIBLE_ROW = {
  ...ENDPOINTS_ROW,
  required: [...ENDPOINTS_ROW.required, "owner"],
  properties: {
    ...ENDPOINTS_ROW.properties,
    endpoint: BOUND_NAME,
    owner: OWNER,
    instances: { type: "array", items: RESOLVE_VISIBLE_INSTANCE },
  },
} as const;

const RESOLVE_RESERVED_ROW = {
  ...ENDPOINTS_ROW,
  properties: {
    ...ENDPOINTS_ROW.properties,
    endpoint: RESERVED_NAME,
    instances: { type: "array", minItems: 1, items: RESOLVE_VISIBLE_INSTANCE },
  },
} as const;

const RESOLVE_DECLARATION = {
  type: "object",
  additionalProperties: false,
  required: ["name", "class", "targeted", "capability", "inputDigest", "outputDigest"],
  properties: {
    name: COMMAND_NAME,
    class: { enum: ["ephemeral", "journal"] },
    targeted: { type: "boolean" },
    modes: { type: "array", minItems: 1, uniqueItems: true, items: { enum: EP_AUTHZ_MODES } },
    capability: { type: "string", pattern: "^[a-z][a-z0-9._-]{0,63}$" },
    inputDigest: DIGEST,
    outputDigest: DIGEST,
    traits: { type: "array", uniqueItems: true, items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}\\.[a-z0-9][a-z0-9.-]*$" } },
    action: { const: true },
    admissionCeiling: {
      type: "object", additionalProperties: false, required: ["maxBytes", "maxDepth", "maxItems"],
      properties: { maxBytes: POSITIVE_INTEGER, maxDepth: POSITIVE_INTEGER, maxItems: POSITIVE_INTEGER },
    },
    readinessDeadlineMs: { ...POSITIVE_INTEGER, minimum: 0 },
    effect: { enum: ["read", "write"] },
  },
  allOf: [
    { if: { properties: { targeted: { const: true } } }, then: { required: ["modes"] }, else: { not: { required: ["modes"] } } },
    { if: { properties: { class: { const: "journal" } } }, then: { required: ["admissionCeiling"] }, else: { properties: { admissionCeiling: false, action: false } } },
  ],
  dependentRequired: { readinessDeadlineMs: ["action"] },
} as const;

const VERIFIED_INSTANCE = { properties: { artifacts: { const: "verified" } } } as const;
const VERIFIED_V2_INSTANCE = {
  properties: { ...VERIFIED_INSTANCE.properties, protocol: { properties: { v: { const: 2 } } } },
} as const;

const RESOLVE_HIDDEN_ROW = {
  type: "object",
  additionalProperties: false,
  required: ["endpoint", "owner", "instances", "commands"],
  properties: {
    endpoint: BOUND_NAME,
    owner: OWNER,
    instances: { type: "array", items: RESOLVE_INSTANCE },
    commands: {
      type: "array", minItems: 1,
      items: {
        type: "object", additionalProperties: false, required: ["name", "declarations"],
        properties: { name: COMMAND_NAME, declarations: { type: "array", uniqueItems: true, items: RESOLVE_DECLARATION } },
      },
    },
  },
  allOf: [
    {
      if: { properties: { instances: { contains: VERIFIED_INSTANCE } } },
      else: { properties: { commands: { items: { properties: { declarations: { maxItems: 0 } } } } } },
    },
    {
      // The hidden row carries no declaration-to-instance mapping. This checks only that a v2 source is possible.
      if: { properties: { instances: { contains: VERIFIED_V2_INSTANCE } } },
      else: { properties: { commands: { items: { properties: { declarations: { items: { properties: { effect: false } } } } } } } },
    },
  ],
} as const;

const RESOLVE_INPUT = {
  type: "object", additionalProperties: false, required: ["endpoint"], properties: { endpoint: RESOLVE_NAME },
} as const;

const RESOLVE_OUTPUT = {
  type: "object",
  additionalProperties: false,
  required: ["rows", "source"],
  properties: {
    rows: { type: "array", minItems: 1, maxItems: 1, items: { oneOf: [RESOLVE_VISIBLE_ROW, RESOLVE_RESERVED_ROW, RESOLVE_HIDDEN_ROW] } },
    source: { const: SEE_SOURCE },
  },
} as const;

const ROWS = [
  { name: REGISTRY_ENDPOINTS_COMMAND, capability: REGISTRY_ENDPOINTS_CAPABILITY, input: ENDPOINTS_INPUT, output: ENDPOINTS_OUTPUT, targeted: false },
];

const ENDPOINTS_SOURCE_V2 = { enum: [...ENDPOINTS_OUTPUT.properties.source.enum, SEE_SOURCE] };

const ROWS_V2 = [
  {
    ...ROWS[0]!,
    output: {
      ...ENDPOINTS_OUTPUT,
      properties: { ...ENDPOINTS_OUTPUT.properties, source: ENDPOINTS_SOURCE_V2 },
    },
  },
  { name: REGISTRY_RESOLVE_COMMAND, capability: REGISTRY_RESOLVE_CAPABILITY, input: RESOLVE_INPUT, output: RESOLVE_OUTPUT, targeted: false },
];

/** An instance that may carry its service's own words, or say that they cannot be shown. */
const described = <P extends object>(instance: { readonly properties: P }) => ({
  ...instance,
  properties: { ...instance.properties, description: SERVICE_DESCRIPTION_SCHEMA, descriptionUnreadable: { const: true } },
  not: { required: ["description", "descriptionUnreadable"] },
});

const ROWS_V3 = [
  {
    ...ROWS_V2[0]!,
    output: {
      ...ENDPOINTS_OUTPUT,
      properties: {
        ...ENDPOINTS_OUTPUT.properties,
        rows: {
          ...ENDPOINTS_OUTPUT.properties.rows,
          items: {
            ...ENDPOINTS_ROW,
            properties: { ...ENDPOINTS_ROW.properties, instances: { type: "array", items: described(INSTANCE) } },
            if: { properties: { endpoint: RESERVED_NAME } },
            then: { properties: { instances: { items: { properties: { description: false, descriptionUnreadable: false } } } } },
          },
        },
        source: ENDPOINTS_SOURCE_V2,
      },
    },
  },
  {
    ...ROWS_V2[1]!,
    output: {
      ...RESOLVE_OUTPUT,
      properties: {
        ...RESOLVE_OUTPUT.properties,
        rows: {
          ...RESOLVE_OUTPUT.properties.rows,
          items: {
            oneOf: [
              { ...RESOLVE_VISIBLE_ROW, properties: { ...RESOLVE_VISIBLE_ROW.properties, instances: { type: "array", items: described(RESOLVE_VISIBLE_INSTANCE) } } },
              RESOLVE_RESERVED_ROW, RESOLVE_HIDDEN_ROW,
            ],
          },
        },
      },
    },
  },
];

const TABLE = serviceContractTable(ROWS);
const TABLE_V2 = serviceContractTable(ROWS_V2);
const TABLE_V3 = serviceContractTable(ROWS_V3);

/** The compiled input/output pair per command, compiled on first access. */
export const REGISTRY_CONTRACTS = TABLE.contracts;

/** Every contract artifact the registry publishes to the contract store at registration. */
export const registryContractArtifactValues = TABLE.artifactValues;

export const REGISTRY_CONTRACTS_V2 = TABLE_V2.contracts;
export const registryContractArtifactValuesV2 = TABLE_V2.artifactValues;

export const REGISTRY_CONTRACTS_V3 = TABLE_V3.contracts;
export const registryContractArtifactValuesV3 = TABLE_V3.artifactValues;

/** The cluster document for the registry's served commands. Revision 1: `endpoints`. */
export function registryClusterDocument(): ClusterDocument {
  return buildClusterDocument(REGISTRY_CLUSTER_URN, 1, ROWS);
}

/** The document's two digests: the root artifact and the closure manifest the service spec names. */
export function registryClusterArtifacts(): { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string } {
  return buildClusterArtifacts(registryClusterDocument());
}

/** Registry revision 2 for caller-first preparation (SPEC 13.20). */
export function registryClusterDocumentV2(): ClusterDocument {
  return buildClusterDocument(REGISTRY_CLUSTER_URN, 2, ROWS_V2);
}

/** Revision 2 cluster and its two digests. The default registry artifacts remain revision 1. */
export function registryClusterArtifactsV2(): ReturnType<typeof registryClusterArtifacts> {
  return buildClusterArtifacts(registryClusterDocumentV2());
}

/** Registry revision 3 for caller-first preparation (SPEC 13.20). No registry serves it yet. */
export function registryClusterDocumentV3(): ClusterDocument {
  return buildClusterDocument(REGISTRY_CLUSTER_URN, 3, ROWS_V3);
}

/** Revision 3 cluster and its two digests. The default registry artifacts remain revision 1. */
export function registryClusterArtifactsV3(): ReturnType<typeof registryClusterArtifacts> {
  return buildClusterArtifacts(registryClusterDocumentV3());
}
