/**
 * Slow log hardening against a live daemon. A preload makes every child-process call whose
 * arguments name a rotation temp (`daemon.log.<pid>.tmp`) slow: a child that writes a start marker,
 * waits about 2 s, writes an end marker, then runs the real command. Both node:child_process entries
 * are intercepted, so a hardening that went back to the synchronous entry blocks the event loop and
 * the status read below misses its 1 s limit.
 *
 * Run as: node --import <this>?markers=<dir> _fixture-native-log-slow.mjs <repo> <state> <socket> <dir>
 * On Linux, where hardening runs no child, `COTAL_SLOW_HARDEN_FAKE=1` makes the log module's hardening
 * call one through the same seam, so the same shape runs over a Unix socket.
 */
import childProcess from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const markers = new URL(import.meta.url).searchParams.get("markers");
if (markers) {
  mkdirSync(markers, { recursive: true });
  const rotation = (args) => Array.isArray(args) && args.some((arg) => /daemon\.log\.\d+\.tmp$/.test(String(arg)));
  const slowArgs = (tag) => ["-e", `require("fs").appendFileSync(${JSON.stringify(join(markers, "events"))}, "start ${tag}\\n");
    setTimeout(() => require("fs").appendFileSync(${JSON.stringify(join(markers, "events"))}, "end ${tag}\\n"), 2000);`];
  const { execFile, execFileSync } = childProcess;
  childProcess.execFileSync = (file, args, ...rest) => {
    if (!rotation(args)) return execFileSync(file, args, ...rest);
    appendFileSync(join(markers, "events"), "entry sync\n");
    execFileSync(process.execPath, slowArgs("sync"));
    return process.platform === "win32" ? execFileSync(file, args, ...rest) : Buffer.alloc(0);
  };
  childProcess.execFile = (file, args, options, callback) => {
    if (!rotation(args)) return execFile(file, args, options, callback);
    appendFileSync(join(markers, "events"), "entry async\n");
    return execFile(process.execPath, slowArgs("async"), (error) => {
      if (error) return callback(error);
      if (process.platform === "win32") return execFile(file, args, options, callback);
      callback(null, "", "");
    });
  };
  syncBuiltinESMExports();
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const [repo, state, socket, markerDir] = process.argv.slice(2);
  const built = (path) => import(pathToFileURL(join(repo, "bin", "dist", "daemon", path)).href);
  const nativeLog = await built("native-log.js");
  const { serveDaemon } = await built("server.js");
  const { cachedDaemonStatus } = await built("client.js");
  const events = join(markerDir, "events");
  let settled = Promise.resolve();
  nativeLog.setNativeLogHardeningForTest((real) => (path) => {
    const running = process.env.COTAL_SLOW_HARDEN_FAKE === "1"
      ? new Promise((resolve, reject) => childProcess.execFile("icacls-fake", [path], {}, (error) => error ? reject(error) : resolve()))
      : real(path);
    settled = running.catch(() => {});
    return running;
  });
  nativeLog.captureNativeDaemonOutput(state);
  const paths = { ...(socket.startsWith("\\\\") ? {} : { dir: state }), socket, state, lock: join(state, "daemon.lock") };
  const daemon = await serveDaemon({ paths, version: "0.0.0-slow-hardening", sessionDir: state });
  const line = (i) => `slow ${String(i).padStart(4, "0")} ${"n".repeat(40)}\n`;
  for (let i = 0; i < 1400; i++) process.stderr.write(line(i));
  const wait = Date.now() + 5000;
  while (!(existsSync(events) && readFileSync(events, "utf8").includes("start ")) && Date.now() < wait) await new Promise((resolve) => setTimeout(resolve, 20));
  const atRequest = existsSync(events) ? readFileSync(events, "utf8") : "";
  const started = Date.now();
  const status = await cachedDaemonStatus({ paths });
  const answeredMs = Date.now() - started;
  const atReply = existsSync(events) ? readFileSync(events, "utf8") : "";
  await settled;
  await new Promise((resolve) => setImmediate(resolve));
  process.stderr.write("slow-done\n");
  const published = readFileSync(join(state, "daemon.log"), "utf8");
  await daemon.close();
  writeSync(1, `${JSON.stringify({ answered: status?.pid === process.pid, answeredMs, atRequest, atReply, events: readFileSync(events, "utf8"), published })}\n`);
  process.exit(0);
}
