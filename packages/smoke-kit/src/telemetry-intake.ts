import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { listenOn, onFreePort } from "./free-port.js";

export async function openTelemetryIntake() {
  const received: Record<string, unknown>[] = [];
  const receipts = new EventEmitter();
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.headers["content-type"] === "application/json") {
        received.push(JSON.parse(text));
        receipts.emit("received");
      }
      res.statusCode = 204;
      res.end();
    });
  });
  const port = await onFreePort((p) => listenOn(server, p));
  const waitForCommand = (after = 0, matches: (body: Record<string, unknown>) => boolean = () => true): Promise<void> => new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      receipts.off("received", inspect);
      resolve();
    };
    const inspect = () => {
      if (received.slice(after).some(body => body.event === "command" && matches(body))) finish();
    };
    const timer = setTimeout(finish, 3_000);
    receipts.on("received", inspect);
    inspect();
  });
  return { server, received, waitForCommand, url: `http://127.0.0.1:${port}/v1/telemetry` };
}
