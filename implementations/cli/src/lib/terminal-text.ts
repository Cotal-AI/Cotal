import { stripVTControlCharacters } from "node:util";

/** Prepare peer text for display without changing stored or structured message data. */
export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
