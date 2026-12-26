/** The session sockets work when the temp folder's path is too long for one, with the built readers.
 *  Run: pnpm smoke:claude-long-temp-folder */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SUN_PATH_MAX_BYTES } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { openCommandFeed } from "../src/command-feed.js";
import { openWakeFeed, wakeSocketPath } from "../src/wake-feed.js";

/** Use a temp folder whose path has this many bytes. */
function useTempFolder(root: string, bytes: number): void {
  process.env.TMPDIR = join(root, "d".repeat(bytes - root.length - 1));
  mkdirSync(process.env.TMPDIR, { recursive: true });
}

async function until(test: () => boolean): Promise<boolean> {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((done) => setTimeout(done, 20))) if (test()) return true;
  return test();
}

if (process.platform === "win32") {
  skipSuite("long-temp-folder covers Unix sockets; Windows uses named pipes");
} else {
  const { check, finish } = createSuite();
  // In /tmp itself: the boundary cells need a short path, whatever temp folder this suite is given.
  const root = mkdtempSync("/tmp/cotal-long-");
  const children: ChildProcess[] = [];
  /** A reader as Claude Code starts it: beside the server, with the same temp folder. */
  const startReader = (file: string, ...args: string[]) => {
    children.push(spawn(process.execPath, [new URL(`../dist/${file}`, import.meta.url).pathname, ...args], {
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR }, stdio: ["ignore", "ignore", "inherit"],
    }));
  };
  const opened = <T>(open: Promise<T>) => open.then((feed) => ({ feed, refusal: "" }), (error: Error) => ({ feed: undefined, refusal: error.message }));
  try {
    useTempFolder(root, 150);
    const wake = await opened(openWakeFeed(process.pid));
    check("the wake socket opens with a temp folder of 150 bytes", wake.feed !== undefined, wake.refusal);
    startReader("monitor.cjs", "--native", "--session", "long-session");
    check("the built wake reader finds it", await until(() => wake.feed?.watched("long-session") ?? false));
    wake.feed?.close();
    const command = await opened(openCommandFeed(process.pid, { warn: () => {} }));
    check("the command socket opens", command.feed !== undefined, command.refusal);
    startReader("command-reader.cjs", "read", "--claude", "2.1.330");
    check("the built command reader finds it", await until(() => command.feed !== undefined && command.feed.unsupported() === undefined), command.feed?.unsupported());
    command.feed?.close();

    // A reader knows no server's process id beforehand, so the length of one must not move the folder.
    const rest = `/cotal-claude-wake-${process.getuid!()}/4194304-4194304.sock.native`.length;
    useTempFolder(root, SUN_PATH_MAX_BYTES - rest);
    check("a temp folder with room for the longest socket name is used", wakeSocketPath(1, 1).startsWith(`${process.env.TMPDIR}/`), wakeSocketPath(1, 1));
    useTempFolder(root, SUN_PATH_MAX_BYTES + 1 - rest);
    check("with one byte less room, short process ids give /tmp too", wakeSocketPath(1, 1).startsWith("/tmp/cotal-claude-wake-"), wakeSocketPath(1, 1));
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
  finish();
}
