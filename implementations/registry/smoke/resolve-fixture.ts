import assert from "node:assert/strict";
import {
  DEV_OWNER, VOID_SCHEMA_DIGEST, endpointToken, epRequestSubject, importNativeSubjectPermissions,
  mintGeneration, mintLifecycleUid, parseEpSubject, REGISTRY_CONTRACTS_V2, singleDocumentClosure,
  spacePrefix, type IssuedSubjectPermission, type RegistryResolveDeclaration, type RegistryResolveOutput,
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

export function fixture(instances: FixtureInstance[] = [{ instanceId: i1, version: 1, commands: [status] }]) {
  const records = new Map<string, { clusterDigests: string[]; protocol: { v: 1 | 2 } }>();
  const artifacts = new Map<string, unknown>();
  for (const { instanceId, version, commands } of instances) {
    const root = { urn: "ai.example.svc", revision: 1, attributes: [], events: [], commands };
    const { manifest, closureDigest } = singleDocumentClosure(root);
    artifacts.set(closureDigest.slice(7), manifest);
    artifacts.set(manifest.root.slice(7), root);
    records.set(instanceId, { clusterDigests: [closureDigest], protocol: { v: version } });
  }
  const events: string[] = [];
  const faults = new Map<string, Error>();
  const logs: string[] = [];
  const config = { ceiling: publish(row("status")), current: publish(row("status")), see: false };
  function read<T>(label: string, value: T): T {
    events.push(label);
    const fault = faults.get(label);
    if (fault) throw fault;
    return value;
  }
  const options = {
    space, log: (line: string) => logs.push(line),
    reads: {
      observe: async (ref: unknown) => {
        assert.deepEqual(ref, { space, ...caller });
        return read("ceiling", { version: 1 as const, ref: { space, ...caller }, sources: [], expiresAt,
          permissions: { publish: config.ceiling, subscribe: publish() } });
      },
      instances: async (name: string) => read("instances", name === endpoint ? [...records.keys()].reverse() : []),
      service: async (_name: string, id: string) => read(`svc:${id}`, records.get(id)),
      artifact: async (digest: string) => read(`artifact:${digest}`, artifacts.get(digest)),
    },
    view: {
      check: async () => {
        for (const label of ["view", "policy", "bindings"]) read(label, undefined);
      },
      binding: async (name: string) => read(`binding:${name}`, name === endpoint ? { endpoint, owner } : undefined),
      see: (ref: unknown, binding: unknown) => {
        assert.deepEqual(ref, { space, ...caller });
        assert.deepEqual(binding, { endpoint, owner });
        return Promise.resolve(read("see", config.see));
      },
      currentRows: async (ref: unknown, name: string) => {
        assert.deepEqual(ref, { space, ...caller });
        assert.equal(name, endpoint);
        return read("current", config.current);
      },
      state: async (_name: string, id: string) => {
        read(`gate:${id}`, undefined);
        return read(`status:${id}`, "ready");
      },
    },
  };
  return { events, faults, logs, config, records, artifacts, ask: async (name = endpoint): Promise<RegistryResolveOutput> => {
    // Keep the baseline runnable against a module that has no resolve entry point yet.
    const answer: typeof import("../src/answer.js").answerResolve = Reflect.get(hostAnswers, "answerResolve");
    assert.equal(typeof answer, "function", "the registry host has no resolve answer");
    const result = await answer(options, { subject }, { endpoint: name });
    assert.equal(REGISTRY_CONTRACTS_V2.resolve!.output.validate(result), true, JSON.stringify(result));
    return result;
  } };
}
