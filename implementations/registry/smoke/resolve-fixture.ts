import assert from "node:assert/strict";
import {
  DEV_OWNER, VOID_SCHEMA_DIGEST, endpointToken, epRequestSubject, importNativeSubjectPermissions,
  mintGeneration, mintLifecycleUid, parseEpSubject, REGISTRY_CONTRACTS_V2, singleDocumentClosure,
  spacePrefix, type EndpointGateRow, type EpServeContext, type IssuedSubjectPermission, type RegistryResolveDeclaration,
  type RegistryResolveOutput, type ServiceStatus,
} from "@cotal-ai/core";
import * as hostAnswers from "../src/answer.js";

export const space = "regresolve";
export const endpoint = "svc.example";
export const absent = "absent.example";
export const owner = "u_service";
export const [i1, i2, i3] = Array.from({ length: 3 }, mintLifecycleUid).sort() as [string, string, string];
const expiresAt = Math.floor(Date.now() / 1000) + 3600;
export const caller = { owner: DEV_OWNER, actor: "caller", uid: mintLifecycleUid(), generation: mintGeneration(expiresAt) };
const nonce = "a".repeat(22);
const parsed = parseEpSubject(epRequestSubject(space, {
  route: { mode: "one" }, endpoint: "registry", command: "resolve", caller, nonce,
}));
if (parsed?.plane !== "request") throw new Error("fixture must use the authenticated resolve subject");
const subject = parsed;

export function publish(...allow: string[]): IssuedSubjectPermission {
  return allow.length ? importNativeSubjectPermissions({ pub: { allow } }).publish : { allow: { mode: "none" }, deny: [] };
}

export function row(command: string, route: "one" | "all" | { instanceId: string } = "one"): string {
  const token = endpointToken(endpoint);
  const target = typeof route === "string" ? `${route}.${token}` : `inst.${token}.${route.instanceId}`;
  return `${spacePrefix(space)}.ep.v1.${target}.${command}.${caller.owner}.${caller.actor}.${caller.uid}.${caller.generation}.*`;
}

export const status: RegistryResolveDeclaration = {
  name: "status", class: "ephemeral", targeted: false, capability: "status",
  inputDigest: VOID_SCHEMA_DIGEST, outputDigest: VOID_SCHEMA_DIGEST,
};

type FixtureInstance = { instanceId: string; version: 1 | 2; commands: object[] };

export function fixture(instances: FixtureInstance[] = [{ instanceId: i1, version: 1, commands: [status] }], name = endpoint) {
  const records = new Map<string, { clusterDigests: string[]; protocol: { v: 1 | 2 }; revision: number }>();
  const artifacts = new Map<string, unknown>();
  const gates = new Map<string, { row: EndpointGateRow; storedAtCeilSeconds: number }>();
  const reports = new Map<string, ServiceStatus>();
  const confirmed = new Set<string>();
  for (const { instanceId, version, commands } of instances) {
    const root = { urn: "ai.example.svc", revision: 1, attributes: [], events: [], commands };
    const { manifest, closureDigest } = singleDocumentClosure(root);
    artifacts.set(closureDigest.slice(7), manifest);
    artifacts.set(manifest.root.slice(7), root);
    records.set(instanceId, { clusterDigests: [closureDigest], protocol: { v: version }, revision: 10 });
    reports.set(instanceId, { state: "ready", epoch: 1, observedSpecRevision: 10 });
  }
  const events: string[] = [];
  const faults = new Map<string, Error>();
  const logs: string[] = [];
  const config: { ceiling: ReturnType<typeof publish>; current: ReturnType<typeof publish>; see: boolean; nowMs: number;
    binding?: { revision: number; requestId: string } | null; rebound?: boolean } = {
    ceiling: publish(row("status")), current: publish(row("status")), see: false, nowMs: Date.now(),
  };
  function read<T>(label: string, value: T): T {
    events.push(label);
    const fault = faults.get(label);
    if (fault) throw fault;
    return value;
  }
  const options = {
    space, log: (line: string) => logs.push(line), now: () => config.nowMs,
    reads: {
      observe: async (ref: unknown) => {
        assert.deepEqual(ref, { space, ...caller });
        return read("ceiling", { version: 1 as const, ref: { space, ...caller }, sources: [], expiresAt,
          permissions: { publish: config.ceiling, subscribe: publish() } });
      },
      instances: async (requested: string) => read("instances", requested === name ? [...records.keys()].reverse() : []),
      service: async (_name: string, id: string) => read(`svc:${id}`, records.get(id)),
      artifact: async (digest: string) => read(`artifact:${digest}`, artifacts.get(digest)),
      status: async (_name: string, id: string) => read(`status:${id}`, reports.get(id)),
    },
    view: {
      check: async () => {
        for (const label of ["view", "policy", "bindings"]) read(label, undefined);
      },
      binding: async (name: string) => read(`binding:${name}`, name === endpoint && config.binding !== null ? { endpoint, owner, ...config.binding } : undefined),
      see: (ref: unknown, binding: unknown) => {
        assert.deepEqual(ref, { space, ...caller });
        assert.deepEqual(binding, { endpoint, owner, ...config.binding });
        return Promise.resolve(read("see", config.see));
      },
      currentRows: async (ref: unknown, name: string) => {
        assert.deepEqual(ref, { space, ...caller });
        assert.equal(name, endpoint);
        return read("current", config.current);
      },
      rebound: async () => {
        if (config.rebound === undefined) throw new Error("fixture has no binding evidence");
        return read("rebound", config.rebound);
      },
      gate: async (_name: string, id: string) => read(`gate:${id}`, gates.get(id)),
      revocationConfirmed: async (_name: string, id: string, assignmentDigest: string) => {
        assert.equal(assignmentDigest, gates.get(id)?.row.serviceAuthority?.assignmentDigest);
        return read(`revocation:${id}`, confirmed.has(id));
      },
    },
  };
  return { events, faults, logs, config, records, artifacts, gates, reports, confirmed,
    ask: async (requested = name, replyFits: NonNullable<EpServeContext["replyFits"]> = () => true): Promise<RegistryResolveOutput> => {
    // Keep the baseline runnable against a module that has no resolve entry point yet.
    const answer: typeof import("../src/answer.js").answerResolve = Reflect.get(hostAnswers, "answerResolve");
    assert.equal(typeof answer, "function", "the registry host has no resolve answer");
    const ctx = { subject, replyFits };
    const result = await answer(options, ctx, { endpoint: requested });
    assert.equal(REGISTRY_CONTRACTS_V2.resolve!.output.validate(result), true, JSON.stringify(result));
    return result;
  } };
}
