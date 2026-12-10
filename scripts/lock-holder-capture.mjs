import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// While an update step waits on the closure lock, record who holds it and what the daemon logged,
// early enough that a daemon relaunch cannot overwrite the log. A watch only observes: it never
// throws into the call, and a part that cannot be read is recorded as "capture failed: <reason>".
// Every read is asynchronous, so a read that hangs cannot stop the timer that gives up on it.

const WAITING = /waiting for another cotal command \(pid (\d+)\) to finish changing this installation/g;
const FLAG = /^(?:-[A-Za-z]|--[A-Za-z][A-Za-z0-9-]{0,31})$/;
const WORD = /^[a-z_][a-z-]{0,23}$/;
const NAME = /^[A-Za-z0-9._-]{1,48}$/;
const LEAD_MS = 5000;
const ARM_ABOVE_MS = 15000;
const RESCAN = 160;
const MAX_ARGS = 32;
const MAX_CHAIN = 32;
const MAX_HOLDERS = 5;

// A file error names a path in its message, so only its code is kept.
const failed = error => `capture failed: ${(typeof error?.code === 'string' ? error.code : String(error?.message ?? error).split('\n')[0]).slice(0, 200)}`;
const unfinished = limitMs => ({ state: 'failed', note: `capture failed: not finished in ${limitMs % 1000 === 0 ? `${limitMs / 1000} s` : `${limitMs} ms`}` });
const leaf = text => {
  const name = text.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  return NAME.test(name) && !name.includes('eyJ') ? name : '<arg>';
};

/** The pid the product's waiting line names, if the text carries that line. */
export function waitingHolderPid(text) {
  const match = new RegExp(WAITING.source).exec(String(text ?? ''));
  const pid = match ? Number(match[1]) : undefined;
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** A command line by shape: the program and path arguments by basename, flag names without their
 *  values, short lowercase words that do not follow a flag, and nothing else. */
export function shapeCommandLine(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return '';
  const shaped = [leaf(String(argv[0]))];
  let afterFlag = false;
  for (const raw of argv.slice(1, MAX_ARGS)) {
    const arg = String(raw);
    if (arg.length > 1 && arg.startsWith('-')) {
      const equals = arg.indexOf('=');
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (!FLAG.test(name) || name.includes('eyJ')) { shaped.push('<arg>'); afterFlag = false; continue; }
      shaped.push(equals === -1 ? name : `${name}=<value>`);
      afterFlag = equals === -1;
      continue;
    }
    if (afterFlag) { shaped.push('<value>'); afterFlag = false; continue; }
    if (/[\\/]/.test(arg)) shaped.push(leaf(arg));
    else shaped.push(WORD.test(arg) ? arg : '<arg>');
  }
  if (argv.length > MAX_ARGS) shaped.push('<more>');
  return shaped.join(' ');
}

async function readProcess(procRoot, pid) {
  const directory = join(procRoot, String(pid));
  const stat = await readFile(join(directory, 'stat'), 'utf8');
  const parts = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  const ppid = Number(parts[1]), start = parts[19];
  if (!Number.isSafeInteger(ppid) || !/^\d+$/.test(start ?? '')) throw new Error(`process ${pid} has an unreadable stat record`);
  let command;
  try { command = shapeCommandLine((await readFile(join(directory, 'cmdline'), 'utf8')).slice(0, 16384).split('\0').filter(Boolean)); }
  catch (error) { command = `<unreadable: ${error?.code ?? 'error'}>`; }
  return { pid, ppid, start, command };
}

async function holderChain(procRoot, pid) {
  const chain = [], seen = new Set();
  for (let next = pid; next > 0 && !seen.has(next) && chain.length < MAX_CHAIN;) {
    seen.add(next);
    let row;
    try { row = await readProcess(procRoot, next); }
    catch (error) {
      if (chain.length === 0) throw error;
      chain.push({ pid: next, state: 'failed', note: failed(error) });
      break;
    }
    chain.push(row);
    next = row.ppid;
  }
  return chain;
}

/** One watch per recorded call. onStderr takes the call's stderr so far; stop clears the timer;
 *  settled(limitMs) resolves with every capture made. Given a limit, it waits at most that long in
 *  all, and a part still running then is recorded as not finished, next to the parts that were. */
export function watchLockHolder({ timeoutMs, platform = process.platform, diagnostics, procRoot = '/proc', setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const captures = [], seen = new Set();
  let scanned = 0, timer, diagnosed = false, lastPid;

  const snapshot = async pid => {
    try { return { state: 'captured', chain: await holderChain(procRoot, pid) }; }
    catch (error) { return { state: 'failed', note: failed(error) }; }
  };
  const logAndLock = async stage => {
    try { return await diagnostics(stage); }
    catch (error) { return { state: 'failed', note: failed(error) }; }
  };
  const track = (record, parts) => {
    const entry = { record, done: [] };
    for (const [name, work] of Object.entries(parts)) {
      entry.done.push(work.then(value => { entry[name] = value; }, error => { entry[name] = { state: 'failed', note: failed(error) }; }));
    }
    captures.push(entry);
  };
  const start = (trigger, pid, stage, withDiagnostics) => {
    const record = { trigger, ...(pid === undefined ? {} : { pid }), capturedAt: new Date().toISOString() };
    if (platform !== 'linux') {
      captures.push({ record: { ...record, state: 'not-captured', note: `not captured on this platform (${platform})` }, done: [] });
      return;
    }
    track({ ...record, state: 'captured' }, {
      holder: pid === undefined ? Promise.resolve({ state: 'no-holder', note: 'no waiting line had been printed when this capture ran' }) : snapshot(pid),
      diagnostics: withDiagnostics ? logAndLock(stage) : Promise.resolve({ state: 'not-captured', note: 'the lock file and the daemon log were captured by an earlier capture of this call' }),
    });
  };

  if (Number.isFinite(timeoutMs) && timeoutMs > ARM_ABOVE_MS) {
    timer = setTimer(() => start('timeout', lastPid, 'at-timeout', true), timeoutMs - LEAD_MS);
    timer?.unref?.();
  }

  return {
    onStderr(text) {
      try {
        const value = String(text ?? '');
        if (value.length < scanned) scanned = 0;
        const from = Math.max(0, scanned - RESCAN);
        scanned = value.length;
        for (const match of value.slice(from).matchAll(WAITING)) {
          const pid = Number(match[1]);
          if (!Number.isSafeInteger(pid) || pid <= 0 || seen.has(pid)) continue;
          seen.add(pid);
          if (seen.size > MAX_HOLDERS) {
            captures.push({ record: { trigger: 'waiting-line', pid, state: 'not-captured', note: `more than ${MAX_HOLDERS} distinct holders were named; this one was not captured` }, done: [] });
            continue;
          }
          lastPid = pid;
          start('waiting-line', pid, 'during-wait', !diagnosed);
          diagnosed = true;
        }
      } catch { /* a watch never throws into the call */ }
    },
    stop() {
      if (timer !== undefined) clearTimer(timer);
    },
    async settled(limitMs) {
      let gaveUp;
      const everything = Promise.all(captures.flatMap(entry => entry.done));
      if (limitMs === undefined) await everything;
      else {
        let clock;
        // The real timer, never the injected one: the bound must hold even when a test's timer does not fire.
        await Promise.race([everything, new Promise(resolve => { clock = setTimeout(resolve, limitMs); clock.unref?.(); })]);
        clearTimeout(clock);
        gaveUp = unfinished(limitMs);
      }
      return captures.map(({ record, holder, diagnostics: logs }) => (record.state === 'captured'
        ? { ...record, holder: holder ?? gaveUp, diagnostics: logs ?? gaveUp }
        : { ...record }));
    },
  };
}
