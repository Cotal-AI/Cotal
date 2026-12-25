import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

// The app's own periods (desktop/src/main.ts): a recheck five minutes after a check that found no release, a 60 s
// poll, and automatic apply attempts ten minutes apart. After a check that found an update the next check is an
// hour away (APP_CHECK_INTERVAL). The hour is read from the source and is not measured here. The verdict waits
// for the shorter observable: after a check that found the update, a healthy page asks for the update file at once.
const CHECK_RETRY_MS = 5 * 60_000;
const POLL_MS = 60_000;
const SLACK_MS = 120_000;
const APPLY_GATE_MS = 10 * 60_000;
// The page reads the preference through a helper process that must start after the check returns. When that
// helper cannot be told apart, the file stays invalid this long after the check.
const HELPER_WAIT_MS = 60_000;
const DAEMON_CONTROL_MS = 35_000;
const stateFile = join(homedir(), 'Library/Application Support/ai.cotal.desktop/desktop-update.json');
const stamp = ms => new Date(ms).toISOString();
// Settings of a later format: a read of them fails. Damaged text no longer does; it answers that the choice is unknown.
const INVALID = Buffer.from('{"v":2,"auto":true,"notify":true}');

class DefectFailure extends Error {
  constructor(hop, detail) {
    super(`RED closed-window-preference: the "${hop}" hop did not happen: ${detail}`);
    this.code = `NO_${hop.toUpperCase()}`;
  }
}

/** A fault in this case's own setup or control. It is never the defect. */
class SetupFailure extends Error {
  constructor(code, detail) {
    super(`SETUP ERROR (not the defect): ${detail}`);
    this.code = code;
  }
}

/** The app's saved update state with when its file was last written. The release body is never copied. */
function savedState() {
  try {
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    return { present: true, v: saved.v, phase: saved.phase, reason: saved.reason ?? null, checkedAt: saved.checked_at ? stamp(saved.checked_at) : null,
      releaseVersion: saved.release?.version ?? null, modifiedAt: stamp(statSync(stateFile).mtimeMs) };
  } catch (error) { return { present: false, error: error.code ?? 'unreadable' }; }
}

/** The app's helper processes by name and id, never their arguments. */
async function childrenOf(run, pid) {
  const rows = await run('/bin/ps', ['-axo', 'pid=,ppid=,comm=']);
  return rows.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return match && Number(match[2]) === pid ? [{ pid: Number(match[1]), name: basename(match[3]) }] : [];
  });
}

/**
 * The preference read the app itself makes: the same request through the same `daemon desktop` bridge, which
 * answers it before it looks for the service. It reads the file and writes nothing. This is not `cotal update
 * --auto`, which recovers a damaged file by replacing it. Only the code and the app's own message are kept.
 */
function appPathRead({ node, cli, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [cli, 'daemon', 'desktop'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new SetupFailure('SETUP_READ', 'the app-path preference read did not answer within 30 s')); }, 30_000);
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', () => { clearTimeout(timer); reject(new SetupFailure('SETUP_READ', 'the app-path preference read could not start')); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const frame = JSON.parse(output.trim().split('\n').filter(Boolean).at(-1));
        resolve(frame.ok === true ? { refused: false, answered: { auto: frame.result?.auto } }
          : { refused: true, code: frame.error?.code ?? null, message: String(frame.error?.message ?? '').replace(/\/\S*/g, '[path]') });
      } catch { reject(new SetupFailure('SETUP_READ', 'the app-path preference read returned no frame')); }
    });
    child.stdin.end(`${JSON.stringify({ op: 'update-policy' })}\n`);
  });
}

/** The helper processes the app starts, with when each was first seen and when it was last seen. */
function helperRecorder({ run, firstApp }, evidence, write, windowState) {
  let sampling = true;
  evidence.helpers = [];
  const live = new Map();
  const sampler = (async () => {
    while (sampling) {
      const now = Date.now();
      const children = await childrenOf(run, firstApp.pid).catch(() => []);
      const present = new Set(children.map(child => child.pid));
      for (const [pid, entry] of live) if (!present.has(pid)) { entry.endedAt = now; entry.ended = stamp(now); live.delete(pid); write(); }
      for (const { pid, name } of children) if (!live.has(pid) && !evidence.helpers.some(entry => entry.pid === pid)) {
        const entry = { pid, name, seenFrom: now, first: stamp(now), window: windowState() };
        evidence.helpers.push(entry); live.set(pid, entry); write();
      }
      await delay(50);
    }
  })();
  return { stop: async () => { sampling = false; await sampler; } };
}

async function settingsAfterVerdict({ run, app, ax, diagnostic }, note) {
  const text = { note };
  try {
    await run('/usr/bin/open', [app]);
    const deadline = Date.now() + 15_000;
    while (!(await ax('describe')).visible && Date.now() < deadline) await delay(500);
    await ax('settings');
    await delay(1000);
  } catch (error) { text.window = { error: diagnostic(error) }; }
  for (const id of ['settings-update-summary', 'settings-last-check', 'settings-message', 'notice']) {
    try { text[id] = await ax('text', id); } catch (error) { text[id] = { error: diagnostic(error) }; }
  }
  return text;
}

/**
 * What follows a failed read of the automatic update preference, with the window closed. The page reads the
 * preference once after each check. This case makes that read fail after the check that finds the update, by
 * leaving only its own update-settings.json invalid, and proves the failure: the app's own read of the file is
 * refused while it is invalid, and the case fails with its own reason if the app answers a default instead. The
 * original bytes are put back, and asserted equal, only after the helper that follows the manifest request has
 * started and ended, or after 60 s when that helper cannot be told apart. The page's catch does not look at why a
 * read failed, so any failed read leaves the same page state. From then on the file is healthy and the next check
 * is an hour away, so the case waits for the shorter observable: the update file is not requested in the apply gap
 * plus a poll plus slack. It shows what follows a failed preference read. It does not show that busy request slots
 * happen on a person's Mac. After the close nothing here presses, retries or closes again.
 * The proof opens Settings before the close, and the page's other read of the preference, while Settings is open, is in selectView only (desktop/src/main.ts:2245), which runs when a view is selected and not on a timer or a status frame, so a Settings view left selected behind a closed window does not read the preference again.
 */
export async function closedPreferenceCase(ctx) {
  const { requests, record, ax, setMode, installed, target, out, run, call, node, cli, cotalHome } = ctx;
  const evidence = { schema: 1, case: 'closed-window-preference', source: ctx.source, target, timeline: {}, savedState: {}, stateSamples: [], hops: {}, invalidWindow: {}, restore: {}, daemonControl: {},
    scope: 'shows what follows a failed preference read; does not show that busy request slots happen on a person\'s Mac',
    hour: 'the one-hour recheck is read from desktop/src/main.ts (APP_CHECK_INTERVAL and the gate set after a check), not measured' };
  const file = join(cotalHome, 'update-settings.json');
  const write = () => writeFileSync(join(out, 'closed-window-preference.json'), JSON.stringify(evidence, null, 2));
  const mark = (name, at = Date.now()) => { evidence.timeline[name] = stamp(at); write(); };
  const snapshot = name => { evidence.savedState[name] = savedState(); write(); };
  const after = (path, at) => requests.filter(item => item.path === path && item.at >= at && item.mode === 'valid')[0];
  const seconds = since => Math.round((Date.now() - since) / 1000);
  let closedAt, original;
  const { stop } = helperRecorder(ctx, evidence, write, () => closedAt ? 'closed' : 'visible');
  const watch = async (deadline, probe) => {
    let sampled = 0;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() >= deadline) return undefined;
      if (Date.now() - sampled >= 3000) {
        sampled = Date.now();
        const state = savedState();
        if (JSON.stringify(state) !== JSON.stringify(evidence.stateSamples.at(-1)?.state)) { evidence.stateSamples.push({ at: stamp(sampled), state }); write(); }
      }
      await delay(100);
    }
  };
  const daemon = async () => {
    const reply = await call('daemon', 'status');
    return { ok: reply.ok, pid: reply.result?.pid, version: reply.result?.version, state: reply.result?.state };
  };
  const refusedRead = async name => {
    const read = await appPathRead(ctx);
    evidence.invalidWindow[name] = { at: stamp(Date.now()), ...read };
    write();
    if (!read.refused) throw new SetupFailure('SETUP_READ_NOT_REFUSED', `the app's own preference read answered auto=${read.answered?.auto} while update-settings.json was invalid, so no read fails in this case and it proves nothing`);
  };
  const reach = (hop, hit, detail) => {
    evidence.hops[hop] = hit ? { happened: true, at: stamp(hit.at) } : { happened: false };
    write();
    if (!hit) throw new DefectFailure(hop, detail);
    return hit;
  };
  const restore = () => {
    writeFileSync(file, original);
    if (!readFileSync(file).equals(original)) throw new SetupFailure('SETUP_RESTORE', 'the original update-settings.json bytes were not restored; the wait did not start');
  };
  const replaced = () => { try { return installed() === target ? { at: Date.now() } : undefined; } catch { return undefined; } };
  try {
    assert.ok((await run(node, [cli, 'update', '--auto', 'on'])).includes('Automatic updates: on'));
    original = readFileSync(file);
    try { assert.equal(JSON.parse(original.toString('utf8')).auto, true); } catch { throw new SetupFailure('SETUP_PREFERENCE', 'the preference file did not read back as automatic updates on before the case'); }
    evidence.invalidWindow.originalBytes = original.length;
    assert.ok(requests.some(item => item.path === '/latest.json'), 'The launch check must have reached the update server before the case starts');
    mark('baselineStarted');
    mark('closeRequested');
    const closed = await ax('close');
    record('window closed', closed);
    assert.equal(closed.visible, false, 'The window must be closed before the preference file is changed');
    closedAt = Date.now();
    mark('windowClosed', closedAt);
    snapshot('atClose');
    evidence.daemonControl.before = await daemon();
    const invalidFrom = Date.now();
    writeFileSync(file, INVALID);
    mark('preferenceInvalid', invalidFrom);
    await refusedRead('refusalAtStart');
    setMode('valid');
    const since = Date.now();
    mark('published', since);
    const last = requests.filter(item => item.path === '/latest.json' && item.at < since).at(-1);
    mark('lastCheckBeforePublication', last.at);
    const available = reach('check', await watch(Math.max(last.at + CHECK_RETRY_MS, since) + POLL_MS + SLACK_MS, () => {
      const state = savedState();
      return state.present && state.phase === 'available' && Date.parse(state.modifiedAt) >= since ? { at: Date.parse(state.modifiedAt) } : undefined;
    }), `the saved state did not show the update as available in ${seconds(since)} s after it was published while the window was closed; the last check was at ${stamp(last.at)} and the app rechecks ${CHECK_RETRY_MS / 1000} s after a check that found nothing`);
    snapshot('atAvailable');
    const manifest = after('/latest.json', since) ?? available;
    evidence.hops.manifest = { happened: true, at: stamp(manifest.at) };
    // Restore only after the helper that follows the manifest request has started and ended. The page reads the
    // preference after the check has saved its state, so only helpers first seen after that save count: every one
    // of them must have ended, and at least one must have been seen.
    const settled = await watch(available.at + HELPER_WAIT_MS, () => {
      if (after('/update.tar.gz', since)) return { premise: false };
      const mine = evidence.helpers.filter(helper => helper.seenFrom >= available.at);
      return mine.length && mine.every(helper => helper.endedAt) ? { premise: true, helpers: mine } : undefined;
    });
    if (settled?.premise === false || after('/update.tar.gz', since)) throw new SetupFailure('SETUP_PREMISE', `the update file was requested at ${stamp(after('/update.tar.gz', since).at)} while the preference file was invalid, so the failed read this case needs did not happen`);
    evidence.restore = settled
      ? { via: 'helper-ended', helperSeen: true, helpers: settled.helpers.map(helper => ({ pid: helper.pid, first: helper.first, ended: helper.ended })) }
      : { via: `${HELPER_WAIT_MS / 1000}-seconds-after-the-check`, helperSeen: evidence.helpers.some(helper => helper.seenFrom >= available.at),
        reason: 'no helper process that follows the manifest request was seen to start and end; it may be too short-lived for the sampler or may not have started' };
    await refusedRead('refusalBeforeRestore');
    restore();
    const restoredAt = Date.now();
    evidence.invalidWindow = { ...evidence.invalidWindow, from: stamp(invalidFrom), until: stamp(restoredAt), seconds: Math.round((restoredAt - invalidFrom) / 1000), restoredSameBytes: true, availableAt: stamp(available.at) };
    mark('preferenceRestored', restoredAt);
    snapshot('atRestore');
    const started = await watch(restoredAt + DAEMON_CONTROL_MS, () => after('/update.tar.gz', since));
    if (started) evidence.daemonControl.after = 'skipped: the update began before the control read, and it restarts the service';
    else {
      evidence.daemonControl.after = await daemon();
      const { before, after: now } = evidence.daemonControl;
      evidence.daemonControl.unchanged = before.ok && now.ok && before.pid === now.pid && before.version === now.version && before.state === now.state;
      evidence.daemonControl.note = 'The service reads the same file every 30 s, reports a failed read and reads again. For the desktop app its status never shows the file, so this checks only that the service kept running and answering. No log is read.';
      write();
      if (!evidence.daemonControl.unchanged) throw new SetupFailure('CONTROL_DAEMON', 'the background service changed or stopped answering around the invalid preference file');
    }
    const downloaded = reach('download', started ?? await watch(restoredAt + APPLY_GATE_MS + POLL_MS + SLACK_MS, () => after('/update.tar.gz', since)),
      `the update was fetched as available at ${stamp(available.at)} and the preference file was healthy again from ${stamp(restoredAt)}, but the update file was not requested in the ${seconds(restoredAt)} s after`);
    const applied = reach('apply', await watch(downloaded.at + 180_000, replaced),
      `the update file was requested at ${stamp(downloaded.at)} but the installed app is still not ${target} ${seconds(downloaded.at)} s later`);
    mark('replaced', applied.at);
    snapshot('atVerdict');
    await stop();
    write();
    writeFileSync(join(out, 'result.json'), JSON.stringify({ schema: 1, source: ctx.source, passed: true, debug: true, case: 'closed-window-preference', publication: false, hops: evidence.hops,
      premise: evidence.restore.helperSeen ? 'the app read the preference while the file was invalid: confirmed by a refused app-path read and a helper seen to end' : 'not confirmed by a helper: restored after the wait; the refused app-path read still holds' }, null, 2));
  } catch (error) {
    await stop();
    mark('verdict');
    snapshot('atVerdict');
    try { if (original && !readFileSync(file).equals(original)) { writeFileSync(file, original); evidence.invalidWindow.restoredInCleanup = true; } } catch (failure) { evidence.invalidWindow.cleanupError = ctx.diagnostic(failure); }
    const check = evidence.savedState.atAvailable, end = evidence.savedState.atVerdict;
    evidence.stateFileUnchangedSinceCheck = Boolean(check && end && check.modifiedAt === end.modifiedAt && check.phase === end.phase && check.reason === end.reason);
    evidence.appAtVerdict = await ax('describe').catch(failure => ({ error: ctx.diagnostic(failure) }));
    evidence.installedVersion = (() => { try { return installed(); } catch { return null; } })();
    evidence.requests = requests.map(({ at, path, mode }) => ({ at: stamp(at), path, mode }));
    evidence.settingsAfterVerdict = await settingsAfterVerdict(ctx, 'read after reopening the window. Opening Settings reads the automatic update preference again, and the file is healthy by then, so this text may already show the healed state');
    evidence.verdict = error.message;
    write();
    throw error;
  }
}
