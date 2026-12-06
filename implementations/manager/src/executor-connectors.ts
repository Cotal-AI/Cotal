import type { Connector } from "@cotal-ai/core";
import { ConnectorNotInstalled, prepareExecutionConnector, resolveExecutionConnector, type ExecutionConnector } from "./execution-connector.js";
import { ExecutorError } from "./executor-channel.js";

const hooks = ["buildLaunch", "launchUnavailable", "seatModes", "eventChannel", "waitsForOperator", "listModels"] as const;
const fields = ["name", "kind", "setup", "requires", "supportsLaunchValidation", "supportsSnapshotFork", "prompts", "supportsResume",
  "supportsSessionContinuation", "supportsSleep", "supportsSessionReopen", "supportsFreshStart", "supportsModelVariant",
  "supportsModes", "supportsPrompt", "supportsAskPermissions", "supportsReasoningEvents", "fixedOptions", "interruptKey", "supportsTurnRelay",
  "turnRelayRefusal", "onceNeedsConfirmed", "idleWakeNeedsConfirmed", "turnFrameLimit", "readinessTimeoutMs"] as const;

type ConnectorProjection = Pick<Connector, typeof fields[number]> & {
  resumeTranscript?: true;
  hooks: readonly typeof hooks[number][];
  commands?: NonNullable<Connector["commands"]>["targets"];
  sessions?: { capture: boolean };
  retirement: boolean;
};

type Call = (method: string, ...args: unknown[]) => Promise<unknown>;

export function executorConnectorClient(call: Call) {
  return {
    async resolveConnector(name: string): Promise<ExecutionConnector> {
      let projection: ConnectorProjection;
      try { projection = await call("connector", name) as ConnectorProjection; }
      catch (error) {
        if (error instanceof ExecutorError && error.code === "connector-not-installed") throw new ConnectorNotInstalled(error.message);
        throw error;
      }
      const { hooks: methods, commands, sessions, retirement, ...facts } = projection;
      const invoke = (hook: string) => (...args: unknown[]) => call("connector-hook", name, hook, args);
      return Object.assign(facts, Object.fromEntries(methods.map(hook => [hook, invoke(hook)])), {
        buildLaunch: (opts: Parameters<Connector["buildLaunch"]>[0]) => invoke("buildLaunch")(opts) as Promise<ReturnType<Connector["buildLaunch"]>>,
        ...(commands ? { commands: { targets: commands, list: invoke("command-list") as NonNullable<Connector["commands"]>["list"] } } : {}),
        ...(sessions ? { sessions: { list: invoke("session-list") as NonNullable<Connector["sessions"]>["list"], ...(sessions.capture ? { capture: invoke("session-capture") as NonNullable<Connector["sessions"]>["capture"] } : {}) } } : {}),
        ...(retirement ? { retireAfterExit: async (...args: unknown[]) => {
          const id = await invoke("retire")(...args);
          return { discard: async () => { await call("retirement-discard", id); } };
        } } : {}),
      });
    },
    async prepareConnector(name: string, cotal: string[], resolved: Readonly<Record<string, string>>) {
      await call("connector-setup", name, cotal, resolved);
    },
  };
}

export function executorConnectors(version: string) {
  const resolved = new Map<string, Connector>();
  const disposers = new Map<number, () => Promise<void>>();
  let next = 0;
  async function resolve(name: string) {
    try { return await resolveExecutionConnector(name, true, version); }
    catch (error) {
      if (error instanceof ConnectorNotInstalled) throw new ExecutorError("connector-not-installed", error.message);
      throw error;
    }
  }
  return async (method: string, args: unknown[]) => {
    if (method === "retirement-discard") {
      const id = args[0] as number;
      const dispose = disposers.get(id);
      if (!dispose) throw new Error("Manager executor retirement receipt is not held");
      await dispose();
      disposers.delete(id);
      return;
    }
    const name = args[0];
    if (typeof name !== "string") throw new Error("Missing Manager executor connector name");
    if (method === "connector-setup") return prepareExecutionConnector(await resolve(name), version, args[1] as string[], args[2] as Record<string, string>);
    if (method === "connector") {
      const connector = await resolve(name);
      resolved.set(name, connector);
      return {
        ...Object.fromEntries(fields.flatMap(field => connector[field] === undefined ? [] : [[field, connector[field]]])),
        ...(connector.resumeTranscript ? { resumeTranscript: true } : {}),
        hooks: hooks.filter(hook => typeof connector[hook] === "function"),
        commands: connector.commands?.targets,
        sessions: connector.sessions && { capture: !!connector.sessions.capture },
        retirement: !!connector.retireAfterExit,
      };
    }
    if (method !== "connector-hook" || typeof args[1] !== "string" || !Array.isArray(args[2])) throw new Error("Unknown Manager executor connector request");
    const connector = resolved.get(name);
    if (!connector) throw new Error(`Manager executor has not resolved connector ${name}`);
    const [, hook, params] = args as [string, string, unknown[]];
    switch (hook) {
      case "command-list":
        if (!connector.commands) throw new Error("Connector does not list commands");
        return connector.commands.list(params[0] as never);
      case "session-list":
        if (!connector.sessions) throw new Error("Connector does not list sessions");
        return connector.sessions.list(params[0] as never);
      case "session-capture": {
        const capture = connector.sessions?.capture;
        if (!capture) throw new Error("Connector does not capture sessions");
        return capture(params[0] as never);
      }
      case "retire": {
        if (disposers.size >= 256 || !connector.retireAfterExit) throw new Error("Manager executor cannot accept a retirement");
        const result = await connector.retireAfterExit(params[0] as never);
        const id = ++next;
        disposers.set(id, () => result.discard());
        return id;
      }
      default: {
        const allowed = hooks.find(item => item === hook);
        if (!allowed || !connector[allowed]) throw new Error("Unknown Manager executor connector hook");
        return connector[allowed](params[0] as never);
      }
    }
  };
}
