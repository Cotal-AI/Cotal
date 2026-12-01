import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import {
  AGENT_COMMANDS, AGENT_ENDPOINT, ANYCAST_CANCEL_OP, ANYCAST_STATUS_OP, ANYCAST_TAKES_OP, ARTIFACTS_ENDPOINT,
  CONTROL_DELIVERY, CONTROL_DELIVERY_ADMIN, LIVENESS_PLANES, REGISTRY_ENDPOINT, RESERVED_COMMANDS, TAKE_ROUTE, VOID_SCHEMA,
  artifactsClusterDocument, artifactsContractArtifactValues, contractDigest, parseClusterDocument, registryClusterDocument,
  registryContractArtifactValues, runDriverCaller, singleDocumentClosure, type ClusterCommand, type ClusterDocument,
} from "@cotal-ai/core";
import { configFromEnv, cotalToolSpecs } from "@cotal-ai/connector-core";
import { linearClusterArtifacts, linearContractArtifactValues } from "@cotal-ai/linear";
import { authClusterDocument, authContractArtifactValues, AUTH_SERVICE_ENDPOINT } from "../../../implementations/auth/src/auth-service-contract.js";
import { profileFixtures } from "../../../implementations/auth/smoke/prototypes/issued-profile-census.js";
import { ENDPOINT_CALLER_EXP, ENDPOINT_CALLER_RECHECK, SESSION_EXP } from "../../../implementations/auth/src/permissions.js";
import { managerClusterDocument, managerContractArtifactValues, MANAGER_ENDPOINT } from "../../../implementations/manager/src/manager-service-contract.js";
import { DAEMON_REGISTRATION } from "../../daemon/register.js";
import { DAEMON_ENDPOINT } from "../../daemon/connect.js";

export const repo = join(import.meta.dirname, "..", "..", "..");
const SPACE = "inventoryfixture";
const OBJECT_DIGESTS = ["0".repeat(64), "a".repeat(64)];
const RUN_CALLER = runDriverCaller("census-run");

export interface Grant {
  readonly row: string;
  readonly profile: string;
}

/** Normalize only fixture coordinates, not subject structure, stream families, command names,
 * epochs, wildcards or queue restrictions. Compound names use the same placeholders as subjects. */
function normalize(row: string): string {
  for (const digest of OBJECT_DIGESTS)
    row = row.replaceAll(Buffer.from(`sha256:${digest}`).toString("base64"), "<object-key>");
  return row.replaceAll(SPACE, "<space>").replaceAll(SPACE.toUpperCase(), "<space>")
    .replace(/u_[a-z0-9]{26}(?![a-z0-9])/g, "<owner-id>")
    .replaceAll("census0123456789abcdef", "<connection>").replaceAll("N" + "A".repeat(55), "<reader>")
    .replaceAll("u".repeat(26), "<lifecycle>").replaceAll("i".repeat(26), "<instance>")
    .replaceAll("s".repeat(26), "<session>").replace(/[0]{64}|[a]{64}/g, "<object-digest>")
    .replaceAll(RUN_CALLER.actor, "<run-actor>").replaceAll(RUN_CALLER.uid, "<run-lifecycle>")
    .replaceAll("census-run", "<run>").replaceAll("take0001", "<takeover>")
    .replace(/(?<![a-z0-9])local(?=$|[^a-z0-9])/g, "<owner>")
    .replace(/(?<![a-z0-9])census(?=$|[^a-z0-9])/g, "<actor>")
    .replace(/(?<![a-z0-9])worker(?=$|[^a-z0-9])/g, "<worker>");
}

/** Reuse the issued-profile fixtures, not a census of all issuance inputs. In particular these
 * fixtures omit listing-enabled and own accepted-row reads, isolated plugin channel grants and
 * denies, interactive agent owner rows, endpointCapabilities, eventPayloads disabled, the
 * service-endpoint and manager-service token views, and the SYS membership-observer,
 * account-census and connection-evictor credentials. */
export async function grants(): Promise<Grant[]> {
  const out: Grant[] = [];
  for (const { profile, variant, permissions } of await profileFixtures(SPACE)) {
    const fixture = `${profile}/${variant}`;
    for (const [direction, rows] of Object.entries(permissions)) {
      if ([SESSION_EXP, ENDPOINT_CALLER_EXP, ENDPOINT_CALLER_RECHECK].includes(direction)) continue;
      assert.ok(direction === "pub" || direction === "sub", `${fixture}: no census for permission ${direction}`);
      assert.ok(rows && typeof rows === "object", `${fixture}: malformed ${direction} permissions`);
      for (const [decision, subjects] of Object.entries(rows)) {
        assert.ok(decision === "allow" || decision === "deny", `${fixture}: unrecognized ${direction}.${decision}`);
        assert.ok(Array.isArray(subjects), `${fixture}: malformed ${direction}.${decision}`);
        for (const subject of subjects) {
          assert.equal(typeof subject, "string", `${fixture}: malformed subject in ${direction}.${decision}`);
          out.push({ profile: fixture, row: `${direction}.${decision} ${normalize(subject)}` });
        }
      }
    }
  }
  // Duplicate source rows confer the same grant on the same profile. Do not lose either direction
  // or variant when deduplicating, and do not invent permissions absent from the builders' output.
  return [...new Map(out.map((g) => [JSON.stringify([g.profile, g.row]), g])).values()];
}

interface Command {
  endpoint: string;
  name: string;
  output?: unknown;
  authority?: readonly string[];
  capability?: string;
  modes?: readonly string[];
  directed?: boolean;
}

function fromCluster(endpoint: string, document: Pick<ClusterDocument, "commands">, artifacts: unknown[]): Command[] {
  const byDigest = new Map(artifacts.map((value) => [contractDigest(value), value]));
  const resolve = (row: ClusterCommand): unknown => {
    const manifest = byDigest.get(row.outputDigest) as { root: string } | undefined;
    assert.ok(manifest && byDigest.has(manifest.root), `${endpoint}:${row.name}: output closure does not resolve`);
    return byDigest.get(manifest.root);
  };
  return document.commands.map((row) => ({
    endpoint, name: row.name, output: resolve(row), authority: row.authorities, capability: row.capability, modes: row.modes,
  }));
}

export function sourceFile(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(join(repo, file), "utf8"), ts.ScriptTarget.Latest, true);
}

export function visit(node: ts.Node, callback: (node: ts.Node) => void): void {
  callback(node);
  node.forEachChild((child) => visit(child, callback));
}

const DELIVERY_PLANE = "packages/core/src/endpoint-delivery-plane.ts";

/** The delivery and delivery-admin control responders predate cluster documents. Take their verbs
 * from the actual dispatch predicates rather than the client wrappers. Their generic ControlReply
 * has no data schema, so the structured reply encoders are anchors in the manual section. */
function deliveryControlCommands(): Command[] {
  const sf = sourceFile(DELIVERY_PLANE);
  const constants = new Map([
    ["ANYCAST_CANCEL_OP", ANYCAST_CANCEL_OP], ["ANYCAST_STATUS_OP", ANYCAST_STATUS_OP], ["ANYCAST_TAKES_OP", ANYCAST_TAKES_OP],
  ]);
  return ([
    [CONTROL_DELIVERY, "handleDeliveryControl"], [CONTROL_DELIVERY_ADMIN, "handleDeliveryAdmin"],
  ] as const).flatMap(([endpoint, handler]) => {
    const names = new Set<string>();
    visit(sf, (method) => {
      if (!ts.isMethodDeclaration(method) || method.name.getText(sf) !== handler || !method.body) return;
      visit(method.body, (node) => {
        if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
            !ts.isPropertyAccessExpression(node.left) || node.left.expression.getText(sf) !== "req" || node.left.name.text !== "op") return;
        const name = ts.isStringLiteral(node.right) ? node.right.text : constants.get(node.right.getText(sf));
        assert.ok(name, `${handler}: cannot resolve ${node.right.getText(sf)}`);
        names.add(name);
      });
    });
    assert.ok(names.size, `${handler}: no control verbs found`);
    return [...names].map((name) => ({ endpoint, name }));
  });
}

export function commands(): Command[] {
  const machine = DAEMON_REGISTRATION.contractArtifacts.find((artifact) => "commands" in artifact);
  assert.ok(machine, "machine registration has no command declaration");
  const linear = linearClusterArtifacts().document;
  const tools = cotalToolSpecs(configFromEnv({ COTAL_NAME: "inventory", COTAL_SPACE: SPACE, COTAL_SERVERS: "nats://127.0.0.1:4222" }));
  // The peer-facing connector commands that can send a text body to a directed address. `send`
  // is included for its mention argument, not for the ordinary ambient channel post.
  const sends = tools.filter(({ schema }) => "text" in schema.shape &&
    ["to", "mentions", "role"].some((arg) => arg in schema.shape));
  const declared = [
    ...AGENT_COMMANDS.map(({ name, output, authorities, capability }) => ({ endpoint: AGENT_ENDPOINT, name, output, authority: authorities, capability })),
    ...fromCluster(MANAGER_ENDPOINT, managerClusterDocument(), managerContractArtifactValues()),
    ...fromCluster(AUTH_SERVICE_ENDPOINT, authClusterDocument(), authContractArtifactValues()),
    ...fromCluster(REGISTRY_ENDPOINT, registryClusterDocument(), registryContractArtifactValues()),
    ...fromCluster(ARTIFACTS_ENDPOINT, artifactsClusterDocument(), artifactsContractArtifactValues()),
    ...fromCluster(linear.urn, linear, linearContractArtifactValues()),
    ...fromCluster(DAEMON_ENDPOINT, parseClusterDocument(machine),
      [VOID_SCHEMA, singleDocumentClosure(VOID_SCHEMA).manifest]),
  ];
  // `describe` is injected by both endpoint servers, not in their exported cluster tables.
  // Its output schema is a literal at that shared serving seam, not a second hand-written schema.
  const [describe] = RESERVED_COMMANDS;
  const describeOutput = literalSchema("packages/core/src/endpoint-serve.ts", "DESCRIBE_ANSWER_SCHEMA");
  return [
    ...declared,
    ...[...new Set(declared.map(({ endpoint }) => endpoint))].map((endpoint) => ({ endpoint, name: describe, output: describeOutput })),
    ...deliveryControlCommands(),
    { endpoint: CONTROL_DELIVERY, name: TAKE_ROUTE, directed: true },
    ...LIVENESS_PLANES.map((name) => ({ endpoint: "liveness", name })),
    ...sends.map(({ name }) => ({ endpoint: "connector", name, directed: true })),
  ];
}

/** Read the literal schema without importing an unexported product binding. Nonliteral changes
 * fail instead of letting the schema disappear from the census. */
function literalSchema(file: string, name: string): unknown {
  const sf = sourceFile(file);
  const read = (node: ts.Expression): unknown => {
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return read(node.expression);
    if (ts.isStringLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return node.kind === ts.SyntaxKind.TrueKeyword;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(read);
    if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map((p) => {
      assert.ok(ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)), `${file}: nonliteral property in ${name}`);
      return [p.name.text, read(p.initializer)];
    }));
    throw new Error(`${file}: cannot read ${node.getText(sf)} in ${name}`);
  };
  for (const statement of sf.statements) if (ts.isVariableStatement(statement))
    for (const d of statement.declarationList.declarations)
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return read(d.initializer);
  throw new Error(`${file}: missing ${name}`);
}

/** Names signaling a Cotal principal, channel or endpoint coordinate, not arbitrary IDs or names.
 * Bare name/id/by/to/from are only coordinates in record shapes named below. Open objects cannot
 * be inferred from schema. The manual anchors cover shipped encoders that supply them. */
const COORDINATE = /^(?:(?:[a-z]\w*)?(?:Principal|Owner|Actor|Agent|Endpoint|Channel)(?:Id|Ids|Key|Keys|Name|Names|s|Filter)?|(?:principal|owner|actor|endpoint|channel)(?:Id|Ids|Key|Keys|Name|Names|s|Filter)?|agents|[a-zA-Z]*[lL]ifecycleUid|instanceId|[a-z]\w*InstanceId|instances|holder|holders|caller|callers|sender|recipient|addressee|allowPublish|allowSubscribe|mentions|channelModes)$/;
const PRINCIPAL_CONTAINERS = new Set(["agent", "agents", "answer", "answerer", "amendments", "caller", "from", "participant", "principal", "recipient", "revocation", "revoked", "sender", "target", "to"]);

function carries(name: string, parent: string, siblings: object, command: Command): boolean {
  // `.agent` in Manager contracts names the harness (jcode, pi, etc.), not an agent identity.
  if (name === "name" && !parent && command.endpoint === AGENT_ENDPOINT && command.name === "set-name") return true;
  // Registry form maps use position names as keys, not property declarations. `next` is a name.
  if (command.endpoint === REGISTRY_ENDPOINT && command.name === "endpoints" && ["next", "literals", "covered"].includes(name)) return true;
  if (command.endpoint === MANAGER_ENDPOINT && name === "alias" && (parent === "failures" || "lifecycleUid" in siblings)) return true;
  if (parent === "by" && "id" in siblings && "uid" in siblings && "authority" in siblings) return name === "id" || name === "uid";
  if (name === "uid" && "owner" in siblings && "actor" in siblings) return true;
  if (name === "spawner") return "lifecycleUid" in siblings;
  if (COORDINATE.test(name)) return true;
  if (name === "by") return PRINCIPAL_CONTAINERS.has(parent);
  if (name === "from" || name === "to") return command.endpoint === "agent" || parent === "message";
  if (name !== "id" && name !== "name") return false;
  if (PRINCIPAL_CONTAINERS.has(parent)) return true;
  if ("owner" in siblings || "actor" in siblings || "lifecycleUid" in siblings) return true;
  return command.endpoint === MANAGER_ENDPOINT && parent === "" && /^(?:ps|inspect|spawn|launch|input|interrupt|stop|despawn)$/.test(command.name);
}

interface Schema {
  properties?: Record<string, Schema>;
  items?: Schema | Schema[];
  prefixItems?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
  additionalProperties?: Schema | boolean;
  patternProperties?: Record<string, Schema>;
  $ref?: string;
}

/** Walk declared properties, arrays, maps and unions. Multiple branches describing the same
 * wire path produce one field. Fail on references until the walk can resolve them. */
export function answerFields(command: Command): string[] {
  const paths = new Set<string>();
  const scan = (node: unknown, path: string, parent: string): void => {
    if (!node || typeof node !== "object") return;
    const schema = node as Schema;
    assert.ok(!schema.$ref, `${command.endpoint}:${command.name}${path}: unresolved output $ref ${schema.$ref}`);
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      const field = `${path}.${name}`;
      if (carries(name, parent, schema.properties ?? {}, command)) paths.add(field);
      scan(child, field, name);
    }
    const items = schema.prefixItems ?? schema.items;
    if (Array.isArray(items)) items.forEach((item, index) => scan(item, `${path}[${index}]`, parent));
    else if (items) scan(items, `${path}[]`, parent);
    for (const [pattern, sub] of Object.entries(schema.patternProperties ?? {})) scan(sub, `${path}[/${pattern}/]`, parent);
    if (typeof schema.additionalProperties === "object") scan(schema.additionalProperties, `${path}{*}`, parent);
    for (const branch of [...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])]) scan(branch, path, parent);
  };
  scan(command.output, "", "");
  return [...paths].sort();
}

/** Principal-route actions follow the draft's capability suffix. Service route target modes cover
 * direct delivery to an existing seat, including an attachment. The relay verb families include
 * submission, retry, cancellation, checkpoint answers and pulls for already admitted work. */
export function delivers(command: Command): boolean {
  if (command.directed) return true;
  if (command.authority?.length) return !command.capability?.endsWith(".read");
  if (command.endpoint !== MANAGER_ENDPOINT) return false;
  return Boolean(command.modes?.some((mode) => mode === "owner" || mode === "any")) ||
    /^(?:turn-(?:pending|yield)|cancel|run-(?:start(?:-keyed)?|resume|cancel|answer)|spawn|launch|commit-resume)$/.test(command.name);
}

/** Fail if a new stock serve site bypasses the adapters. Each validated site here already feeds a
 * cluster, the delivery dispatch, the liveness declaration, or the user's dynamic `exec` contract. */
export function registrationProblems(): string[] {
  const registered: Record<string, number> = {
    "bin/daemon/service.ts:serveEndpoint": 1,
    "extensions/connector-core/src/agent-endpoint.ts:servePrincipal": 1,
    "implementations/auth/src/auth-admin.ts:serveEndpoint": 1,
    "implementations/cli/src/exec-endpoint/serve.ts:serveEndpoint": 1,
    "implementations/delivery/src/endpoint-bind.ts:serveEndpoint": 1,
    "implementations/linear/src/serve.ts:serveEndpoint": 1,
    "implementations/linear/src/user-auth-serve.ts:serveEndpoint": 1,
    "implementations/manager/src/boot.ts:serveLiveness": 1,
    "implementations/manager/src/serve-plane.ts:serveEndpoint": 1,
    "implementations/registry/src/host.ts:serveEndpoint": 1,
    "implementations/registry/src/serve.ts:serveEndpoint": 1,
    "packages/core/src/endpoint-delivery-plane.ts:serveControl": 2,
    "packages/core/src/endpoint-principal-serve.ts:servePrincipalRoute": 1,
    "packages/core/src/endpoint.ts:serveControl": 1,
    "packages/core/src/endpoint.ts:serveLiveness": 2,
    "packages/core/src/endpoint.ts:servePrincipal": 1,
  };
  const names = /^(?:serveEndpoint|servePrincipalRoute|servePrincipal|serveControl|serveLiveness)$/;
  const files = execFileSync("git", ["grep", "-lE", "serve(Endpoint|PrincipalRoute|Principal|Control|Liveness)[[:space:]]*\\(", "--",
    "bin", "packages", "implementations", "extensions", ":!**/smoke/**", ":!**/test/**", ":!**/soak/**"],
  { cwd: repo, encoding: "utf8" }).trim().split("\n").filter((file) => file.endsWith(".ts") && !/\.(?:smoke|test|soak)\.ts$/.test(file));
  const seen: Record<string, number> = {};
  for (const file of files) visit(sourceFile(file), (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
    if (!ts.isIdentifier(callee) || !names.test(callee.text)) return;
    const id = `${file}:${callee.text}`;
    seen[id] = (seen[id] ?? 0) + 1;
  });
  return [...new Set([...Object.keys(seen), ...Object.keys(registered)])].sort()
    .filter((id) => seen[id] !== registered[id])
    .map((id) => `${id}: expected ${registered[id] ?? 0} known serve sites, found ${seen[id] ?? 0}`);
}
