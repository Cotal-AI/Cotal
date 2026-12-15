import { CONNECTOR_VERSION } from "./version.generated.js";

/** The version of the connector this process runs: the release stamped into the build. */
export function connectorVersion(): string {
  return CONNECTOR_VERSION;
}
