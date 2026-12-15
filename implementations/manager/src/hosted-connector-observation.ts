import type { Manager } from "./manager.js";

/** Answer the machine daemon's explicit connector observation on its retained parent channel. */
export function answerConnectorQuestion(frame: { kind?: unknown; attemptId?: unknown }, manager: Pick<Manager, "hostedConnectors">, send: (frame: object) => void = frame => { if (process.connected) process.send?.(frame, () => {}); }): boolean {
  if (frame.kind !== "machine-connectors" || typeof frame.attemptId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(frame.attemptId)) return false;
  const base = { kind: "machine-connectors-result", attemptId: frame.attemptId };
  const answer = (result: object) => send({ ...base, ...result });
  void manager.hostedConnectors().then(connectors => answer({ ok: true, connectors }), () => answer({ ok: false }));
  return true;
}
