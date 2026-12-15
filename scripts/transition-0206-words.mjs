/** Closed words for what main does to a 0.206.0 hosted Manager across an update. */

// The background service's own lines, from bin/daemon/manager-move-custodied.ts. Each is matched whole.
const exactLines = space => new Map([
  [`machine daemon: hosted Manager for ${space} runs 0.206.0 with an active workflow; no move was started`, 'no-move-started'],
  [`machine daemon: hosted Manager for ${space} holds seats outside custody; leaving it running`, 'outside-custody'],
  [`machine daemon: a workflow step on the hosted Manager for ${space} has not returned in 10 minutes`, 'workflow-step-stuck'],
  [`machine daemon: replacement Manager for ${space} did not start; starting the previous retained Manager runtime to recover its released seats`, 'retained-old-relaunched'],
]);
// The closed op and reason sets of bin/daemon/manager-children.ts.
const refusalOps = new Set(['arm-workflow-gate', 'hold-service', 'release-custody']);
const refusalReasons = new Set(['effect-in-flight', 'not-active', 'another-attempt', 'no-hold', 'seat-release-unconfirmed', 'handover-unsupported',
  'not-armed', 'unstated', 'timed-out', 'channel-unavailable']);
const workflowWaitPrefix = 'The new Cotal version is waiting for ';
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function journalWords(lines, space) {
  const exact = exactLines(space);
  const refused = new RegExp(`^machine daemon: hosted Manager for ${escape(space)} refused ([a-z-]+) \\(([a-z-]+)\\)$`);
  const notAdopted = new RegExp(`^machine daemon: hosted Manager for ${escape(space)} has not adopted (\\d+) released seat\\(s\\) yet; it keeps retrying adoption in the background$`);
  const names = new RegExp(`for ${escape(space)}[ ;]`);
  const result = { words: [], refused: [], notAdopted: 0, moveLines: 0, unmatchedLines: 0 };
  for (const line of lines) {
    const word = exact.get(line);
    if (word) {
      result.words.push(word);
      if (word === 'no-move-started') result.moveLines++;
      continue;
    }
    const refusal = refused.exec(line);
    if (refusal && refusalOps.has(refusal[1]) && refusalReasons.has(refusal[2])) {
      result.words.push('refused');
      result.refused.push({ op: refusal[1], reason: refusal[2] });
      continue;
    }
    const adoption = notAdopted.exec(line);
    if (adoption) {
      result.words.push('seats-not-adopted');
      result.notAdopted += Number(adoption[1]);
      continue;
    }
    if (line.includes('machine daemon: ') && names.test(line)) result.unmatchedLines++;
  }
  return result;
}

export function admissionWord(record) {
  const disposition = record?.disposition;
  if (['retain-hosted', 'consent-stop', 'restart-empty'].includes(disposition)) return disposition;
  if (disposition !== 'deferred' || typeof record.reason !== 'string' || record.reason === '') return 'unread';
  return record.reason.startsWith(workflowWaitPrefix) ? 'deferred-workflow' : 'deferred-other';
}

/** Case W is a measurement of main and is never an update pass; the control passes or fails. */
export function gradeTransition(t) {
  if (t.case === 'control') {
    return ['retain-hosted', 'consent-stop'].includes(t.admission) && t.outcome === 'moved' && t.managerVersion?.after === 'target'
      && t.turnAfter === 'answered-once' && t.unmatchedLines === 0 ? 'pass' : 'fail';
  }
  if (t.workflowStart !== 'started' || [t.admission, t.managerVersion?.after, t.workflowState?.after].includes('unread')) return 'not-reached';
  const held = t.unmatchedLines === 0 && t.managerVersion?.after === 'source' && t.workflowState?.after === 'running';
  if (held && t.admission === 'retain-hosted' && t.outcome === 'no-move-started' && t.moveLines === 1) return 'measurement-wa';
  if (held && t.admission === 'deferred-workflow' && t.outcome === 'none-observed' && t.moveLines === 0) return 'measured-defect-wb';
  return 'unexpected';
}

/** What a cell writes. Case W's measurement is written as read. The control keeps its pass only when the
 *  whole cell passed, its seat and turn checks and its cleanup included. */
export function transitionReading(report, kase) {
  const reading = report.transition ?? { case: kase, grade: 'not-reached' };
  if (kase !== 'control' || reading.grade !== 'pass') return reading;
  return report.result === 'passed' && report.cleanupSafety?.passed === true ? reading : { ...reading, grade: 'fail', cell: 'failed' };
}
