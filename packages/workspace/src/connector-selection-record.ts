export interface Selection { readonly v: 1; readonly entry: string; readonly version: string; readonly root: string; readonly snapshot?: string }
export class UnreadableConnectorSelection extends Error {
  constructor(path: string, reason: string) {
    super(`connector retention selection at ${path} is unreadable: ${reason}. Run \`cotal ext seed --repair\` to repair the connectors.`);
  }
}

export function parseSelection(bytes: Buffer, path: string): Selection {
  let record: unknown;
  try { record = JSON.parse(bytes.toString("utf8")); }
  catch { throw new UnreadableConnectorSelection(path, "invalid JSON"); }
  const selection = record as Selection | null;
  if (selection?.v !== 1 || typeof selection.version !== "string" || typeof selection.root !== "string" || typeof selection.entry !== "string")
    throw new UnreadableConnectorSelection(path, "unrecognized record shape");
  return selection;
}
