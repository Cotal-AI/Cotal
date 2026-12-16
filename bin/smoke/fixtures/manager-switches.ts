import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Per-space switches a Manager child's preload reads. A switch file is `<name>--<space>`, so a
 *  switch acts on one space's Manager only. `drop-abort` and `quiet-prepare` act once and are removed
 *  by the child; `refuse-abort` and `fail-inspect` hold until cleared; `exit` makes the child exit;
 *  `stray` sends one rollback answer for an attempt that is not current. Every abort a child receives
 *  is counted in `aborts--<space>`. */
export function managerSwitches(dir: string) {
  const file = (name: string, space: string) => join(dir, `${name}--${space}`);
  const preload = `if (process.argv.includes('__machine-manager')) {
  const fs = await import('node:fs');
  const space = process.argv[process.argv.indexOf('--space') + 1];
  const file = (name) => ${JSON.stringify(dir)} + '/' + name + '--' + space;
  const on = (name) => fs.existsSync(file(name));
  const take = (name) => { try { fs.unlinkSync(file(name)); return true; } catch { return false; } };
  setInterval(() => {
    if (take('exit')) process.exit(1);
    if (take('stray')) process.send({ kind: 'machine-generation-result', attemptId: 'stale-attempt', op: 'abort', ok: true });
  }, 100).unref();
  const send = process.send.bind(process);
  process.send = (frame, ...rest) => {
    if (frame && frame.kind === 'machine-generation-result' && frame.op === 'prepare' && take('quiet-prepare')) return true;
    return send(frame, ...rest);
  };
  const listen = process.on.bind(process);
  process.on = (event, handler) => {
    if (event !== 'message') return listen(event, handler);
    return listen('message', (frame) => {
      if (frame && frame.kind === 'machine-generation' && frame.op === 'inspect' && on('fail-inspect')) {
        send({ kind: 'machine-generation-result', attemptId: frame.attemptId, op: 'inspect', ok: true });
        return;
      }
      if (frame && frame.kind === 'machine-generation' && frame.op === 'abort') {
        fs.appendFileSync(file('aborts'), 'x');
        if (take('drop-abort')) return;
        if (on('refuse-abort')) { send({ kind: 'machine-generation-result', attemptId: frame.attemptId, op: 'abort', ok: false }); return; }
      }
      handler(frame);
    });
  };
}`;
  return {
    install: () => { process.execArgv.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`); },
    set: (name: "drop-abort" | "quiet-prepare" | "refuse-abort" | "fail-inspect" | "exit" | "stray", space: string) => writeFileSync(file(name, space), ""),
    clear: (name: "refuse-abort" | "fail-inspect", space: string) => rmSync(file(name, space), { force: true }),
    pending: (name: "drop-abort" | "quiet-prepare" | "exit" | "stray", space: string) => { try { readFileSync(file(name, space)); return true; } catch { return false; } },
    aborts: (space: string) => { try { return readFileSync(file("aborts", space), "utf8").length; } catch { return 0; } },
  };
}
