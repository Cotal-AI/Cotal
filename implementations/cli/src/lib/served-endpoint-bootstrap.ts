import { CommandFailure, DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, getSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";

/** Register and bind the endpoints a controller delivery member was asked to serve. The signer stays
 * in this controller process; the child receives only the credentials written by the bootstrap. */
export async function bootstrapControllerServedEndpoints(target: {
  root: string;
  space: string;
  server: string;
  serve: readonly string[];
  tls: boolean;
}): Promise<void> {
  const { root, space, server, serve, tls } = target;
  const store = workspaceSecretStore(root);
  const auth = await getSpaceAuth(store, space);
  if (!auth) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the static space trust is missing, so ${serve.join(", ")} cannot be registered; nothing was served`, { target: { root, space } });
  for (const name of serve) {
    const spec = DAEMON_ENDPOINT_BOOTSTRAPS[name];
    if (spec === undefined) throw new CommandFailure("refused", "USAGE_INVALID", `--serve ${name}: the delivery daemon serves only ${Object.keys(DAEMON_ENDPOINT_BOOTSTRAPS).join(", ")}`, { target: { root, space } });
    await bootstrapDaemonEndpoint({ auth, servers: server, space, tls, store, log: (line) => process.stderr.write(`${line}\n`) }, spec());
  }
}
