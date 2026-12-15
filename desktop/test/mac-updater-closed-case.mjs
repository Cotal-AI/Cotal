import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

// The app's own periods (desktop/src/main.ts: APP_CHECK_RETRY after a check that found no release, and the 60 s
// poll). No product timer is shortened: every deadline below is these periods plus slack.
const CHECK_RETRY_MS = 5 * 60_000;
const POLL_MS = 60_000;
const SLACK_MS = 120_000;
// A check follows its predecessor after five minutes, at the next poll: at most five minutes plus one poll period.
const CHECK_CADENCE_MS = CHECK_RETRY_MS + POLL_MS;
// The window stays closed this long with nothing published, so the app's checks have to cross the point where
// a hidden webview may be throttled or suspended. Two checks must be due inside it.
const HIDDEN_HOLD_MS = 11 * 60_000;
const CHECKS_REQUIRED = 2;
const stateFile = join(homedir(), 'Library/Application Support/ai.cotal.desktop/desktop-update.json');
const stamp = ms => new Date(ms).toISOString();

class HopFailure extends Error {
  constructor(hop, detail) {
    super(`RED closed-window: the "${hop}" hop did not happen: ${detail}`);
    this.code = `NO_${hop.toUpperCase()}`;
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

/** Process names and ids under the app, never their arguments. */
async function childrenOf(run, pid) {
  const rows = await run('/bin/ps', ['-axo', 'pid=,ppid=,comm=']);
  return rows.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return match && Number(match[2]) === pid ? [{ pid: Number(match[1]), name: basename(match[3]) }] : [];
  });
}

/** Shows the window after the verdict and reads where the app displays why an automatic apply waited. */
async function settingsAfterVerdict({ run, app, ax, diagnostic }) {
  const text = { note: 'read after reopening the window, which can itself run a check and replace an unsaved reason' };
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
 * The window is closed and nothing is published for a long hidden span. The app's checks have to keep
 * happening in it: each completed check asks the update server for the manifest and rewrites the saved state
 * file, so both are read from outside the page. Then the update is published and the page has to check,
 * download and apply while still hidden. A failure names the first hop that did not happen. After the close
 * nothing here presses, retries or closes again; the window is shown only after the verdict, to read what it
 * says. This does not cover sleep and wake, and it cannot see an apply attempt, which leaves no trace.
 */
export async function closedWindowCase(ctx) {
  const { requests, record, ax, setMode, installed, target, out, run, firstApp } = ctx;
  const evidence = { schema: 1, case: 'closed-window', source: ctx.source, target, timeline: {}, savedState: {}, stateSamples: [], helperStarts: [], hold: {}, hops: {} };
  const write = () => writeFileSync(join(out, 'closed-window.json'), JSON.stringify(evidence, null, 2));
  const mark = (name, at = Date.now()) => { evidence.timeline[name] = stamp(at); write(); };
  const snapshot = name => { evidence.savedState[name] = savedState(); write(); };
  const after = (path, at) => requests.filter(item => item.path === path && item.at >= at && item.mode === 'valid')[0];
  const seconds = since => Math.round((Date.now() - since) / 1000);
  let closedAt, sampling = true;
  const sampler = (async () => {
    const seen = new Set();
    while (sampling) {
      for (const child of await childrenOf(run, firstApp.pid).catch(() => [])) {
        if (seen.has(child.pid)) continue;
        seen.add(child.pid);
        evidence.helperStarts.push({ ...child, at: stamp(Date.now()), window: closedAt ? 'closed' : 'visible' });
      }
      await delay(200);
    }
  })();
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
      await delay(1000);
    }
  };
  const reach = (hop, hit, detail) => {
    evidence.hops[hop] = hit ? { happened: true, at: stamp(hit.at) } : { happened: false };
    write();
    if (!hit) throw new HopFailure(hop, detail);
    return hit;
  };
  const replaced = () => { try { return installed() === target ? { at: Date.now() } : undefined; } catch { return undefined; } };
  const hiddenChecks = (from, to) => requests.filter(item => item.path === '/latest.json' && item.mode === 'publication' && item.at >= from && item.at < to);
  const counts = () => {
    const visibleSeconds = Math.round(((closedAt ?? Date.now()) - Date.parse(evidence.timeline.baselineStarted)) / 1000);
    const closedSeconds = closedAt ? Math.round((Date.now() - closedAt) / 1000) : 0;
    const helpers = window => evidence.helperStarts.filter(item => item.window === window).length;
    const manifests = items => items.filter(item => item.path === '/latest.json').length;
    return { visible: { seconds: visibleSeconds, helperStarts: helpers('visible'), manifestRequests: manifests(requests.filter(item => item.at < (closedAt ?? Infinity))) },
      closed: { seconds: closedSeconds, helperStarts: helpers('closed'), manifestRequests: manifests(requests.filter(item => closedAt && item.at >= closedAt)) },
      note: 'observed counts only; the page starts a helper only when its status watch is not active' };
  };
  try {
    assert.ok((await run(ctx.node, [ctx.cli, 'update', '--auto', 'on'])).includes('Automatic updates: on'));
    evidence.preference = (await run(ctx.node, [ctx.cli, 'update', '--auto'])).trim();
    assert.ok(requests.some(item => item.path === '/latest.json'), 'The launch check must have reached the update server before the case starts');
    mark('baselineStarted');
    mark('closeRequested');
    const closed = await ax('close');
    record('window closed', closed);
    assert.equal(closed.visible, false, 'The window must be closed before the hold starts');
    closedAt = Date.now();
    mark('windowClosed', closedAt);
    snapshot('atClose');
    const lastBefore = requests.filter(item => item.path === '/latest.json' && item.at < closedAt).at(-1);
    mark('lastCheckBeforeClose', lastBefore.at);
    // Two checks must be due, with slack for the request itself, under the slowest cadence the app's own periods allow.
    const holdEnd = Math.max(closedAt + HIDDEN_HOLD_MS, lastBefore.at + CHECKS_REQUIRED * CHECK_CADENCE_MS + SLACK_MS);
    const holdFrom = Date.now();
    await watch(holdEnd, () => undefined);
    const seen = hiddenChecks(closedAt, holdEnd);
    const writes = new Set(evidence.stateSamples.filter(item => Date.parse(item.at) >= holdFrom).map(item => item.state.modifiedAt).filter(Boolean));
    const due = Math.floor((holdEnd - SLACK_MS - lastBefore.at) / CHECK_CADENCE_MS);
    evidence.hold = { from: stamp(closedAt), until: stamp(holdEnd), seconds: Math.round((holdEnd - closedAt) / 1000), lastCheckBeforeClose: stamp(lastBefore.at),
      checksDue: due, checksSeen: seen.length, checkTimes: seen.map(item => stamp(item.at)), stateFileWrites: writes.size,
      rule: `a check is due ${CHECK_RETRY_MS / 1000} s after the last one, at the next ${POLL_MS / 1000} s poll; due counts the slowest cadence (${CHECK_CADENCE_MS / 1000} s) and leaves ${SLACK_MS / 1000} s of slack at the end; more checks seen than due is not a failure` };
    mark('holdEnded', holdEnd);
    if (seen.length < due) throw new HopFailure('tick_while_hidden', `${due} checks were due while the window was closed (${stamp(closedAt)} to ${stamp(holdEnd)}) and ${seen.length} reached the update server; the last check was at ${stamp(seen.at(-1)?.at ?? lastBefore.at)}`);
    evidence.hops.tick_while_hidden = { happened: true, seen: seen.length, due };
    setMode('valid');
    const since = Date.now();
    mark('published', since);
    const last = requests.filter(item => item.path === '/latest.json' && item.at < since).at(-1);
    mark('lastCheckBeforePublication', last.at);
    const checked = reach('check', await watch(Math.max(last.at + CHECK_RETRY_MS, since) + POLL_MS + SLACK_MS, () => after('/latest.json', since)),
      `no manifest request reached the update server in ${seconds(since)} s after the update was published while the window was closed; the last check was at ${stamp(last.at)} and the app rechecks ${CHECK_RETRY_MS / 1000} s after a check that found nothing`);
    const downloaded = reach('download', await watch(checked.at + SLACK_MS, () => after('/update.tar.gz', since)),
      `the manifest was requested at ${stamp(checked.at)} but the update file was not requested in the ${seconds(checked.at)} s after`);
    const applied = reach('apply', await watch(downloaded.at + 180_000, replaced),
      `the update file was requested at ${stamp(downloaded.at)} but the installed app is still not ${target} ${seconds(downloaded.at)} s later`);
    mark('replaced', applied.at);
    snapshot('atVerdict');
    sampling = false; await sampler;
    evidence.pageActivity = counts();
    write();
    writeFileSync(join(out, 'result.json'), JSON.stringify({ schema: 1, source: ctx.source, passed: true, debug: true, case: 'closed-window', publication: false, hops: evidence.hops, hold: { seconds: evidence.hold.seconds, checksDue: due, checksSeen: seen.length } }, null, 2));
  } catch (error) {
    sampling = false; await sampler;
    mark('verdict');
    snapshot('atVerdict');
    evidence.pageActivity = evidence.timeline.baselineStarted ? counts() : undefined;
    evidence.appAtVerdict = await ax('describe').catch(failure => ({ error: ctx.diagnostic(failure) }));
    evidence.installedVersion = (() => { try { return installed(); } catch { return null; } })();
    evidence.requests = requests.map(({ at, path, mode }) => ({ at: stamp(at), path, mode }));
    evidence.settingsAfterVerdict = await settingsAfterVerdict(ctx);
    evidence.verdict = error.message;
    write();
    throw error;
  }
}
