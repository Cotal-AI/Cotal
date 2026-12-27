import { pathToFileURL } from "node:url";

const entry = process.env.CANDIDATE_MANAGER_ENTRY;
const space = process.env.CANDIDATE_SPACE;
const servers = process.env.CANDIDATE_SERVERS;
const workspaceRoot = process.env.CANDIDATE_WORKSPACE_ROOT;
const seat = process.env.CANDIDATE_SEAT;
if (!entry || !space || !servers || !workspaceRoot || !seat) process.exit(2);

let manager;
try {
  const { Manager } = await import(pathToFileURL(entry).href);
  manager = new Manager({ space, servers, runtime: "pty", workspaceRoot });
  await manager.start();
  const adopted = manager.agents.get(seat);
  process.send?.({
    kind: "ready",
    adopted: adopted !== undefined,
    adoptedControl: adopted?.control ?? undefined,
  });
} catch (error) {
  process.send?.({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "status") {
    try {
      process.send?.({ kind: "status", status: manager.managerStatusData() });
    } catch (error) {
      process.send?.({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (msg.kind === "screen") {
    try {
      const session = manager.agents.get(seat)?.handle.attach?.();
      process.send?.({ kind: "screen", text: session ? String(await session.backlog()) : "" });
    } catch (error) {
      process.send?.({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (msg.kind === "seat-facts") {
    const adopted = manager.agents.get(seat);
    process.send?.({ kind: "seat-facts", hostPid: adopted?.handle.pid, lifecycleUid: adopted?.lifecycleUid });
    return;
  }
  if (msg.kind === "stop") {
    try {
      await manager.stop({ withAgents: true });
      process.send?.({ kind: "stopped" });
      process.exit(0);
    } catch (error) {
      process.send?.({ kind: "error", message: error instanceof Error ? error.message : String(error) });
      process.exit(1);
    }
  }
});
