import { lstatSync } from "node:fs";
import { join } from "node:path";

/** Read the stopped clone before the broker has a chance to skip or modify a damaged stream. */
export function hasDisplayLabelFiles(store: string, account: string, stream: string): boolean {
  let path = store;
  for (const component of ["jetstream", account, "streams", stream]) {
    path = join(path, component);
    try {
      if (!lstatSync(path).isDirectory()) throw new Error(`expected a directory at ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error(`${stream}: display label store could not be read: ${(error as Error).message}`, { cause: error });
    }
  }
  return true;
}
