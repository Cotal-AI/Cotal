/**
 * The cotal-lang {@link RunHost}: the runtime's answer to the core `run-host` contract, which a
 * hosting daemon resolves from the registry and drives runs through (SPEC 14.3).
 *
 * The composition is `cotal run --local`'s, over planes the host opened: the mesh handler bound to
 * the host's own holder, the driver's start or takeover, the resolver for answers, and the two
 * reads (`ps`, `journal`) rendered as rows rather than printed. Nothing here opens a connection or
 * chooses a credential; the host that does knows whose rows it minted.
 */
import {
  readRunRecord,
  readRunAdmission,
  listCheckpointAmendments,
  readCheckpointAnswer,
  readCheckpointStatus,
  readRunRevocation,
  readRunProgram,
  parseRunProgram,
  replayRunJournal,
  runDriverCaller,
  walkKvEntries,
  lastKvEntries,
  recordsBucket,
  endpointToken,
  decodeEntry,
  assertIdToken,
  endpointNameOf,
  admissionBucket,
  revocationSnapshot,
  RUN_HOST_KIND,
  COTAL_LANG_RUN_HOST,
  type RunHost,
  type RunHostDrive,
  type RunHostDriveRequest,
  type RunHostPlanes,
  type RunHostAnswerRequest,
  type RunHostLocateRequest,
  type RunHostOpenPause,
  type RunHostAcceptedAnswer,
  type RunHostAmendRequest,
  type RunJournalPageContext,
  type RunJournalRow,
  type RunListRow,
  type RunSpecValue,
  type RunStatusValue,
  type RunStatusView,
  type RunValidation,
  EpEnvelopeError,
} from "@cotal-ai/core";
import { CATALOG, codeFrame, primitiveDoc, validate, LangErrors, MANAGED_PARTICIPATION_VERSION, RootCancellation, journalEntryKeyString, outline, programHashOf, stepPauseToken, type JournalEntry } from "@cotal-ai/lang";
import { outlastOutages } from "@cotal-ai/core";
import { startRun, driveRun, PauseToken, type DriveOutcome, type DriveRequest } from "./run-driver.js";
import { createRunEffectHost } from "./run-effect-host.js";
import { createRunScopeAuthority } from "./run-scope-authority.js";
import { createRunRecordHost, runRecordView } from "./run-record-host.js";
import { locateOpenCheckpoint, answerOpenCheckpoint, locateAcceptedAnswer, amendAcceptedAnswer } from "./resolve-checkpoint.js";
import type { KV, KvEntry } from "@nats-io/kv";
import { Kvm } from "@nats-io/kv";
import { listRunPage } from "./run-list-page.js";
import { PermissionViolationError } from "@nats-io/transport-node";
import { logLineText } from "./log-line.js";

function outcomeOf(out: DriveOutcome): Awaited<RunHostDrive["done"]> {
  if (out.status === "completed")
    return { status: "completed", steps: out.result.steps, ...(out.result.value !== undefined ? { value: out.result.value } : {}) };
  return { status: "released", reason: { name: out.reason.name, message: out.reason.message },
    ...(out.brokerInterrupted ? { brokerInterrupted: true } : {}) };
}

function failureOf(e: unknown): Awaited<RunHostDrive["done"]> {
  const err = e as { name?: unknown; message?: unknown; code?: unknown };
  return {
    status: "failed",
    error: {
      name: typeof err?.name === "string" ? err.name : "Error",
      message: typeof err?.message === "string" ? err.message : String(e),
      ...(typeof err?.code === "string" ? { code: err.code } : {}),
    },
  };
}

/** The disposition a journal row prints for one step: `pending` while the step is open, then the
 *  checkpoint outcome the settle named (`resolved` / `expired`) when the settled result is a
 *  checkpoint disposition, and otherwise the settled status with its error code when there is one.
 *  A settled checkpoint whose result a handler does not name reads exactly as it did before the
 *  distinction existed (#1439). Only a checkpoint settles with a disposition: any other step's
 *  result is its value, so an `ask` answered with a record that has an `outcome` field still prints
 *  its status. */
export function journalOutcomeOf(e: JournalEntry): string {
  if (e.state === "pending") return "pending";
  if (e.kind === "checkpoint" && e.result !== null && typeof e.result === "object") {
    const outcome = (e.result as { readonly outcome?: unknown }).outcome;
    if (outcome === "resolved" || outcome === "expired") return outcome;
  }
  return `${e.status}${e.error?.code ? ` (${e.error.code})` : ""}`;
}

type StepJournalRow = Extract<RunJournalRow, { readonly kind: "step" }>;

/** The agents a step produced or addressed, as `name#lifecycleUid`, from what the entry already
 *  records: a settled `spawn` or `participant` result's handle, the seat a `turn` was accepted for,
 *  the agent an `ask` or `monitor` bound, and the agents a `notify` bound. Empty for every other
 *  step, and for one that has not bound its agent yet or was recorded before it bound one. */
function stepAgents(e: JournalEntry): string[] {
  const external = e.external as { agent?: unknown; agents?: unknown; name?: unknown; uid?: unknown } | undefined;
  switch (e.kind) {
    case "spawn":
    case "participant": {
      const settled = e.state === "settled" && e.result !== null && typeof e.result === "object" ? (e.result as { agent?: unknown }).agent : undefined;
      if (typeof settled === "string") return [settled];
      return e.kind === "participant" && typeof external?.name === "string" && typeof external.uid === "string" ? [`${external.name}#${external.uid}`] : [];
    }
    case "turn":
      return typeof external?.name === "string" && typeof external.uid === "string" ? [`${external.name}#${external.uid}`] : [];
    case "ask":
    case "monitor":
      return typeof external?.agent === "string" ? [external.agent] : [];
    case "notify":
      return Array.isArray(external?.agents) ? external.agents.filter((a): a is string => typeof a === "string") : [];
    default:
      return [];
  }
}

/** Build the one step-row view used by both hosted status reads and the local journal command. */
export function journalStepRow(n: number, e: JournalEntry): StepJournalRow {
  const outcome = journalOutcomeOf(e);
  // A held step's question is its hold's, which is what the hold's checkpoint bound.
  const external = e.state === "pending"
    ? ((e.hold ?? e.external) as { asks?: unknown; schema?: unknown; addressee?: unknown; deadlineAt?: unknown; onExpiry?: unknown } | undefined)
    : undefined;
  const result = e.state === "settled" && e.result !== null && typeof e.result === "object"
    ? e.result as { outcome?: unknown; value?: unknown; by?: unknown; artifact?: unknown; at?: unknown; answerId?: unknown }
    : undefined;
  // A checkpoint's settled result names its accepted answer. An `ask`'s is the answer's value, read
  // as data whatever fields it holds; `journalRows` reads its answer off the pause instead.
  const answeredPause = e.kind === "checkpoint"
    && result?.outcome === "resolved"
    && typeof result.answerId === "string"
    ? {
        answerId: result.answerId,
        ...(result.value !== undefined ? { value: result.value } : {}),
        ...(typeof result.by === "string" ? { by: result.by } : {}),
        ...(typeof result.artifact === "string" ? { artifact: result.artifact } : {}),
        ...(typeof result.at === "number" ? { at: result.at } : {}),
      }
    : undefined;
  const agents = stepAgents(e);
  // A race that took a branch's value settles `{ branches, value: { index, value } }`, where
  // `index` names that branch.
  const winner = e.kind === "race" && e.status === "ok" && result?.value !== null && typeof result?.value === "object"
    ? (result.value as { index?: unknown }).index
    : undefined;
  return {
    n,
    kind: "step",
    step: journalEntryKeyString(e),
    effect: e.kind,
    name: e.name,
    state: e.state,
    outcome,
    ...(e.status !== undefined ? { status: e.status } : {}),
    ...(e.error?.code ? { errorCode: e.error.code } : {}),
    ...(e.error?.message ? { errorMessage: e.error.message } : {}),
    startedAt: e.startedAt,
    ...(e.endedAt !== undefined ? { endedAt: e.endedAt } : {}),
    ...(typeof winner === "string" ? { winner } : {}),
    ...(agents.length > 0 ? { agents } : {}),
    ...(typeof external?.asks === "string" ? { asks: external.asks } : {}),
    ...(external?.schema !== undefined ? { schema: external.schema } : {}),
    ...(typeof external?.addressee === "string" ? { addressee: external.addressee } : {}),
    ...(typeof external?.deadlineAt === "number" ? { deadlineAt: external.deadlineAt } : {}),
    ...(typeof external?.onExpiry === "string" ? { onExpiry: external.onExpiry } : {}),
    ...(answeredPause !== undefined ? { answer: answeredPause } : {}),
  };
}

/** The answer a settled pause accepted, read off its pause's status and answer record. An ask's
 *  frozen result is the answer's value alone, and a pause cancelled after it accepted an answer has
 *  no result, so unlike a resolved checkpoint's neither names an answer to print. */
async function acceptedPauseAnswer(kv: KV, endpoint: string, token: string): Promise<StepJournalRow["answer"]> {
  const status = await readCheckpointStatus(kv, { endpoint, token });
  const answerId = status?.value.state === "resumed" ? status.value.settledAnswerId : undefined;
  if (answerId === undefined) return undefined;
  const a = await readCheckpointAnswer(kv, endpoint, token, answerId);
  if (a === undefined)
    throw new Error(`checkpoint "${token}" settled naming the answer ${answerId}, which is not on record; reconcile the store`);
  return {
    answerId,
    ...(a.value !== undefined ? { value: a.value } : {}),
    by: a.by,
    ...(a.artifact !== undefined ? { artifact: a.artifact } : {}),
    at: a.at,
  };
}

/** The complete reply a journal page may take; the serving connection's payload limit bounds it too. */
const JOURNAL_PAGE_BYTES = 1_048_576;

/** The rows of `view` from `offset` that fit in one reply, found by halving the row count, with the
 *  journal's row count. A record that does not fit with no rows, or one row that does not fit,
 *  refuses `resource-exhausted`. */
function journalPage(view: RunStatusView, offset: number, context: RunJournalPageContext | undefined): RunStatusView {
  if (context === undefined) throw new EpEnvelopeError("failed-precondition", "a paged journal read needs the serving connection's reply measure");
  const rows = view.journal.slice(offset);
  const page = (count: number): RunStatusView => ({ ...view, journal: rows.slice(0, count), journalTotal: view.journal.length });
  if (!context.replyFits(page(0), JOURNAL_PAGE_BYTES)) throw new EpEnvelopeError("resource-exhausted", `the record of run ${view.runId} does not fit in one reply even without its journal`);
  let fits = 0, over = rows.length + 1;
  while (over - fits > 1) {
    const count = Math.floor((fits + over) / 2);
    if (context.replyFits(page(count), JOURNAL_PAGE_BYTES)) fits = count; else over = count;
  }
  if (fits === 0 && rows.length > 0) throw new EpEnvelopeError("resource-exhausted", `journal row ${offset} of run ${view.runId} does not fit in one reply`);
  return page(fits);
}

/** The journal view `cotal run journal` prints, as rows. The step key is rendered by the export
 *  the journal itself keys with, so it is the key `answer` takes back. A settled checkpoint or
 *  `ask` also lists the amendments filed under the token it settled under (an ask's last attempt
 *  token rides its pending entries), read from the answer records on `kv`, and a settled ask or a
 *  cancelled pause the answer its last attempt accepted. Each step in a branch that lost a settled
 *  `race` names that race. A pause takes its answer before the run's driver records the step, so the
 *  last row of a step that still reads pending lists the answer its pause accepted. */
export async function journalRows(
  kv: KV,
  endpoint: string,
  records: Awaited<ReturnType<typeof replayRunJournal>>["records"],
): Promise<RunJournalRow[]> {
  const rows: RunJournalRow[] = [];
  const steps = new Map<string, JournalEntry[]>();
  const losers = new Map<string, readonly string[]>();
  for (const { record } of records) {
    if (record.kind === "activation") {
      rows.push({ n: record.n, kind: "activation", holder: record.holder, epoch: record.epoch, replayedTo: record.replayedTo });
      continue;
    }
    const e = record.entry as JournalEntry;
    const row = journalStepRow(record.n, e);
    const step = steps.get(row.step) ?? [];
    step.push(e);
    steps.set(row.step, step);
    const token = e.state !== "settled" || (e.kind !== "checkpoint" && e.kind !== "ask") ? undefined : stepPauseToken(step);
    const amendments = token === undefined ? [] : await listCheckpointAmendments(kv, endpoint, token);
    const answer = token !== undefined && (e.kind === "ask" || e.status === "cancelled") ? await acceptedPauseAnswer(kv, endpoint, token) : row.answer;
    if (e.kind === "race" && e.state === "settled" && e.cancel !== undefined) losers.set(row.step, e.cancel.losers);
    rows.push({
      ...row,
      ...(answer !== undefined ? { answer } : {}),
      ...(amendments.length === 0 ? {} : { amendments: amendments.map((a) => ({
        answerId: a.answerId,
        supersedes: a.supersedes as string,
        ...(a.value !== undefined ? { value: a.value } : {}),
        by: a.by,
        ...(a.artifact !== undefined ? { artifact: a.artifact } : {}),
        at: a.at,
      })) }),
    });
  }
  const last = new Map(rows.flatMap((row, i) => row.kind === "step" ? [[row.step, i] as const] : []));
  for (const [step, i] of last) {
    const row = rows[i] as StepJournalRow;
    const token = row.state === "pending" && row.asks !== undefined ? stepPauseToken(steps.get(step)!) : undefined;
    const answer = token === undefined ? undefined : await acceptedPauseAnswer(kv, endpoint, token);
    if (answer !== undefined) rows[i] = { ...row, answer };
  }
  // The step key grammar reserves `/`, `#` and `:`, so a race's branch holds exactly the steps under
  // `<race>/b:<branch>/`.
  const lost = [...losers].flatMap(([race, branches]) => branches.map((branch) => ({ race, prefix: `${race}/b:${branch}/` })));
  return rows.map((row) => {
    const race = row.kind === "step" ? lost.find((l) => row.step.startsWith(l.prefix))?.race : undefined;
    return race === undefined ? row : { ...row, lostRace: race };
  });
}

/** Scan the validated syntax, including callbacks and helpers that may run later. */
function mayUseParticipant(source: string, file?: string): boolean {
  const { ast } = validate(source, file);
  const pending: unknown[] = [ast];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
      continue;
    }
    const fields = node as Record<string, unknown>;
    if (fields.type === "CallExpression") {
      const callee = fields.callee as Record<string, unknown> | undefined;
      if (callee?.type === "Identifier" && callee.name === "participant") return true;
      if (callee === undefined || typeof callee.type !== "string") return true;
    }
    // A reference used as a value is not a direct primitive call. Keep the fence for such
    // ambiguous use rather than relying on how today's engine evaluates the reference.
    if (fields.type === "Identifier" && fields.name === "participant") return true;
    if (fields.type === "MemberExpression" && fields.computed !== true) {
      pending.push(fields.object);
      continue;
    }
    if (fields.type === "Property" && fields.computed !== true) {
      pending.push(fields.value);
      continue;
    }
    for (const child of Object.values(fields)) pending.push(child);
  }
  return false;
}

export const cotalLangRunHost: RunHost = {
  kind: RUN_HOST_KIND,
  name: COTAL_LANG_RUN_HOST,

  validate(source: string, file?: string): RunValidation {
    try {
      const { ast } = validate(source, file);
      const placements = new Map<string, { endpoint: string; instanceId: string }>();
      const problems: Record<string, unknown>[] = [];
      const problem = (node: Record<string, unknown>, cause: string): void => {
        const loc = node.loc as { start?: { line?: unknown; column?: unknown } } | undefined;
        const line = typeof loc?.start?.line === "number" ? loc.start.line : 1;
        const column = typeof loc?.start?.column === "number" ? loc.start.column + 1 : 1;
        problems.push({
          code: "L3048",
          title: CATALOG.L3048,
          where: { file: file ?? "program.cotal.js", line, column, frame: codeFrame(source, { file: file ?? "program.cotal.js", line, column }) },
          cause,
          fix: "write placement as { endpoint: \"manager\", instanceId: \"<literal instance id>\" }; a hosted run must know the exact target before it mints its credential",
          callee: primitiveDoc("spawn"),
        });
      };
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const child of value) visit(child);
          return;
        }
        if (value === null || typeof value !== "object") return;
        const node = value as Record<string, unknown>;
        if (node.type === "CallExpression") {
          const callee = node.callee as Record<string, unknown> | undefined;
          const args = node.arguments as unknown[] | undefined;
          if (callee?.type === "Identifier" && callee.name === "spawn" && Array.isArray(args)) {
            const options = args[1] as Record<string, unknown> | undefined;
            const properties = options?.type === "ObjectExpression" ? options.properties as unknown[] | undefined : undefined;
            const named = (list: unknown[] | undefined, name: string): Record<string, unknown> | undefined =>
              list?.find((item) => {
                const property = item as Record<string, unknown>;
                const key = property.key as Record<string, unknown> | undefined;
                return property.type === "Property"
                  && ((key?.type === "Identifier" && key.name === name) || (key?.type === "Literal" && key.value === name));
              }) as Record<string, unknown> | undefined;
            const placement = named(properties, "placement");
            const placementValue = placement?.value as Record<string, unknown> | undefined;
            const fields = placementValue?.type === "ObjectExpression" ? placementValue.properties as unknown[] | undefined : undefined;
            const literal = (name: string): string | undefined => {
              const valueNode = named(fields, name)?.value as Record<string, unknown> | undefined;
              return valueNode?.type === "Literal" && typeof valueNode.value === "string" ? valueNode.value : undefined;
            };
            const endpoint = literal("endpoint");
            const instanceId = literal("instanceId");
            const optionsSpread = properties?.find((item) => (item as Record<string, unknown>).type === "SpreadElement") as Record<string, unknown> | undefined;
            const placementSpread = fields?.find((item) => (item as Record<string, unknown>).type === "SpreadElement") as Record<string, unknown> | undefined;
            // A present option argument must be an object literal. The host cannot evaluate a
            // conditional, identifier, or call before minting the placement credential.
            if (options !== undefined && options.type !== "ObjectExpression")
              problem(options, "this hosted spawn computes its option bag, so placement authority may be hidden in a value the manager cannot inspect before credential minting");
            // Reject every option-bag spread instead of simulating property order. The spread's
            // value is not statically visible, so it can hide or replace the placement authority.
            else if (optionsSpread !== undefined)
              problem(optionsSpread, "this hosted spawn spreads its option bag, so placement authority may be hidden in a value the manager cannot inspect before credential minting");
            else if (placement !== undefined && (placementValue?.type !== "ObjectExpression" || endpoint === undefined || instanceId === undefined || endpoint.length === 0 || instanceId.length === 0 || placementSpread !== undefined))
              problem(placement, "this hosted spawn computes or spreads its placement target, but the manager must mint the exact instance rail before the program starts");
            else if (endpoint !== undefined && instanceId !== undefined)
              placements.set(`${endpoint}\u0000${instanceId}`, { endpoint, instanceId });
          }
        }
        for (const child of Object.values(node)) visit(child);
      };
      visit(ast);
      if (problems.length > 0) return { ok: false, errors: problems };
      return { ok: true, ...(placements.size > 0 ? { placements: [...placements.values()] } : {}) };
    } catch (e) {
      if (e instanceof LangErrors) return { ok: false, errors: e.toJSON() as unknown as Record<string, unknown>[] };
      throw e;
    }
  },

  drive(planes: RunHostPlanes, req: RunHostDriveRequest, mediator: RunHostPlanes): RunHostDrive {
    const pause = new PauseToken();
    const cancellation = new RootCancellation();
    const cancellationObserved = () => req.cancellationObserved?.() ?? cancellation.reason;
    if (mediator === undefined || mediator.nc === planes.nc || mediator.space !== planes.space)
      throw new Error("a hosted run requires a separate trusted mediator connection in the same space");
    outlastOutages(mediator.nc, undefined, () => console.error(`run ${req.runId}: the broker is out of reach; the run waits for it and then goes on`));
    const authority = createRunScopeAuthority(mediator, req.runId, req.lease, req.restorationCloseSignal);
    // The admission the HOST loaded is pinned to this drive's coordinates; every channel effect
    // then re-reads it leader-served over the mediator (SPEC 14.8), so a revocation marker lands
    // within one effect and a store that cannot be read refuses rather than proceeding.
    const admitted = req.admission.admission;
    if (admitted.space !== planes.space || admitted.endpoint !== req.endpoint || admitted.runId !== req.runId)
      throw new Error(`run ${req.runId}: the admission handed to the drive names ${admitted.space}/${admitted.endpoint}/${admitted.runId}; refused (SPEC 14.8)`);
    const admission = () => readRunAdmission(mediator.jsm, planes.space, req.endpoint, req.runId);
    const managedParticipant = admitted.provenance.kind === "issued" && admitted.instanceId === req.instanceId
      ? req.managedParticipant : undefined;
    const freshLanguageVersion = req.mode === "new" && managedParticipant?.admitted && mayUseParticipant(req.source, req.file)
      ? MANAGED_PARTICIPATION_VERSION : undefined;
    let version: string | undefined;
    const handler = createRunEffectHost(mediator, {
      space: planes.space, endpoint: req.endpoint, runId: req.runId,
      caller: runDriverCaller(req.runId, admitted.caller.owner), instanceId: req.instanceId, epoch: req.epoch,
      holder: req.holder, defaultCheckpointTimeout: req.defaultCheckpointTimeout,
    }, authority, admission, cancellationObserved, pause, req.mode === "existing",
    () => version === MANAGED_PARTICIPATION_VERSION ? managedParticipant : undefined);
    const records = createRunRecordHost(mediator, req.endpoint, req.runId);
    const driveReq: DriveRequest = {
      space: planes.space,
      endpoint: req.endpoint,
      runId: req.runId,
      source: req.source,
      kv: runRecordView(planes.kv, records, planes.space),
      statusConnection: planes.nc,
      lease: req.lease,
      handler,
      ...(freshLanguageVersion !== undefined ? { freshLanguageVersion } : {}),
      onLanguageVersion: (selected: string) => { version = selected; },
      pause,
      cancellation,
      cancellationObserved,
      ...(req.onJournalActivated !== undefined ? { onJournalActivated: req.onJournalActivated } : {}),
      ...(req.restorationCloseSignal !== undefined ? { diagnosticCloseSignal: req.restorationCloseSignal } : {}),
      ...(req.file !== undefined ? { file: req.file } : {}),
      ...(req.resultBytes !== undefined ? { resultBytes: req.resultBytes } : {}),
      ...(req.onLog !== undefined ? { onLog: (line: { readonly scope: string; readonly values: readonly unknown[] }) => req.onLog!(logLineText(line)) } : {}),
    };
    // A program that FAILS is rethrown by the driver after its `failed` note; the host reads it as
    // an outcome, never as its own crash.
    const done = (req.mode === "new" ? startRun(planes.js, planes.jsm, driveReq) : driveRun(planes.js, planes.jsm, driveReq))
      .then(outcomeOf, failureOf);
    return {
      done,
      release: (reason: string) => {
        pause.pause(reason);
        handler.gateEffects(false);
      },
      releaseForHandover: (reason: string, attemptId: string) => {
        if (!handler.releaseForHandover(reason, attemptId)) return false;
        pause.handOver(reason);
        return true;
      },
      handoverArmedAttempt: () => handler.handoverArmedAttempt(),
      cancel: (reason: string) => {
        cancellation.cancel(reason);
        handler.gateEffects(false);
      },
      effectInFlight: () => handler.effectInFlight(),
      gateEffects: (gated: boolean, attemptId?: string) => handler.gateEffects(gated, attemptId),
      onEffectsIdle: (fn: () => void) => handler.onEffectsIdle(fn),
    };
  },

  async locate(planes: RunHostPlanes, req: RunHostLocateRequest): Promise<RunHostOpenPause> {
    return await locateOpenCheckpoint(
      { kv: planes.kv, js: planes.js, jsm: planes.jsm, space: planes.space, endpoint: req.endpoint },
      { runId: req.runId, stepKey: req.stepKey, takeoverId: req.takeoverId },
    );
  },

  async answer(planes: RunHostPlanes, req: RunHostAnswerRequest): Promise<unknown> {
    return await answerOpenCheckpoint(
      { kv: planes.kv, js: planes.js, jsm: planes.jsm, space: planes.space, endpoint: req.endpoint },
      {
        open: req.open,
        by: req.by,
        ...(req.value !== undefined ? { value: req.value } : {}),
        ...(req.artifact !== undefined ? { artifact: req.artifact } : {}),
        now: req.now,
      },
    );
  },

  async locateAccepted(planes: RunHostPlanes, req: RunHostLocateRequest): Promise<RunHostAcceptedAnswer> {
    return await locateAcceptedAnswer(
      { kv: planes.kv, js: planes.js, jsm: planes.jsm, space: planes.space, endpoint: req.endpoint },
      { runId: req.runId, stepKey: req.stepKey, takeoverId: req.takeoverId },
    );
  },

  async amend(planes: RunHostPlanes, req: RunHostAmendRequest): Promise<unknown> {
    return await amendAcceptedAnswer(
      { kv: planes.kv, js: planes.js, jsm: planes.jsm, space: planes.space, endpoint: req.endpoint },
      {
        accepted: req.accepted,
        by: req.by,
        ...(req.value !== undefined ? { value: req.value } : {}),
        ...(req.artifact !== undefined ? { artifact: req.artifact } : {}),
        now: req.now,
      },
    );
  },

  async status(planes: RunHostPlanes, req: { endpoint: string; runId: string; takeoverId: string; journal?: { offset: number }; outline?: boolean }, context?: RunJournalPageContext): Promise<RunStatusView | undefined> {
    const record = await readRunRecord(planes.kv, req.endpoint, req.runId);
    if (record === undefined) return undefined;
    // The replay durable is named by the caller's takeover id (its credential's row); the read
    // half of that row is what a status view rides.
    const replay = await replayRunJournal(planes.js, planes.jsm, planes.space, req.runId, req.takeoverId);
    let revocation: Pick<RunStatusView, "revoked" | "revocationUnreadable"> = {};
    try {
      const marker = await readRunRevocation(planes.jsm, planes.space, req.endpoint, req.runId);
      if (marker) revocation = { revoked: { by: marker.by, reason: marker.reason } };
    } catch (error) {
      revocation = { revocationUnreadable: (error as Error).message };
    }
    // The run's program identity, as its run-list row carries it, from this run's record alone. A
    // record that cannot be read or parsed is reported as such, never as a hash or as no program.
    let program: Pick<RunStatusView, "programHash" | "programUnreadable" | "outline" | "outlineUnreadable"> = {};
    try {
      const recorded = await readRunProgram(planes.kv, req.endpoint, req.runId);
      if (recorded !== undefined) program = { programHash: programHashOf(recorded.source) };
      // The outline is asked for, never sent unasked: it is as large as the program, and a reader
      // paging the journal needs it once. A recorded program this host's validator refuses has an
      // identity and no outline, and the view says so.
      if (recorded !== undefined && req.outline === true) {
        try {
          program = { ...program, outline: outline(recorded.source) };
        } catch (error) {
          program = { ...program, outlineUnreadable: (error as Error).message.split("\n")[0]! };
        }
      }
    } catch (error) {
      program = { programUnreadable: (error as Error).message };
    }
    const view: RunStatusView = {
      runId: req.runId,
      endpoint: req.endpoint,
      ...revocation,
      ...program,
      spec: record.spec.value,
      ...(record.status !== undefined ? { status: record.status.value } : {}),
      journal: await journalRows(planes.kv, req.endpoint, replay.records),
    };
    return req.journal === undefined ? view : journalPage(view, req.journal.offset, context);
  },

  listPage: listRunPage,

  async list(planes: RunHostPlanes, req: { endpoint?: string }): Promise<RunListRow[]> {
    // A name that is not DNS-shaped matches no recorded endpoint. The open-mesh list answers with no
    // rows, the same answer a name that is DNS-shaped and unrecorded gets, rather than an internal error.
    let endpoint: string;
    try {
      endpoint = req.endpoint === undefined ? "*" : endpointToken(req.endpoint);
    } catch {
      return [];
    }
    // The list form holds a batched Direct Get of the records stream. One filter names
    // one record family, and the batch API takes one filter, so the three families a row is made of
    // are three reads. A space's other records are not read. A page is 1024 messages, so a
    // few hundred runs are one round trip per family and more are one per page.
    let records: KvEntry[];
    try {
      const [specs, statuses, programs] = await Promise.all([
        lastKvEntries(planes.kv, `run.${endpoint}.*.spec`),
        lastKvEntries(planes.kv, `run.${endpoint}.*.status`),
        lastKvEntries(planes.kv, `program.${endpoint}.*`),
      ]);
      records = [...specs, ...statuses, ...programs];
    } catch (error) {
      const subject = `$JS.API.DIRECT.GET.KV_${recordsBucket(planes.space)}`;
      if (error instanceof PermissionViolationError && error.operation === "publish" && error.subject === subject)
        throw new EpEnvelopeError("failed-precondition",
          `Batched run listing in space ${planes.space} requires the ${subject} grant, introduced in 0.149.0. ` +
          "Ask the space operator to upgrade the auth service to 0.149.0 or later and retry. " +
          "Upgrading only the manager does not update grants issued by the auth service.");
      throw error;
    }
    const specs = runEntries(records, "spec");
    const statuses = runEntries(records, "status");
    const programs = runEntries(records, "program");
    // Revocation lives in the admission bucket, which the records walk does not see. One walk of
    // its markers, beside the records. A marker that cannot be read is that run's
    // revocationUnreadable, never a missing marker and never a failure of the whole list.
    const markers = new Map<string, Pick<RunListRow, "revoked" | "revocationUnreadable">>();
    let revocationUnreadable: string | undefined;
    try {
      const admissions = await new Kvm(planes.nc).open(admissionBucket(planes.space));
      for (const entry of await walkKvEntries(admissions, "revoked.>")) {
        const marker = revocationOf(entry.key, entry);
        if (marker === undefined) continue;
        if (req.endpoint !== undefined && marker.endpoint !== req.endpoint) continue;
        markers.set(`${marker.endpoint}/${marker.runId}`, marker.row);
      }
    } catch (error) {
      revocationUnreadable = (error as Error).message;
    }
    const rows: RunListRow[] = [];
    for (const [id, run] of specs) {
      let spec = decodeEntry<RunSpecValue>(run.entry, run.entry.key);
      const statusEntry = statuses.get(id)?.entry;
      let st = statusEntry === undefined ? undefined : decodeEntry<RunStatusValue>(statusEntry, statusEntry.key);
      if (st !== undefined && (!Number.isSafeInteger(st.observedSpecRevision) || st.observedSpecRevision < 0 || st.observedSpecRevision > run.entry.revision)) {
        // Keep the canonical validation and bounded freshness repair for a mismatched pair.
        // Ordinary rows need no point read; a concurrent spec update can still need one.
        const record = await readRunRecord(planes.kv, run.endpoint, run.runId);
        if (record === undefined) continue;
        spec = record.spec.value;
        st = record.status?.value;
      }
      const programEntry = programs.get(id)?.entry;
      const program = programEntry === undefined ? undefined : parseRunProgram(decodeEntry(programEntry, programEntry.key), programEntry.key);
      const lineage = spec.forkedFrom;
      rows.push({
        runId: run.runId,
        endpoint: run.endpoint,
        ...(st !== undefined ? { state: st.state, holder: st.holder, epoch: st.epoch, journalHigh: st.journalHigh, ...(st.failure !== undefined ? { failure: st.failure } : {}) } : {}),
        ...(lineage !== undefined ? { forkedFrom: lineage } : {}),
        startedAt: spec.pins.startedAt,
        ...(program !== undefined ? { programHash: programHashOf(program.source) } : {}),
        ...(revocationUnreadable !== undefined ? { revocationUnreadable } : markers.get(id)),
      });
    }
    return rows;
  },
};

/** The run each entry belongs to. The batch filter already chose the three record families, so a
 *  key that is none of them is skipped. */
function runEntries(entries: readonly KvEntry[], field: "spec" | "status" | "program"): Map<string, { endpoint: string; runId: string; entry: KvEntry }> {
  const out = new Map<string, { endpoint: string; runId: string; entry: KvEntry }>();
  for (const entry of entries) {
    if (entry.operation === "DEL" || entry.operation === "PURGE") continue;
    const parts = entry.key.split(".");
    const run = parts[0] === "run" && parts.length === 4 && parts[3] === field;
    const program = parts[0] === "program" && parts.length === 3 && field === "program";
    if (!run && !program) continue;
    const endpoint = endpointNameOf(parts[1]!);
    const runId = assertIdToken(parts[2]!, "runId");
    out.set(`${endpoint}/${runId}`, { endpoint, runId, entry });
  }
  return out;
}

/** One revocation marker from the admission walk, or undefined for a key that is not one.
 *  A marker this reader cannot parse is that run's unread revocation, not a missing marker. */
function revocationOf(key: string, entry: { json<T>(): T }): { endpoint: string; runId: string; row: Pick<RunListRow, "revoked" | "revocationUnreadable"> } | undefined {
  const parts = key.split(".");
  if (parts.length !== 4 || parts[0] !== "revoked" || parts[1] !== "v1") return undefined;
  const endpoint = endpointNameOf(parts[2]!);
  const runId = assertIdToken(parts[3]!, "runId");
  try {
    const marker = revocationSnapshot(entry.json(), runId);
    return { endpoint, runId, row: { revoked: { by: marker.by, reason: marker.reason } } };
  } catch (error) {
    return { endpoint, runId, row: { revocationUnreadable: (error as Error).message } };
  }
}
