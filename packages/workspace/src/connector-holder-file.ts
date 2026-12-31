import { randomBytes } from "node:crypto";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorHolder } from "./connector-holder-identity.js";

export function createConnectorHolderFile(directory: string, holder: ConnectorHolder): string {
  const file = join(directory, `${randomBytes(16).toString("hex")}.json`);
  const bytes = JSON.stringify(holder);
  // Only clean up a file this call created. An exclusive open can fail on an existing holder.
  const fd = openSync(file, "wx", 0o600);
  const errors: unknown[] = [];
  try { writeFileSync(fd, bytes); } catch (error) { errors.push(error); }
  try { closeSync(fd); } catch (error) { errors.push(error); }
  if (errors.length === 0) return file;

  try { rmSync(file, { force: true }); }
  catch (cleanup) {
    throw new AggregateError([...errors, cleanup],
      `Could not write connector holder ${file}: ${errors[0]}. Could not remove it: ${cleanup}`, { cause: errors[0] });
  }
  throw errors[0];
}
