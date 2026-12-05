import { basename, join } from "node:path";
import { oneLine } from "@cotal-ai/core";
import { executionIdentity } from "./execution-identity.js";
import { readLocalRecordSource, shellPath } from "./local-record-source.js";
import { assertRecordIdentity } from "./pid.js";
import { spaceKey } from "./auth-paths.js";

/** Use the controller's recorded definition, including a stack-owned Manager's name. */
export function standaloneConnectorRefusal(error: unknown, version: string | undefined): unknown {
  if (!version || !executionIdentity()?.standaloneManagerHome) return error;
  const option = (name: string) => {
    const index = process.argv.indexOf(name);
    return index === -1 ? undefined : process.argv[index + 1];
  };
  const space = option("--space"), root = option("--root"), directory = option("--state-directory"), id = option("--service-instance");
  if (!space || !root || !directory || !id || basename(id) !== id || !/^[a-f0-9-]{36}$/.test(id)) return error;
  try {
    const instance = JSON.parse(readLocalRecordSource(join(directory, `${spaceKey(id)}.json`), 128 * 1024, true)?.toString() ?? "null")?.value;
    const definition = instance?.definition;
    if (instance?.instanceId !== id || instance?.launchRequestId !== option("--launch-request") || instance?.process?.pid !== process.pid ||
        typeof instance.process.token !== "string" || assertRecordIdentity(instance.process).kind !== "match" || typeof definition !== "string") return error;
    const restart = definition === "stack-manager"
      ? `cotal down --with-agents --yes --space ${shellPath(space)} && cotal up --space ${shellPath(space)}`
      : `cotal service restart ${shellPath(definition)} --instance ${shellPath(id)} --with-agents --yes --space ${shellPath(space)}`;
    const cause = oneLine(error instanceof Error ? error.message : String(error)).split(/\. (?:[Rr]un|[Rr]einstall|[Rr]e-add) /, 1)[0];
    return new Error(`The Manager's ${version} connector copy could not be used: ${cause}. When its agents finish, run \`cd ${shellPath(root)} && ${restart}\` to start the Manager from the installed release.`, { cause: error });
  } catch { return error; }
}
