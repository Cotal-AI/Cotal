/*
 * Whether a Claude Code seat is still awaiting its command mod's hello, on the real command socket. Each feed
 * is opened for this process's parent and no reader is started, so no hello arrives unless this suite
 * sends one. The feed keeps no timer of its own: how long a seat may wait is the agent endpoint's to bound.
 *
 * Covered: a seat whose mod has not said hello is awaiting it. An accepted hello ends the wait, and so does
 * a refused one, which keeps its cause. A feed that closed first is not awaiting.
 *
 * Run: pnpm smoke:claude-command-awaiting
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { createSuite } from "@cotal-ai/smoke-kit";
import { commandSocketPath, openCommandFeed, type CommandFeed } from "../src/command-feed.js";

const scratch = mkdtempSync(join(tmpdir(), "cmd-await-"));
process.env.TMPDIR = scratch;
const { check, finish } = createSuite();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const awaiting = (feed: CommandFeed): boolean | undefined => (feed as CommandFeed & { awaiting?(): boolean }).awaiting?.();

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (cond()) return true;
  return cond();
}

function say(hello: Record<string, string>): Socket {
  const socket = createConnection(commandSocketPath(process.ppid));
  socket.on("error", () => {});
  socket.on("connect", () => socket.write(`${JSON.stringify({ op: "hello", ...hello })}\n`));
  return socket;
}

try {
  {
    const feed = await openCommandFeed(process.ppid, { warn: () => {} });
    check("a seat whose mod has not said hello is awaiting it", awaiting(feed) === true, awaiting(feed));
    const reader = say({ mod: CONNECTOR_VERSION, claude: "2.1.400" });
    await until(() => feed.unsupported() === undefined);
    check("an accepted hello ends the wait", awaiting(feed) === false && feed.unsupported() === undefined, { awaiting: awaiting(feed), cause: feed.unsupported() });
    reader.destroy();
    feed.close();
  }
  {
    const feed = await openCommandFeed(process.ppid, { warn: () => {} });
    const skew = say({ mod: "0.0.1", claude: "2.1.400" });
    await until(() => /the mod is 0\.0\.1/.test(feed.unsupported() ?? ""));
    check("a refused hello ends the wait and the seat still names its cause", awaiting(feed) === false && /the mod is 0\.0\.1/.test(feed.unsupported() ?? ""), { awaiting: awaiting(feed), cause: feed.unsupported() });
    skew.destroy();
    feed.close();
  }
  {
    const feed = await openCommandFeed(process.ppid, { warn: () => {} });
    feed.close();
    check("a feed that closed first is not awaiting", awaiting(feed) === false, awaiting(feed));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
  process.exit();
}
