/** The session sockets work when the temp folder's path is too long for one, with the built readers.
 *  Run: pnpm smoke:claude-long-temp-folder */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { commandSocketPath, openCommandFeed } from "../src/command-feed.js";
import { nativeSocketPath, openWakeFeed, wakeSocketPath, wakeSockets } from "../src/wake-feed.js";

async function until(test: () => boolean): Promise<boolean> {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((done) => setTimeout(done, 20))) if (test()) return true;
  return test();
}

const binds = (path: string) => new Promise<boolean>((done) => {
  const server = createServer().once("error", () => done(false));
  server.listen(path, () => server.close(() => done(true)));
});
const dials = (path: string) => new Promise<boolean>((done) => {
  const socket = connect(path, () => { socket.destroy(); done(true); }).once("error", () => done(false));
});

if (process.platform === "win32") {
  skipSuite("long-temp-folder covers Unix sockets; Windows uses named pipes");
} else {
  const { check, finish } = createSuite();
  // In /tmp itself: the cells at the limit need a short path, whatever temp folder this suite is given.
  const root = mkdtempSync("/tmp/cotal-long-");
  const children: ChildProcess[] = [], used = new Set<string>();
  /** Use a temp folder whose path has this many bytes. */
  const useTempFolder = (bytes: number, fill = "d") => {
    process.env.TMPDIR = join(root, fill.repeat(bytes - root.length - 1));
    mkdirSync(process.env.TMPDIR, { recursive: true });
  };
  /** A reader as Claude Code starts it: beside the server, with the same temp folder. */
  const startReader = (file: string, ...args: string[]) => {
    children.push(spawn(process.execPath, [fileURLToPath(new URL(`../dist/${file}`, import.meta.url)), ...args], {
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR }, stdio: ["ignore", "ignore", "inherit"],
    }));
  };
  const opened = <T>(open: Promise<T>) => open.then((feed) => ({ feed, refusal: "" }), (error: Error) => ({ feed: undefined, refusal: error.message }));
  const inTempFolder = (path: string) => { used.add(dirname(path)); return path.startsWith(`${process.env.TMPDIR}/`); };
  try {
    useTempFolder(150);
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

    // Two sandboxes can share /tmp and give their processes the same ids.
    const first = [wakeSocketPath(1, 1), commandSocketPath(1, 1)];
    useTempFolder(150, "e");
    const second = [wakeSocketPath(1, 1), commandSocketPath(1, 1)];
    check("another long temp folder gets other sockets for the same process ids", ![...first, ...second].some(inTempFolder) && new Set([...first, ...second]).size === 4, { first, second });

    // The longest path this system binds, measured here and not taken from the constant under test.
    let limit = 90;
    while (await binds(join(root, "s".repeat(limit + 1 - root.length - 1)))) limit++;
    for (const [kind, name, open, path] of [
      ["wake", nativeSocketPath(`${process.pid}-${process.pid}.sock`), () => openWakeFeed(process.pid), () => wakeSocketPath(process.pid)],
      ["cmd", `${process.pid}-${process.pid}.sock`, () => openCommandFeed(process.pid, { warn: () => {} }), () => commandSocketPath(process.pid)],
    ] as const) {
      const rest = `/cotal-claude-${kind}-${process.getuid!()}/${name}`.length;
      for (const extra of [0, 1]) {
        useTempFolder(limit + extra - rest);
        const { feed, refusal } = await opened<{ close(): void }>(open());
        const socket = path(), longest = kind === "wake" ? nativeSocketPath(socket) : socket;
        check(`${kind}: ${extra ? "one byte over the system's limit, the sockets open in /tmp" : `at the system's limit of ${limit} bytes, they stay in the temp folder`} and answer`,
          inTempFolder(socket) === !extra && await dials(socket) && await dials(longest), { refusal, socket, bytes: longest.length });
        if (kind === "wake") check("...where a reader finds them", JSON.stringify(wakeSockets(process.pid)) === JSON.stringify([socket]), wakeSockets(process.pid));
        feed?.close();
      }
    }
  } finally {
    for (const child of children) child.kill("SIGKILL");
    // Only the folders this suite's own temp folders are the name of.
    for (const dir of used) if (/^\/tmp\/cotal-claude-(wake|cmd)-\d+-[0-9a-f]{12}$/.test(dir) && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
  finish();
}
