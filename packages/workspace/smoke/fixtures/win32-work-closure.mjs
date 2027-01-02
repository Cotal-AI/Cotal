import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const [mode, dir, ...args] = process.argv.slice(2);
const stay = () => setInterval(() => {}, 1_000);

function child(role, detached = true) {
  const proc = spawn(process.execPath, [self, role, dir], { detached, stdio: "ignore", windowsHide: true });
  if (detached) proc.unref();
  return proc.pid;
}

switch (mode) {
  case "tree":
    child("attached", false);
    child("middle");
    child("detached");
    writeFileSync(join(dir, "root"), String(process.pid));
    stay();
    break;
  case "middle":
    child("grandchild");
    writeFileSync(join(dir, "middle"), String(process.pid));
    break;
  case "attached":
  case "detached":
  case "grandchild":
    writeFileSync(join(dir, mode), String(process.pid));
    stay();
    break;
  case "hold":
    writeFileSync(join(dir, "root"), String(process.pid));
    stay();
    break;
  case "contract":
    console.log(JSON.stringify({ cwd: process.cwd(), args, marker: process.env.WORK_TEST_MARK, nodeOptions: process.env.NODE_OPTIONS }));
    console.error("fixture stderr");
    process.exitCode = 37;
    break;
  case "terminal": {
    writeFileSync(join(dir, "terminal-start"), JSON.stringify({
      pid: process.pid,
      stdin: process.stdin.isTTY === true,
      stdout: process.stdout.isTTY === true,
      stderr: process.stderr.isTTY === true,
      columns: process.stdout.columns,
      rows: process.stdout.rows,
    }));
    process.on("SIGINT", () => process.stdout.write("INTERRUPTED\n", () => process.exit(41)));
    // Sample the real console through Node's TTY handle; its public dimensions are cached until a
    // resize event, which the Windows build does not reliably emit for an inherited console.
    const dimensions = () => {
      const size = [];
      if (process.stdout._handle.getWindowSize(size) !== 0) throw new Error("cannot read the console dimensions");
      return size.join("x");
    };
    let size = dimensions();
    console.log(`SIZE:${size}\x1b[31mCOLOR\x1b[0m`);
    setInterval(() => {
      const current = dimensions();
      if (current === size) return;
      size = current;
      console.log(`RESIZED:${size}`);
    }, 100);
    break;
  }
  default:
    throw new Error("unknown Windows work smoke fixture mode");
}
