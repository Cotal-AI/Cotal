import { discardLaunchArtifacts, registry, type Connector, type ConnectorSetupProvider, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { connectorInstallHint, manifestExtensionNames, materializeFromManifest } from "@cotal-ai/workspace";

type ExecutionHooks = "buildLaunch" | "needsFullAccess" | "launchUnavailable" | "seatModes" | "eventChannel" | "waitsForOperator";

type AwaitableHooks<T> = {
  [K in keyof T]: NonNullable<T[K]> extends (...args: infer Args) => infer Result
    ? (...args: Args) => Result | Promise<Result>
    : T[K];
};

/** Local connectors and private executors expose the same launch operations. The Manager still
 * owns admission and waits for each result before it publishes dependent state. */
export type ExecutionConnector = Omit<Connector, ExecutionHooks> & AwaitableHooks<Pick<Connector, ExecutionHooks>>;

export async function buildExecutionLaunch(connector: ExecutionConnector, opts: LaunchOpts & { cwd: string }): Promise<LaunchSpec> {
  const spec = await connector.buildLaunch(opts);
  try {
    await connector.preflightLaunch?.(opts, opts.cwd, spec);
    return spec;
  } catch (error) {
    discardLaunchArtifacts(spec.artifacts);
    throw error;
  }
}

export interface ConnectorExecution {
  resolveConnector(name: string): Promise<ExecutionConnector>;
  prepareConnector(name: string, cotal: string[], resolvedBinaries: Readonly<Record<string, string>>): Promise<void>;
}

/** The requested connector is absent from this Manager's installed extension manifest. */
export class ConnectorNotInstalled extends Error {}

/** A library uses its composition root's registry. An installed Manager checks membership and
 * pins the provider to the executing release before it loads any connector code. `localLaunch` is
 * set only for the load of a local seat launch. */
export async function resolveExecutionConnector(name: string, installed: boolean, version: string, localLaunch = false): Promise<Connector> {
  if (!installed) return registry.resolve<Connector>("connector", name);
  if (!manifestExtensionNames("connector").includes(name)) throw new ConnectorNotInstalled(connectorInstallHint(name));
  return materializeFromManifest<Connector>({ kind: "connector", name }, { hint: ref => connectorInstallHint(ref.name), expectedGeneration: version, localLaunch });
}

export async function prepareExecutionConnector(connector: ExecutionConnector, version: string, cotal: string[], resolvedBinaries: Readonly<Record<string, string>>, resolvedPath?: string): Promise<void> {
  if (!connector.setup) throw new Error("Claude connector has no setup provider");
  const provider = await materializeFromManifest<ConnectorSetupProvider>(connector.setup, { expectedGeneration: version });
  if (!provider.connector) throw new Error("Claude connector has no install action");
  await provider.connector.run({ cotal, machineHost: true, resolvedBinaries, ...(resolvedPath !== undefined ? { resolvedPath } : {}) });
}
