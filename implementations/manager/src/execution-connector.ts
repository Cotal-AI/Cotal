import { registry, type Connector, type ConnectorSetupProvider } from "@cotal-ai/core";
import { connectorInstallHint, manifestExtensionNames, materializeFromManifest } from "@cotal-ai/workspace";

type ExecutionHooks = "buildLaunch" | "launchUnavailable" | "seatModes" | "eventChannel" | "waitsForOperator";

type AwaitableHooks<T> = {
  [K in keyof T]: NonNullable<T[K]> extends (...args: infer Args) => infer Result
    ? (...args: Args) => Result | Promise<Result>
    : T[K];
};

/** Local connectors and private executors expose the same launch operations. The Manager still
 * owns admission and waits for each result before it publishes dependent state. */
export type ExecutionConnector = Omit<Connector, ExecutionHooks | "resumeTranscript"> & AwaitableHooks<Pick<Connector, ExecutionHooks>> & {
  /** The Manager checks support; transcript lookup stays with the caller that holds the file. */
  readonly resumeTranscript?: Connector["resumeTranscript"] | true;
};

export interface ConnectorExecution {
  resolveConnector(name: string): Promise<ExecutionConnector>;
  prepareConnector(name: string, cotal: string[], resolvedBinaries: Readonly<Record<string, string>>): Promise<void>;
}

/** The requested connector is absent from this Manager's installed extension manifest. */
export class ConnectorNotInstalled extends Error {}

/** A library uses its composition root's registry. An installed Manager checks membership and
 * pins the provider to the executing release before it loads any connector code. */
export async function resolveExecutionConnector(name: string, installed: boolean, version: string): Promise<Connector> {
  if (!installed) return registry.resolve<Connector>("connector", name);
  if (!manifestExtensionNames("connector").includes(name)) throw new ConnectorNotInstalled(connectorInstallHint(name));
  return materializeFromManifest<Connector>({ kind: "connector", name }, { hint: ref => connectorInstallHint(ref.name), expectedGeneration: version });
}

export async function prepareExecutionConnector(connector: ExecutionConnector, version: string, cotal: string[], resolvedBinaries: Readonly<Record<string, string>>): Promise<void> {
  if (!connector.setup) throw new Error("Claude connector has no setup provider");
  const provider = await materializeFromManifest<ConnectorSetupProvider>(connector.setup, { expectedGeneration: version });
  if (!provider.connector) throw new Error("Claude connector has no install action");
  await provider.connector.run({ cotal, machineHost: true, resolvedBinaries });
}
