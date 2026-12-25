// Stop a process that keeps starting short programs, many times, with the stop as it is on main and as changed.
import { spawn } from "node:child_process";
import { WindowsSeatStop as Before } from "./implementations/manager/src/runtime/windows-stop-before.js";
import { WindowsSeatStop as After } from "./implementations/manager/src/runtime/windows-stop.js";
const ROUNDS = Number(process.argv[2] ?? 40);
const busy = "const { spawn } = require('node:child_process'); const one = () => { const c = spawn(process.env.ComSpec, ['/d', '/c', 'exit'], { stdio: 'ignore', windowsHide: true }); c.once('exit', one); c.once('error', one); }; for (let i = 0; i < 4; i++) one(); console.log('busy');";
const run = async (name: string, Stop: typeof Before | typeof After) => {
  const failed = new Map<string, number>(); const times: number[] = []; let left = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const child = spawn(process.execPath, ["-e", busy], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const stop = new Stop(() => child.pid ?? 0);
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    child.stdout.resume();
    await new Promise((resolve) => setTimeout(resolve, 100 + (i * 7) % 90));
    const at = Date.now();
    try { await stop.stop(0, 9_000, () => gone); times.push(Date.now() - at); }
    catch (error) {
      const text = (error as Error).message.replace(/\d{3,}/g, "N"); failed.set(text, (failed.get(text) ?? 0) + 1);
      left++; child.kill(); await gone; stop.close();
    }
  }
  times.sort((a, b) => a - b);
  console.log(`${name}: ${ROUNDS} stops, ${ROUNDS - left} proved, ${left} refused; ms median ${times[times.length >> 1]}, longest ${times.at(-1)}`);
  for (const [text, n] of failed) console.log(`  ${n} x ${text}`);
  return left;
};
const before = await run("before", Before), after = await run("after", After);
console.log(before > 0 ? "ok   the fault shows on the code as it is on main" : "NOTE the fault did not show before the change");
console.log(after === 0 ? "ok   every stop is proved with the change" : "BAD  a stop was refused with the change");
process.exit(after === 0 ? 0 : 1);
