type Reply = { code: number; stdout: string; stderr: string };

/** The JSON document a command wrote on stdout. A reply that does not parse throws with both streams, each labelled and whole. */
export function readJson(reply: Reply, place: string) {
  try {
    return JSON.parse(reply.stdout.trim());
  } catch (error) {
    throw new Error(`${place}: stdout is not one JSON document (exit ${reply.code}): ${(error as Error).message}\n` +
      `--- stdout ---\n${reply.stdout}\n--- stderr ---\n${reply.stderr}`);
  }
}
