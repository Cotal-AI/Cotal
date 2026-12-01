import { existsSync } from "node:fs";
import { writeSecretFileCreateOnly } from "@cotal-ai/core";

/** On a scheduled tick, publish a first attempt record that could not be saved earlier. It never replaces
 *  a record another writer created, and returns false only while the write itself keeps failing. */
export function publishFirstAttempt(file: string, record: object, write: (publish: () => void) => void): boolean {
  if (existsSync(file)) return true;
  try {
    write(() => writeSecretFileCreateOnly(file, `${JSON.stringify(record)}\n`));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST";
  }
}
