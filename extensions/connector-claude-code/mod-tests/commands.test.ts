// Cells for hooks/commands.js, run by `claude plugin test` with no session and no sign-in.
// `pnpm smoke:claude-command-mod` runs them and checks the count.
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import type { On, SessionCompactResult, SessionMessage } from 'claude-code'
import { rejected, STEER_AT_END, STEER_NOTE, STEER_SECTION, wakePrompt } from '../hooks/commands.js'

type Source = 'builtin' | 'user' | 'plugin' | 'mcp'
type Entry = { name: string; description: string; source: Source }
type Frame = Record<string, unknown>
type Stub = { deny: string } | undefined

const ROUTE = '/tmp/cotal-claude-cmd-1000/4242-4343.sock'

// The rows the policy must hold. Each is its own cell, so removing a row reddens exactly one.
const ALLOWED = ['context', 'compact', 'init', 'security-review', 'code-review', 'simplify', 'verify']
const PANELS = ['usage', 'status', 'help', 'release-notes', 'diff', 'resume', 'rewind', 'hooks', 'tasks', 'mcp', 'plugin']
const SETTINGS = ['model', 'config', 'effort', 'theme', 'fast', 'autocompact', 'output-style', 'tui', 'statusline', 'permissions', 'update-config', 'fewer-permission-prompts']

const builtin = (name: string): Entry => ({ name, description: `the built-in /${name}`, source: 'builtin' })
const USER: Entry = { name: 'x', description: 'Project command x', source: 'user' }
const PLUGIN: Entry = { name: 'probecmds:plugcmd', description: 'Plugin command', source: 'plugin' }
const MCP: Entry = { name: 'mcp__srv__prompt', description: 'An MCP prompt', source: 'mcp' }
const OPEN = [USER, PLUGIN, MCP]
// Claude's list puts the person's own commands first, then built-ins and plugins, hidden ones included.
const LIST: Entry[] = [
  USER,
  { name: 'secret', description: 'A hidden project command', source: 'user' },
  ...[...ALLOWED, ...PANELS, ...SETTINGS, 'exit', 'heapdump'].map(builtin),
  PLUGIN,
  MCP,
]

interface Options {
  env?: Record<string, string>
  list?: Entry[]
  abort?: (turnId: string) => Stub
  messages?: SessionMessage[] | (() => SessionMessage[])
  stop?: (taskId: string) => Stub
  node?: string
  nativeBinding?: string
  readerFails?: boolean
  drop?: string
  usage?: { context: { tokens?: number; window: number }; cost?: { usd: number } }
  /** What a run command prints. */
  output?: string
  /** Runs beneath a command's run, as Claude Code does the command's own work. */
  ran?: (command: string) => void | Promise<void>
  /** What a compaction beneath the mod comes to. A throw fails it. */
  compacted?: () => SessionCompactResult | Promise<SessionCompactResult>
  model?: string
  session?: () => string
  modelState?: { session: string; model?: string; effort?: string }
  refuseModelState?: boolean
  /** The prompt the session is on, read at each call. */
  promptId?: () => string
  /** Claude refuses the mod's rows with this reason. */
  appendDenied?: string
  /** What `$.settings.read` answers: `merged` with no source, else that source's settings. */
  settings?: { merged?: Record<string, unknown>; sources?: Record<string, Record<string, unknown>> }
  /** The Claude Code version the session reports. */
  version?: string
  /** The engine's own values `$.state.get({ plugin: 'engine', key })` answers. */
  engine?: Record<string, unknown>
  /** What the event relay prints: the connector's reply, or nothing when none came. */
  relayed?: () => string
  /** A hook keeps the conversation on a rewind, with this reason. */
  loadSkip?: string
}

// Stands in for Claude Code under the mod and for the seat server beyond its reader and helper.
function seat(on: On, options: Options = {}) {
  const record = { reader: [] as string[][], helper: [] as string[][], runs: [] as string[][], aborts: [] as string[], stops: [] as string[], prompts: [] as unknown[], steps: [] as unknown[][],
    rows: [] as unknown[], uuids: [] as unknown[], ends: 0, logs: [] as string[], loads: [] as unknown[], told: [] as Frame[] }
  const lines: string[] = []
  const answers = new Map<string, (frame: Frame) => void>()
  let wake = () => {}
  let readerEnds = false
  mock.env(on, options.env ?? { COTAL_NAME: 'seat-a' })
  on('fs.read', (_, e) => e.path.endsWith('/.mcp.json')
    ? { value: JSON.stringify({ mcpServers: { cotal: { command: options.node ?? 'node' } } }) }
    : options.nativeBinding ? { value: JSON.stringify({ argv: [options.node ?? 'node'] }) } : { deny: 'this test has no CLI record' })
  on('session.id', () => ({ value: options.session?.() ?? 'sdk-session' }))
  on('ui.log', ($, e) => {
    record.logs.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  on('session.info', () => ({ value: { transcriptPath: '/work/session.jsonl', promptId: options.promptId?.() ?? 'p1' } }))
  on('session.append', ($, e, next) => {
    if (options.appendDenied !== undefined) return { deny: options.appendDenied }
    const { name, data, content } = e.message as { name?: string; data?: unknown; content?: unknown }
    record.rows.push({ name, data, content })
    // The id Claude Code stores the row under, which a settle names.
    return next(e).then((stored) => {
      record.uuids.push((stored as { uuid?: unknown } | undefined)?.uuid)
      return stored
    })
  })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude Code.', scope: 'shared' as const }] }))
  // The settings hooks beneath the mod: where a turn's end is reported.
  on('classic.Stop', () => {
    record.ends += 1
    return {}
  })
  on('session.start', () => ({ cwd: '/work' }))
  on('session.version', () => ({ value: { version: options.version ?? '2.1.330' } }))
  on('state.get', { plugin: 'engine' }, ($, e) => ({ value: { value: options.engine?.[e.key], version: options.engine ? 1 : 0 } }))
  let modelState = options.modelState
  on('state.get', { plugin: 'cotal', key: 'modelSwitch' }, () => ({ value: { value: modelState, version: modelState ? 1 : 0 } }))
  on('state.set', { plugin: 'cotal', key: 'modelSwitch' }, ($, e) => {
    if (options.refuseModelState) return { deny: 'state unavailable' }
    modelState = e.value as typeof modelState
    return { value: undefined }
  })
  on('process.spawn', async function* ($, e) {
    if (e.argv.includes('--native')) await new Promise<void>(() => {})
    record.reader.push([...e.argv])
    if (options.readerFails) throw new Error('node is not on PATH')
    for (;;) {
      if (readerEnds) {
        readerEnds = false
        throw new Error('the reader was killed')
      }
      while (lines.length) yield { stream: 'stdout' as const, text: lines.shift()! }
      await new Promise<void>((resolve) => { wake = resolve })
    }
  })
  on('process.run', ($, e) => {
    if (e.argv.includes('--native')) return { value: { exitCode: 0, stdout: JSON.stringify({ session_id: options.nativeBinding }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const frame = JSON.parse(e.init?.stdin ?? '{}') as Frame
    if (e.argv[1]?.endsWith('/dist/hook.cjs')) {
      record.told.push(frame)
      return { value: { exitCode: 0, stdout: options.relayed?.() ?? '{}\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    record.helper.push([...e.argv])
    answers.get(String(frame.id))?.(frame)
    return { value: { exitCode: 0, stdout: 'ok\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.list', () => ({ value: options.list ?? LIST }))
  on('settings.read', ($, e) => ({ value: e.source === undefined ? options.settings?.merged ?? {} : options.settings?.sources?.[e.source] ?? {} }))
  on('command.describe', ($, e) => ({ description: e.description, argumentHint: e.argumentHint, isHidden: e.isHidden }))
  on('command.run', async ($, e) => {
    record.runs.push([e.command, e.args])
    await options.ran?.(e.command)
    return { text: options.output ?? '' }
  })
  on('session.compact', () => options.compacted?.() ?? KEPT)
  on('prompt.submit', ($, e) => {
    record.prompts.push({ text: e.text, origin: e.origin })
    return options.drop !== undefined ? { drop: options.drop } : { text: e.text }
  })
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [], ...(options.usage ?? { context: { window: 200000 } }) } }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.model', () => ({ value: options.model ?? 'claude-opus-5-5' }))
  // The engine's request: what each step goes out on.
  on('turn.step', async function* ($, e) {
    record.steps.push([e.turnId, e.agentId ?? 'main', e.model, e.effort ?? 'none'])
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  // Static fixtures list the session after the abort: messages through the last prompt were already
  // there when the turn started, and the aborted turn's tool results appear once it completes.
  const isPrompt = (m: SessionMessage) => m.role === 'user' && Boolean(m.text) && !m.toolResults?.length
  let settled = false
  on('turn.complete', () => {
    settled = true
    return { text: '' }
  })
  on('turn.abort', ($, e) => {
    record.aborts.push(e.turnId)
    return options.abort?.(e.turnId) ?? { value: undefined }
  })
  // The test kit cannot complete a load: its test hooks sit beneath every plugin and beneath them the
  // bottom hook throws, so next() reaches nothing, and "{ id } is core's alone: hand up what next
  // gave" (claude-code.d.ts 2.1.348, :25552-25556 and :7259). The stand-in records each load and
  // vetoes it, with the cell's reason or its own. A successful restore is checked on the dispatcher
  // side by smoke:claude-interactive-native, with a stand-in command reader; a restore on a real seat
  // is not checked here.
  on('session.load', ($, e) => {
    record.loads.push(e)
    return { skip: options.loadSkip ?? 'the test kit binds no session' }
  })
  on('session.messages', () => {
    if (typeof options.messages === 'function') return { value: [...options.messages()] }
    const list = options.messages ?? []
    return { value: settled ? list : list.slice(0, list.findLastIndex(isPrompt) + 1) }
  })
  on('tool.call', ($, e) => {
    if (e.tool === 'mcp__cotal__cotal_connect') return { result: { ok: true } }
    if (e.tool !== 'TaskStop') return { deny: `this test runs no ${e.tool}` }
    const task = String((e as { task_id?: unknown }).task_id)
    record.stops.push(task)
    return options.stop?.(task) ?? { result: { message: `stopped ${task}` } }
  })
  let sent = 0
  const ask = (request: Frame) => new Promise<Frame>((resolve) => {
    const id = `r${++sent}`
    answers.set(id, resolve)
    lines.push(`${JSON.stringify({ ...request, id, route: ROUTE })}\n`)
    wake()
  })
  const endReader = () => {
    readerEnds = true
    wake()
  }
  return { ask, record, endReader }
}

const start = ($: Engine) => $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
// What Claude Code's own compaction hands up: the summary as a message, with the sizes around it.
const KEPT: SessionCompactResult = { messages: [{ role: 'user', text: 'SUMMARY of the conversation', toolUses: [] }], tokensBefore: 152000, tokensAfter: 8000 }
const TRANSCRIPT: SessionMessage[] = [{ role: 'user', text: 'a long conversation', toolUses: [] }]
// The person's /compact as Claude Code raises it for the main conversation.
const compactNow = ($: Engine) => $.session.compact({ trigger: 'manual', instructions: 'KEEP the plan', messages: TRANSCRIPT })
// One that is not awaited: the cell reads how it ended from the run's answer. A compaction still open
// when its cell ends is rejected by the test kit, which nothing else would handle.
const compactLater = ($: Engine) => void compactNow($).catch(() => {})
const COMPACTED = 'Compacted the conversation.'
const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// One model request of turn `turnId` at the launch model and effort, read to its end.
async function step($: Engine, turnId: string, agentId?: string) {
  const stream = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1, ...(agentId ? { agentId } : {}) })
  for await (const chunk of stream) void chunk
  return stream.result
}
const PRESENTATION = { isFullscreen: false, columns: 80 }
// An abort Claude accepts: the aborted turn completes a moment later.
const completes = ($: Engine) => (turnId: string): Stub => {
  setTimeout(() => void $.turn.complete({ turnId, answer: '', durationMs: 5, isAborted: true, reason: 'aborted' }), 1)
  return undefined
}

describe('policy', () => {
  for (const name of ALLOWED) {
    test(`allow row: /${name} runs`, async ($, on) => {
      // /compact answers once Claude Code says how its compaction ended (the `compact` cells below).
      const compact = name === 'compact'
      const { ask, record } = seat(on, compact ? { ran: async () => void await compactNow($) } : {})
      await start($)
      expect(await ask({ op: 'run', command: name, args: 'a b' })).toEqual({ id: 'r1', op: 'run', outcome: 'started', ...(compact ? { output: COMPACTED } : {}) })
      expect(record.runs).toEqual([[name, 'a b']])
    })
  }
  for (const name of PANELS) {
    test(`refuse-panel row: /${name} is refused unrun`, async ($, on) => {
      const { ask, record } = seat(on)
      await start($)
      expect(await ask({ op: 'run', command: name, args: '' })).toEqual({
        id: 'r1', op: 'run', outcome: 'refused', reason: `/${name} opens a panel that only someone at the seat can close`,
      })
      expect(record.runs).toHaveLength(0)
    })
  }
  for (const name of SETTINGS) {
    test(`refuse-writes-settings row: /${name} is refused unrun`, async ($, on) => {
      const { ask, record } = seat(on)
      await start($)
      expect(await ask({ op: 'run', command: name, args: '' })).toEqual({
        id: 'r1', op: 'run', outcome: 'refused', reason: `/${name} changes Claude Code settings at the seat`,
      })
      expect(record.runs).toHaveLength(0)
    })
  }
  test('a built-in with no row is refused unrun', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    expect(await ask({ op: 'run', command: 'exit', args: '' })).toEqual({
      id: 'r1', op: 'run', outcome: 'refused', reason: '/exit is a Claude Code command that does not run remotely',
    })
    expect(record.runs).toHaveLength(0)
  })
  test('a command that prints text answers started with what it printed', async ($, on) => {
    const { ask, record } = seat(on, { output: 'Context: 24k of 200k tokens' })
    await start($)
    expect(await ask({ op: 'run', command: ALLOWED[0]!, args: '' })).toEqual({
      id: 'r1', op: 'run', outcome: 'started', output: 'Context: 24k of 200k tokens',
    })
    expect(record.runs).toEqual([[ALLOWED[0], '']])
  })
  test('a printed text over the frame bound is cut to it', async ($, on) => {
    const { ask } = seat(on, { output: 'x'.repeat(65536 + 10) })
    await start($)
    const answer = await ask({ op: 'run', command: ALLOWED[0]!, args: '' }) as { outcome: string; output?: string }
    expect(answer.outcome).toBe('started')
    expect(answer.output).toBe('x'.repeat(65536))
  })
  test('user, plugin and mcp commands run', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    for (const { name } of OPEN) expect((await ask({ op: 'run', command: name, args: 'go' })).outcome).toBe('started')
    expect(record.runs).toEqual(OPEN.map(({ name }) => [name, 'go']))
  })
  test('a refusing row applies whatever source Claude gives the command', async ($, on) => {
    const { ask, record } = seat(on, { list: [{ name: 'diff', description: 'Toggle the diff panel', source: 'plugin' }] })
    await start($)
    expect(await ask({ op: 'list' })).toEqual({ id: 'r1', op: 'list', commands: [] })
    expect((await ask({ op: 'run', command: 'diff', args: '' })).outcome).toBe('refused')
    expect(record.runs).toHaveLength(0)
  })
})

describe('compact', () => {
  // The mod sets its waits once the command returned, so the clock moves after that.
  const ranOnce = async (record: { runs: unknown[] }) => {
    for (let i = 0; i < 200 && record.runs.length === 0; i++) await real(5)
    await real(20)
  }
  test('a compaction Claude Code completes inside the command answers that it compacted', async ($, on) => {
    const { ask, record } = seat(on, { ran: async () => void await compactNow($) })
    await start($)
    expect(await ask({ op: 'run', command: 'compact', args: 'keep the plan' })).toEqual({ id: 'r1', op: 'run', outcome: 'started', output: COMPACTED })
    expect(record.runs).toEqual([['compact', 'keep the plan']])
  })
  test('a compaction that begins after the command returned is still this command\'s', async ($, on) => {
    const { ask } = seat(on, { ran: () => void setTimeout(() => compactLater($), 1) })
    await start($)
    expect(await ask({ op: 'run', command: 'compact', args: '' })).toEqual({ id: 'r1', op: 'run', outcome: 'started', output: COMPACTED })
  })
  test('a compaction Claude Code skips answers skipped, without the reason', async ($, on) => {
    const { ask } = seat(on, { ran: async () => void await compactNow($), compacted: () => ({ skip: 'SKIP-REASON a PreCompact hook blocked it' }) })
    await start($)
    const answer = await ask({ op: 'run', command: 'compact', args: '' })
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started', output: 'Claude Code skipped the compaction. The conversation is unchanged.' })
    expect(JSON.stringify(answer)).not.toContain('SKIP-REASON')
  })
  test('a compaction that fails answers failed, without the error', async ($, on) => {
    const { ask } = seat(on, { ran: () => compactNow($).then(() => {}, () => {}), compacted: () => { throw new Error('FAIL-TEXT the summarizer refused') } })
    await start($)
    const answer = await ask({ op: 'run', command: 'compact', args: '' })
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started', output: 'The compaction failed in Claude Code.' })
    expect(JSON.stringify(answer)).not.toContain('FAIL-TEXT')
  })
  test('the summary, the instructions and the sizes are not in the answer, nor what /compact printed', async ($, on) => {
    const { ask } = seat(on, { ran: async () => void await compactNow($), output: 'PRINTED by /compact' })
    await start($)
    const answer = JSON.stringify(await ask({ op: 'run', command: 'compact', args: '' }))
    expect(answer).toBe(JSON.stringify({ id: 'r1', op: 'run', outcome: 'started', output: COMPACTED }))
    for (const kept of ['SUMMARY', 'KEEP the plan', '152000', '8000', 'PRINTED']) expect(answer).not.toContain(kept)
  })
  test('no compaction within 10 s of the command\'s return answers started with no output', async ($, on) => {
    const clock = mock.clock(on)
    const { ask, record } = seat(on, { output: 'PRINTED by /compact' })
    await start($)
    let answer: Frame | undefined
    void ask({ op: 'run', command: 'compact', args: '' }).then((frame) => { answer = frame })
    await ranOnce(record)
    await clock.advance(9_999)
    expect(answer).toBeUndefined()
    await clock.advance(1)
    await real(20)
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started' })
  })
  test('a compaction that began and has not ended after 240 s answers started with no output', async ($, on) => {
    const clock = mock.clock(on)
    const { ask, record } = seat(on, { ran: () => compactLater($), compacted: () => new Promise<SessionCompactResult>(() => {}) })
    await start($)
    let answer: Frame | undefined
    void ask({ op: 'run', command: 'compact', args: '' }).then((frame) => { answer = frame })
    await ranOnce(record)
    await clock.advance(239_999)
    expect(answer).toBeUndefined()
    await clock.advance(1)
    await real(20)
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started' })
  })
  test('an automatic compaction does not answer the run', async ($, on) => {
    const clock = mock.clock(on)
    const { ask, record } = seat(on, { ran: async () => void await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT }) })
    await start($)
    let answer: Frame | undefined
    void ask({ op: 'run', command: 'compact', args: '' }).then((frame) => { answer = frame })
    await ranOnce(record)
    expect(answer).toBeUndefined()
    await clock.advance(10_000)
    await real(20)
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started' })
  })
  test('a subagent\'s compaction does not answer the run', async ($, on) => {
    const clock = mock.clock(on)
    const { ask, record } = seat(on, { ran: async () => void await $.session.compact({ trigger: 'manual', agentId: 'a1', messages: TRANSCRIPT }) })
    await start($)
    let answer: Frame | undefined
    void ask({ op: 'run', command: 'compact', args: '' }).then((frame) => { answer = frame })
    await ranOnce(record)
    expect(answer).toBeUndefined()
    await clock.advance(10_000)
    await real(20)
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started' })
  })
  test('a /compact typed at the seat passes through, and no later run takes it for its own', async ($, on) => {
    const clock = mock.clock(on)
    const { ask, record } = seat(on)
    await start($)
    expect(await compactNow($)).toEqual(KEPT)
    expect(record.helper).toHaveLength(0)
    let answer: Frame | undefined
    void ask({ op: 'run', command: 'compact', args: '' }).then((frame) => { answer = frame })
    await ranOnce(record)
    await clock.advance(10_000)
    await real(20)
    expect(answer).toEqual({ id: 'r1', op: 'run', outcome: 'started' })
  })
  test('a second /compact while one waits answers started at once and takes no compaction', async ($, on) => {
    // The first run's wait for a compaction to begin stays open: the clock does not move.
    mock.clock(on)
    let ends!: (result: SessionCompactResult) => void
    const { ask, record } = seat(on, { compacted: () => new Promise<SessionCompactResult>((resolve) => { ends = resolve }) })
    await start($)
    let first: Frame | undefined
    void ask({ op: 'run', command: 'compact', args: '' }).then((frame) => { first = frame })
    await ranOnce(record)
    expect(await ask({ op: 'run', command: 'compact', args: '' })).toEqual({ id: 'r2', op: 'run', outcome: 'started' })
    compactLater($)
    await real(20)
    ends(KEPT)
    await real(20)
    expect(first).toEqual({ id: 'r1', op: 'run', outcome: 'started', output: COMPACTED })
  })
})

describe('exact names', () => {
  test('an alias, a suffix or another case of a listed name is not found and not run', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    for (const name of ['cost', 'plugcmd', 'Context']) {
      const answer = await ask({ op: 'run', command: name, args: '' })
      expect(answer).toEqual({ id: answer.id, op: 'run', outcome: 'not-found', reason: `no command named /${name} in this session` })
    }
    expect(record.runs).toHaveLength(0)
  })
  test('a name listed twice runs only when every entry allows it', async ($, on) => {
    // /exit has no row, so the person's own /exit alone would run.
    const { ask, record } = seat(on, { list: [{ name: 'exit', description: 'mine', source: 'user' }, builtin('exit')] })
    await start($)
    expect(await ask({ op: 'run', command: 'exit', args: '' })).toEqual({
      id: 'r1', op: 'run', outcome: 'refused', reason: '/exit is a Claude Code command that does not run remotely',
    })
    expect(record.runs).toHaveLength(0)
  })
})

// Claude rejects `$.command.run` itself, and the test kit cannot make it, so the run rows are
// checked on the mapping the mod applies to the rejection's message.
describe('rejections', () => {
  test('no command named: not-found with Claude\'s text', () => {
    expect(rejected('run', 'cotal: $.command.run: no command named /gone in this session')).toEqual({
      op: 'run', outcome: 'not-found', reason: 'no command named /gone in this session',
    })
  })
  test('the session was stopped: refused, waiting for local input', () => {
    expect(rejected('run', 'cotal: $.command.run: the session was stopped and nobody has sent input since')).toEqual({
      op: 'run', outcome: 'refused', reason: 'waiting for local input',
    })
  })
  test('removed from the queue: refused, dropped by a local Stop', () => {
    expect(rejected('run', 'cotal: $.command.run: the command was removed from the queue before it ran')).toEqual({
      op: 'run', outcome: 'refused', reason: 'dropped by a local Stop',
    })
  })
  test('any other rejection: error with Claude\'s text', () => {
    expect(rejected('run', 'cotal: $.command.run: the disk is on fire')).toEqual({ op: 'error', reason: 'cotal: $.command.run: the disk is on fire' })
    expect(rejected('interrupt', 'cotal: $.command.run: no command named /x in this session')).toEqual({
      op: 'error', reason: 'cotal: $.command.run: no command named /x in this session',
    })
  })
  test('no turn is running: idle', async ($, on) => {
    mock.clock(on)
    const { ask, record } = seat(on, { abort: (turnId) => ({ deny: `no turn is running (asked for ${turnId})` }) })
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'idle' })
    expect(record.aborts).toEqual(['t1'])
  })
})

describe('list', () => {
  test('lists what a remote request may run, without hidden entries, with hints', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    const describe = (name: string, isHidden: boolean, argumentHint?: string) => $.command.describe({
      command: name, description: 'described', isHidden, immediate: false,
      ...(argumentHint ? { argumentHint } : {}),
      provider: { plugin: 'engine', tier: 'core' },
    })
    await describe('x', false, 'word')
    await describe('secret', true)
    await describe('heapdump', true)
    await describe('context', false, '[all]')
    const answer = await ask({ op: 'list' })
    const expected = [
      { name: 'x', description: 'Project command x', argumentHint: 'word' },
      ...ALLOWED.map((name) => ({ name, description: `the built-in /${name}`, ...(name === 'context' ? { argumentHint: '[all]' } : {}) })),
      { name: 'probecmds:plugcmd', description: 'Plugin command' },
      { name: 'mcp__srv__prompt', description: 'An MCP prompt' },
    ]
    expect(answer.commands).toHaveLength(ALLOWED.length + 3)
    expect(answer).toEqual({ id: 'r1', op: 'list', commands: expected })
  })
})

describe('interrupt', () => {
  const ABORTED: SessionMessage[] = [
    { role: 'user', text: 'earlier prompt', toolUses: [] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'u0', text: '', isError: false, result: { backgroundTaskId: 'old', backgroundedByTurnAbort: true } }] },
    { role: 'user', text: 'run the two scripts', toolUses: [] },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'u1', tool: 'Bash', input: {} }, { tool_use_id: 'u2', tool: 'Bash', input: {} }, { tool_use_id: 'u3', tool: 'Read', input: {} }] },
    { role: 'user', text: '', toolUses: [], toolResults: [
      { tool_use_id: 'u1', text: '', isError: false, result: { backgroundTaskId: 'b1', backgroundedByTurnAbort: true } },
      { tool_use_id: 'u2', text: '', isError: false, result: { backgroundTaskId: 'b2', backgroundedByTurnAbort: true } },
      { tool_use_id: 'u3', text: '', isError: false, result: { backgroundTaskId: 'b3' } },
    ] },
  ]
  test('idle when no turn started', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'idle' })
    expect(record.aborts).toHaveLength(0)
  })
  test('idle once the main turn completed', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'idle' })
    expect(record.aborts).toHaveLength(0)
  })
  test('aborts the main-loop turn, not a subagent turn', async ($, on) => {
    mock.clock(on)
    const { ask, record } = seat(on, { abort: completes($) })
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'a1' })
    await $.turn.complete({ turnId: 't2', agentId: 'a1', answer: '', durationMs: 5, isAborted: false, reason: 'answer' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t1'])
    expect(record.stops).toHaveLength(0)
  })
  test('stops each tool the abort moved to the background', async ($, on) => {
    mock.clock(on)
    const { ask, record } = seat(on, { messages: ABORTED, abort: completes($) })
    await start($)
    await $.turn.start({ text: 'run the two scripts', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.stops).toEqual(['b1', 'b2'])
  })
  test('a refused TaskStop: interrupted, a tool is still running', async ($, on) => {
    mock.clock(on)
    const { ask, record } = seat(on, { messages: ABORTED, abort: completes($), stop: (task) => (task === 'b1' ? { deny: 'not now' } : undefined) })
    await start($)
    await $.turn.start({ text: 'run the two scripts', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted', reason: 'a tool is still running' })
    expect(record.stops).toEqual(['b1', 'b2'])
  })
  test('an aborted turn that does not complete: interrupted, its tools may still run', async ($, on) => {
    const clock = mock.clock(on)
    const { ask, record } = seat(on, { messages: ABORTED, abort: () => void clock.advance(2000) })
    await start($)
    await $.turn.start({ text: 'run the two scripts', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({
      id: 'r1', op: 'interrupt', outcome: 'interrupted',
      reason: 'the aborted turn did not complete within 2 s, so tools it moved to the background may still run',
    })
    expect(record.stops).toHaveLength(0)
  })
  const userPrompt = (text: string): SessionMessage => ({ role: 'user', text, toolUses: [] })
  const bashUse = (id: string): SessionMessage => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: {} }] })
  const bashAborted = (id: string, task: string): SessionMessage => ({
    role: 'user', text: '', toolUses: [],
    toolResults: [{ tool_use_id: id, text: '', isError: false, result: { backgroundTaskId: task, backgroundedByTurnAbort: true } }],
  })
  test('stops a tool whose abort result precedes a preempting prompt', async ($, on) => {
    mock.clock(on)
    const history: SessionMessage[] = [userPrompt('earlier'), bashAborted('u0', 'old')]
    const { ask, record } = seat(on, { messages: () => history, abort: completes($) })
    await start($)
    history.push(userPrompt('run loop'))
    await $.turn.start({ text: 'run loop', turnId: 't1' })
    history.push(bashUse('u1'), bashAborted('u1', 'b1'), userPrompt('preempting message'))
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    await $.turn.start({ text: 'preempting message', turnId: 't2' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t2'])
    expect(record.stops).toEqual(['b1'])
  })
  test('plain interrupt stops its task once and a later interrupt does not stop it again', async ($, on) => {
    mock.clock(on)
    const history: SessionMessage[] = []
    const { ask, record } = seat(on, {
      messages: () => history,
      abort: (turnId) => {
        if (turnId === 't1') history.push(bashUse('u1'), bashAborted('u1', 'b1'))
        if (turnId === 't2') history.push(bashUse('u2'), bashAborted('u2', 'b2'))
        return completes($)(turnId)
      },
    })
    await start($)
    history.push(userPrompt('first'))
    await $.turn.start({ text: 'first', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.stops).toEqual(['b1'])
    history.push(userPrompt('second'))
    await $.turn.start({ text: 'second', turnId: 't2' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r2', op: 'interrupt', outcome: 'interrupted' })
    expect(record.stops).toEqual(['b1', 'b2'])
  })
  test('an interrupt naming the running turn\'s prompt aborts it', async ($, on) => {
    mock.clock(on)
    const { ask, record } = seat(on, { abort: completes($) })
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'interrupt', prompt: 'p1' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t1'])
  })
  test('an interrupt naming another prompt is idle and aborts nothing', async ($, on) => {
    const { ask, record } = seat(on, { promptId: () => 'p2' })
    await start($)
    await $.turn.start({ text: 'the next turn', turnId: 't2' })
    expect(await ask({ op: 'interrupt', prompt: 'p1' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'idle' })
    expect(record.aborts).toHaveLength(0)
  })
  test('an interrupt naming a prompt once the turn ended is idle', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' })
    expect(await ask({ op: 'interrupt', prompt: 'p1' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'idle' })
    expect(record.aborts).toHaveLength(0)
  })
  test('a turn that ends normally clears the mark before a later interrupt', async ($, on) => {
    mock.clock(on)
    const history: SessionMessage[] = []
    const { ask, record } = seat(on, { messages: () => history, abort: completes($) })
    await start($)
    history.push(userPrompt('first'))
    await $.turn.start({ text: 'first', turnId: 't1' })
    history.push(bashUse('u1'), bashAborted('u1', 'b1'), userPrompt('second'))
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    await $.turn.start({ text: 'second', turnId: 't2' })
    await $.turn.complete({ turnId: 't2', answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' })
    history.push(userPrompt('third'))
    await $.turn.start({ text: 'third', turnId: 't3' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t3'])
    expect(record.stops).toEqual([])
  })
  test('two aborted turns in a row before an interrupt stop both tasks', async ($, on) => {
    mock.clock(on)
    const history: SessionMessage[] = [userPrompt('earlier'), bashAborted('u0', 'old')]
    const { ask, record } = seat(on, { messages: () => history, abort: completes($) })
    await start($)
    history.push(userPrompt('first'))
    await $.turn.start({ text: 'first', turnId: 't1' })
    history.push(bashUse('u1'), bashAborted('u1', 'b1'), userPrompt('second'))
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    await $.turn.start({ text: 'second', turnId: 't2' })
    history.push(bashUse('u2'), bashAborted('u2', 'b2'), userPrompt('third'))
    await $.turn.complete({ turnId: 't2', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    await $.turn.start({ text: 'third', turnId: 't3' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t3'])
    expect(record.stops).toEqual(['b1', 'b2'])
  })
  test('a timed-out interrupt clears the mark before a later interrupt', async ($, on) => {
    const clock = mock.clock(on)
    const history: SessionMessage[] = []
    const { ask, record } = seat(on, {
      messages: () => history,
      abort: (turnId) => {
        if (turnId === 't1') return void clock.advance(2000)
        return completes($)(turnId)
      },
    })
    await start($)
    history.push(userPrompt('first'))
    await $.turn.start({ text: 'first', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({
      id: 'r1', op: 'interrupt', outcome: 'interrupted',
      reason: 'the aborted turn did not complete within 2 s, so tools it moved to the background may still run',
    })
    history.push(bashUse('u1'), bashAborted('u1', 'b1'))
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 2500, isAborted: true, reason: 'aborted' })
    history.push(userPrompt('second'))
    await $.turn.start({ text: 'second', turnId: 't2' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r2', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t1', 't2'])
    expect(record.stops).toEqual([])
  })
  test('stops a tool when the abort appends its result and a queued prompt lands after it', async ($, on) => {
    mock.clock(on)
    const history: SessionMessage[] = [userPrompt('earlier'), bashAborted('u0', 'old')]
    const { ask, record } = seat(on, {
      messages: () => history,
      abort: (turnId) => {
        history.push(bashUse('u1'), bashAborted('u1', 'b1'), userPrompt('queued mid-turn input'))
        return completes($)(turnId)
      },
    })
    await start($)
    history.push(userPrompt('run loop'))
    await $.turn.start({ text: 'run loop', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t1'])
    expect(record.stops).toEqual(['b1'])
  })
  test('a rejected session.messages at turn.start falls back to the last prompt on interrupt', async ($, on) => {
    mock.clock(on)
    let reads = 0
    const { ask, record } = seat(on, {
      messages: () => {
        if (++reads === 1) throw new Error('session messages unavailable')
        return ABORTED
      },
      abort: completes($),
    })
    await start($)
    await $.turn.start({ text: 'run the two scripts', turnId: 't1' })
    expect(await ask({ op: 'interrupt' })).toEqual({ id: 'r1', op: 'interrupt', outcome: 'interrupted' })
    expect(record.aborts).toEqual(['t1'])
    expect(record.stops).toEqual(['b1', 'b2'])
  })
})

describe('prompt', () => {
  test('submits the owner\'s words as the person\'s own', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    expect(await ask({ op: 'prompt', text: 'hello there' })).toEqual({ id: 'r1', op: 'prompt', outcome: 'submitted' })
    expect(record.prompts).toEqual([{ text: 'hello there', origin: { kind: 'plugin', name: 'cotal', asUser: true } }])
  })
  test('a prompt Claude drops: refused, with Claude\'s reason', async ($, on) => {
    const { ask } = seat(on, { drop: 'a Stop stands' })
    await start($)
    expect(await ask({ op: 'prompt', text: 'hello' })).toEqual({ id: 'r1', op: 'prompt', outcome: 'refused', reason: 'a Stop stands' })
  })
})

describe('wake', () => {
  test('submits connector-authored text without owner attribution', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    expect(wakePrompt('Cotal messages are waiting.')).toEqual({ text: 'Cotal messages are waiting.', asUser: false })
    expect(await ask({ op: 'wake', text: 'Cotal messages are waiting.' })).toEqual({ id: 'r1', op: 'wake', outcome: 'submitted' })
    expect(record.prompts).toEqual([{ text: 'Cotal messages are waiting.', origin: { kind: 'plugin', name: 'cotal' } }])
  })
})

describe('steer', () => {
  const STOP = { session_id: 'sdk-session', transcript_path: '/work/session.jsonl', cwd: '/work', hook_event_name: 'Stop' as const, stop_hook_active: false }
  const note = (text: string) => ({ name: 'cotal.steer', data: { text }, content: [{ type: 'text', text: `${STEER_NOTE}\n\n${text}` }] })
  test('no turn is running: refused, and nothing is stored', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })).toEqual({ id: 'r1', op: 'steer', outcome: 'refused', reason: 'no turn is running' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(record.rows).toHaveLength(0)
  })
  test('the running turn began with another prompt: refused', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p0' })).toEqual({ id: 'r1', op: 'steer', outcome: 'refused', reason: 'the turn running now began with another prompt' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(record.rows).toHaveLength(0)
  })
  test('the words join after the turn\'s next tool call, once, as the owner\'s note', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })).toEqual({ id: 'r1', op: 'steer', outcome: 'queued' })
    expect(await ask({ op: 'steer', text: 'and no semicolons', prompt: 'p1' })).toEqual({ id: 'r2', op: 'steer', outcome: 'queued' })
    expect(record.rows).toHaveLength(0)
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(record.rows).toEqual([note('use tabs'), note('and no semicolons')])
    await $.tool.call({ tool: 'Read', file_path: '/work/b' })
    expect(record.rows).toHaveLength(2)
    expect(record.prompts).toHaveLength(0)
  })
  test('a subagent\'s tool call takes nothing', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a', agentId: 'a1' })
    expect(record.rows).toHaveLength(0)
  })
  test('words that came after the last tool call hold the turn\'s end open, and the next end goes beneath', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    expect(await $.classic.Stop(STOP)).toEqual({ block: STEER_AT_END })
    expect(record.rows).toEqual([note('use tabs')])
    expect(record.ends).toBe(0)
    expect(await $.classic.Stop({ ...STOP, stop_hook_active: true })).toEqual({})
    expect(record.ends).toBe(1)
    expect(record.rows).toHaveLength(1)
  })
  test('a turn whose end went beneath takes no more words, until another step shows it goes on', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await $.classic.Stop(STOP)
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })).toEqual({ id: 'r1', op: 'steer', outcome: 'refused', reason: 'the turn is ending' })
    await step($, 't1')
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })).toEqual({ id: 'r2', op: 'steer', outcome: 'queued' })
    expect(await $.classic.Stop({ ...STOP, stop_hook_active: true })).toEqual({ block: STEER_AT_END })
    expect(record.rows).toEqual([note('use tabs')])
  })
  test('a subagent\'s end goes beneath and closes nothing', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    expect(await $.classic.Stop({ ...STOP, agent_id: 'a1' })).toEqual({})
    expect(record.rows).toHaveLength(0)
    expect(await ask({ op: 'steer', text: 'more', prompt: 'p1' })).toEqual({ id: 'r2', op: 'steer', outcome: 'queued' })
  })
  test('an interrupted turn drops the words it had not taken, says so, and the next turn gets none', async ($, on) => {
    let prompt = 'p1'
    const { ask, record } = seat(on, { promptId: () => prompt })
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    expect(record.logs).toEqual(['Cotal: this turn ended before it took 1 message its owner sent into it'])
    prompt = 'p2'
    await $.turn.start({ text: 'next', turnId: 't2' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(await $.classic.Stop(STOP)).toEqual({})
    expect(record.rows).toHaveLength(0)
    expect(record.prompts).toHaveLength(0)
  })
  test('the session\'s system prompt says what the owner\'s note is, after the engine\'s own sections', async ($, on) => {
    seat(on)
    await start($)
    const composed = await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
    expect(composed.sections.map((s) => s.id)).toEqual(['intro', 'cotal:steer'])
    expect(composed.sections[1]).toEqual(STEER_SECTION)
    expect(STEER_SECTION.text).toContain(STEER_NOTE.slice(0, 'Cotal: your owner sent this'.length))
  })
  test('a row Claude refuses is not counted as handed over, and the turn ends', async ($, on) => {
    const { ask, record } = seat(on, { appendDenied: 'a policy refuses plugin rows' })
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })).toEqual({ id: 'r1', op: 'steer', outcome: 'queued' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(await $.classic.Stop(STOP)).toEqual({})
    expect(record.ends).toBe(1)
    await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' })
    expect(record.logs).toHaveLength(1)
  })
})

// The settle request: the seat asks, after a steer answered `queued`, what became of its words. The mod
// parks the request and answers once the row is stored or the turn ended without storing it.
describe('steer settle', () => {
  const STOP = { session_id: 'sdk-session', transcript_path: '/work/session.jsonl', cwd: '/work', hook_event_name: 'Stop' as const, stop_hook_active: false }
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 20))
  const watch = (answer: Promise<Frame>) => {
    const seen = { done: false }
    void answer.then(() => { seen.done = true })
    return seen
  }
  test('words not yet stored: the settle parks, and answers appended once the row is stored', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })).toEqual({ id: 'r1', op: 'steer', outcome: 'queued' })
    const parked = ask({ op: 'settle', steer: 'r1' })
    const seen = watch(parked)
    await pause()
    expect(seen.done).toBe(false)
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(record.uuids).toHaveLength(1)
    expect(typeof record.uuids[0]).toBe('string')
    expect(await parked).toEqual({ id: 'r2', op: 'settle', outcome: 'appended', row: record.uuids[0] })
  })
  test('words stored already: the settle answers appended at once, naming the stored row', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(await ask({ op: 'settle', steer: 'r1' })).toEqual({ id: 'r2', op: 'settle', outcome: 'appended', row: record.uuids[0] })
  })
  test('words held at the turn\'s end: the settle answers appended when the end stores them', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    const parked = ask({ op: 'settle', steer: 'r1' })
    expect(await $.classic.Stop(STOP)).toEqual({ block: STEER_AT_END })
    expect(await parked).toEqual({ id: 'r2', op: 'settle', outcome: 'appended', row: record.uuids[0] })
  })
  test('the turn is stopped before the words are stored: the parked settle answers dropped', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    const parked = ask({ op: 'settle', steer: 'r1' })
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    expect(await parked).toEqual({ id: 'r2', op: 'settle', outcome: 'dropped' })
    expect(record.rows).toHaveLength(0)
  })
  test('a settle asked after the turn was stopped answers dropped at once', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: true, reason: 'aborted' })
    expect(await ask({ op: 'settle', steer: 'r1' })).toEqual({ id: 'r2', op: 'settle', outcome: 'dropped' })
  })
  test('a row Claude refuses: the words are dropped, not stored, and the settle says so', async ($, on) => {
    const { ask } = seat(on, { appendDenied: 'a policy refuses plugin rows' })
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    const parked = ask({ op: 'settle', steer: 'r1' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(await $.classic.Stop(STOP)).toEqual({})
    await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' })
    expect(await parked).toEqual({ id: 'r2', op: 'settle', outcome: 'dropped' })
  })
  test('two steers parked at once settle each under its own id, in the order they came', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await ask({ op: 'steer', text: 'use tabs', prompt: 'p1' })
    await ask({ op: 'steer', text: 'no semicolons', prompt: 'p1' })
    const second = ask({ op: 'settle', steer: 'r2' })
    const first = ask({ op: 'settle', steer: 'r1' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a' })
    expect(record.rows.map((r) => (r as { data: { text: string } }).data.text)).toEqual(['use tabs', 'no semicolons'])
    expect(record.uuids[0]).not.toBe(record.uuids[1])
    expect(await first).toMatchObject({ op: 'settle', outcome: 'appended', row: record.uuids[0] })
    expect(await second).toMatchObject({ op: 'settle', outcome: 'appended', row: record.uuids[1] })
  })
  test('a steer the mod does not hold answers unknown, never appended', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    expect(await ask({ op: 'settle', steer: 'zzzzzzzzzzzzzzzzzzzzzzzzzz' })).toEqual({ id: 'r1', op: 'settle', outcome: 'unknown' })
  })
})

describe('usage', () => {
  test('reports the window, the tokens over it and the cost', async ($, on) => {
    const { ask } = seat(on, { usage: { context: { tokens: 1234, window: 200000 }, cost: { usd: 0.5 } } })
    await start($)
    expect(await ask({ op: 'usage' })).toEqual({ id: 'r1', op: 'usage', window: 200000, tokens: 1234, usd: 0.5 })
  })
  test('leaves out what Claude has not reported', async ($, on) => {
    const { ask } = seat(on, { usage: { context: { window: 200000 } } })
    await start($)
    expect(await ask({ op: 'usage' })).toEqual({ id: 'r1', op: 'usage', window: 200000 })
  })
})

describe('state', () => {
  test('a session with no main turn reads idle, with its id', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    const answer = await ask({ op: 'state' })
    expect({ ...answer, turns: undefined }).toEqual({ id: 'r1', op: 'state', running: false, turns: undefined, session: 'sdk-session' })
  })
  test('a main turn reads running until it completes, and counts once', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    const before = Number((await ask({ op: 'state' })).turns)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    expect(await ask({ op: 'state' })).toEqual({ id: 'r2', op: 'state', running: true, turns: before + 1, session: 'sdk-session' })
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: false, reason: 'answer' })
    expect(await ask({ op: 'state' })).toEqual({ id: 'r3', op: 'state', running: false, turns: before + 1, session: 'sdk-session' })
  })
  test('a subagent turn neither reads running nor counts', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    const before = Number((await ask({ op: 'state' })).turns)
    await $.turn.start({ text: 'sub', turnId: 's1', agentId: 'agent-1' })
    expect(await ask({ op: 'state' })).toEqual({ id: 'r2', op: 'state', running: false, turns: before, session: 'sdk-session' })
  })
})

describe('policy', () => {
  test('reports the selected preferences, each source\'s rules and hook events, and nothing else', async ($, on) => {
    const { ask } = seat(on, { list: [...LIST, { name: 'rename', description: 'Rename the conversation', source: 'builtin' }], settings: {
      merged: { autoMemoryEnabled: false, showTurnDuration: true, autoUpdatesChannel: 'stable', env: { SECRET: 'private-value' }, apiKeyHelper: '/private/helper' },
      sources: {
        user: { permissions: { allow: ['Bash(sleep 8)'], deny: ['Read(./private)'] }, hooks: { PreCompact: [{ hooks: [{ type: 'command', command: 'printf private' }] }] } },
        local: { permissions: { ask: ['WebFetch'] } },
        policy: { permissions: { deny: ['Bash(managed)'] } },
      },
    } })
    await start($)
    expect(await ask({ op: 'policy' })).toEqual({
      id: 'r1', op: 'policy', session: 'sdk-session', renamable: true,
      effective: { autoMemoryEnabled: false, showTurnDuration: true, autoUpdatesChannel: 'stable' },
      rules: [
        { behavior: 'allow', rule: 'Bash(sleep 8)', source: 'userSettings' },
        { behavior: 'deny', rule: 'Read(./private)', source: 'userSettings' },
        { behavior: 'ask', rule: 'WebFetch', source: 'localSettings' },
      ],
      hooks: [{ event: 'PreCompact', source: 'userSettings' }],
    })
  })
  test('a session with no settings answers empty lists', async ($, on) => {
    const { ask } = seat(on)
    await start($)
    expect(await ask({ op: 'policy' })).toEqual({ id: 'r1', op: 'policy', effective: {}, rules: [], hooks: [], session: 'sdk-session' })
  })
  test('on 2.1.333 or later it adds the engine\'s mode, MCP servers and plugins, each cut to name, scope and state', async ($, on) => {
    const { ask } = seat(on, { version: '2.1.346', engine: {
      mode: 'plan',
      servers: [{ name: 'cotal', scope: 'dynamic', state: 'connected', config: { command: '/private/bin' } }, { name: 'docs', scope: 'user', state: 'needs-auth' }, { name: 'odd', scope: 'user', state: 'weird' }],
      plugins: [{ name: 'cotal', scope: 'session', state: 'enabled' }, { name: 'off', scope: 'user', state: 'disabled' }],
    } })
    await start($)
    expect(await ask({ op: 'policy' })).toEqual({
      id: 'r1', op: 'policy', effective: {}, rules: [], hooks: [], session: 'sdk-session', rewind: true, mode: 'plan',
      servers: [{ name: 'cotal', scope: 'dynamic', state: 'connected' }, { name: 'docs', scope: 'user', state: 'needs-auth' }],
      plugins: [{ name: 'cotal', scope: 'session', state: 'enabled' }, { name: 'off', scope: 'user', state: 'disabled' }],
    })
  })
  test('a skill of a plugin whose name is loaded twice is marked, and no plugin is named for it', async ($, on) => {
    const from = (name: string, plugin: string) => ({ name: `${plugin}:${name}`, source: 'plugin', plugin }) as Entry
    const { ask } = seat(on, { version: '2.1.358', list: [from('one', 'chosen'), from('two', 'twice'), from('three', 'own')], engine: {
      plugins: [{ name: 'chosen', scope: 'session', state: 'enabled' }, { name: 'twice', scope: 'session', state: 'enabled' }, { name: 'twice', scope: 'user', state: 'enabled' }, { name: 'own', scope: 'user', state: 'enabled' }],
    } })
    await start($)
    expect((await ask({ op: 'skills' })).skills).toEqual([
      { name: 'chosen:one', source: 'plugin', plugin: 'chosen' }, { name: 'twice:two', source: 'plugin', ambiguous: true }, { name: 'own:three', source: 'plugin' },
    ])
  })
  test('a server list that kept every engine row says it is complete', async ($, on) => {
    const full = seat(on, { version: '2.1.346', engine: { servers: [{ name: 'docs', scope: 'user', state: 'connected' }] } })
    await start($)
    expect((await full.ask({ op: 'policy' })).serversComplete).toBe(true)
  })
  test('a server list with a dropped row does not say it is complete', async ($, on) => {
    const cut = seat(on, { version: '2.1.346', engine: { servers: [{ name: 'docs', scope: 'user', state: 'connected' }, { name: 'odd', scope: 'user', state: 'weird' }] } })
    await start($)
    expect((await cut.ask({ op: 'policy' })).serversComplete).toBeUndefined()
  })
  test('an engine that serves no lists leaves them out', async ($, on) => {
    const { ask } = seat(on, { version: '2.1.346', engine: { mode: 'default' } })
    await start($)
    expect(await ask({ op: 'policy' })).toEqual({ id: 'r1', op: 'policy', effective: {}, rules: [], hooks: [], session: 'sdk-session', rewind: true, mode: 'default' })
  })
  test('more rules than an answer carries is an error, never a cut list', async ($, on) => {
    const many = Array.from({ length: 513 }, (_, i) => `Bash(x${i})`)
    const { ask } = seat(on, { settings: { sources: { user: { permissions: { allow: many } } } } })
    await start($)
    expect(await ask({ op: 'policy' })).toEqual({ id: 'r1', op: 'error', reason: 'the session holds more rules or hooks than a policy answer carries' })
  })
})

describe('rename', () => {
  const RENAME: Entry = { name: 'rename', description: 'Rename the conversation', source: 'builtin' }
  test('runs Claude Code\'s own /rename with the title and answers the session it ran in', async ($, on) => {
    const { ask, record } = seat(on, { list: [...LIST, RENAME] })
    await start($)
    expect(await ask({ op: 'rename', title: 'Release notes' })).toEqual({ id: 'r1', op: 'rename', outcome: 'started', session: 'sdk-session' })
    expect(record.runs).toEqual([['rename', 'Release notes']])
  })
  test('a title that is a command or a URL is refused unrun', async ($, on) => {
    const { ask, record } = seat(on, { list: [...LIST, RENAME] })
    await start($)
    for (const title of ['/clear', 'see https://example.com']) {
      expect(await ask({ op: 'rename', title })).toMatchObject({ op: 'rename', outcome: 'refused', reason: 'a session title is plain words, not a command or a URL' })
    }
    expect(record.runs).toHaveLength(0)
  })
  test('a session whose command list has no /rename refuses it, and its policy is not renamable', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    expect(await ask({ op: 'rename', title: 'Release notes' })).toEqual({ id: 'r1', op: 'rename', outcome: 'refused', reason: 'Claude Code offers no /rename in this session' })
    expect(await ask({ op: 'policy' })).toEqual({ id: 'r2', op: 'policy', effective: {}, rules: [], hooks: [], session: 'sdk-session' })
    expect(record.runs).toHaveLength(0)
  })
})

describe('rewind', () => {
  // A read by id carries each row's `handle`, and `$.session.load` binds only rows that carry theirs
  // (SessionMessage.handle, SessionLoadInput): rows without one are refused before any hook runs.
  const user = (text: string, handle: string): SessionMessage => ({ role: 'user', text, toolUses: [], handle })
  const reply = (text: string, handle: string): SessionMessage => ({ role: 'assistant', text, toolUses: [], handle })
  const convo = [user('first', 'h0'), reply('one', 'h1'), user('second', 'h2'), reply('two', 'h3'), user('third', 'h4'), reply('three', 'h5')]
  test('lists every prompt after the first as a point, with a digest and no text', async ($, on) => {
    const { ask } = seat(on, { messages: () => convo })
    await start($)
    const answer = await ask({ op: 'checkpoints' }) as { points: { index: number; digest: string }[] }
    expect(answer.points.map((p) => p.index)).toEqual([2, 4])
    expect(JSON.stringify(answer).includes('second')).toBe(false)
  })
  test('a preview checks the point and loads nothing; a restore asks to load the rows before it', async ($, on) => {
    const { ask, record } = seat(on, { messages: () => convo })
    await start($)
    const { points } = await ask({ op: 'checkpoints' }) as { points: { index: number; digest: string }[] }
    const point = points[1]!
    expect(await ask({ op: 'rewind', ...point, preview: true })).toEqual({ id: 'r2', op: 'rewind', outcome: 'restorable' })
    expect(record.loads).toHaveLength(0)
    // The kit cannot bind a session (see the session.load stand-in), so the mod answers the refusal it
    // got; what it asked to load is checked below.
    expect(await ask({ op: 'rewind', ...point, preview: false })).toEqual({ id: 'r3', op: 'rewind', outcome: 'refused', reason: 'the test kit binds no session' })
    // The engine pins `e` and shows a kept row's `role` and `handle` alone (SessionLoadInput).
    const loads = record.loads as { id?: string; messages?: { role: string; handle?: string }[] }[]
    expect(loads.map((l) => [l.id, l.messages?.map((m) => [m.role, m.handle])])).toEqual([
      ['sdk-session', [['user', 'h0'], ['assistant', 'h1'], ['user', 'h2'], ['assistant', 'h3']]],
    ])
  })
  test('a later turn invalidates a preview without loading the earlier rows', async ($, on) => {
    let rows = convo
    const { ask, record } = seat(on, { messages: () => rows })
    await start($)
    const list = async () => (await ask({ op: 'checkpoints' }) as { points: { index: number; digest: string }[] }).points
    const point = (await list())[0]!
    expect(await ask({ op: 'rewind', ...point, preview: true })).toEqual({ id: 'r2', op: 'rewind', outcome: 'restorable' })
    rows = [...convo, user('fourth', 'h6'), reply('four', 'h7')]
    expect((await ask({ op: 'rewind', ...point, preview: false })).outcome).toBe('refused')
    expect(record.loads).toHaveLength(0)
    const fresh = (await list())[0]!
    expect(fresh.digest === point.digest).toBe(false)
    expect((await ask({ op: 'rewind', ...fresh, preview: true })).outcome).toBe('restorable')
  })
  test('a replacement reply invalidates a preview even at the same length', async ($, on) => {
    let rows = convo
    const { ask, record } = seat(on, { messages: () => rows })
    await start($)
    const { points } = await ask({ op: 'checkpoints' }) as { points: { index: number; digest: string }[] }
    const point = points[0]!
    expect((await ask({ op: 'rewind', ...point, preview: true })).outcome).toBe('restorable')
    rows = [...convo.slice(0, -1), reply('three', 'replacement')]
    expect((await ask({ op: 'rewind', ...point, preview: false })).outcome).toBe('refused')
    expect(record.loads).toHaveLength(0)
  })
  test('a point whose prompt changed is refused unloaded', async ($, on) => {
    const { ask, record } = seat(on, { messages: () => convo })
    await start($)
    expect(await ask({ op: 'rewind', index: 2, digest: '00000000', preview: false })).toEqual({ id: 'r1', op: 'rewind', outcome: 'refused', reason: 'the conversation changed; refresh the checkpoints and preview again' })
    expect(record.loads).toHaveLength(0)
  })
  test('a hook that keeps the conversation is refused with its reason', async ($, on) => {
    const { ask } = seat(on, { messages: () => convo, loadSkip: 'on hold' })
    await start($)
    const { points } = await ask({ op: 'checkpoints' }) as { points: { index: number; digest: string }[] }
    expect(await ask({ op: 'rewind', ...points[0]!, preview: false })).toEqual({ id: 'r2', op: 'rewind', outcome: 'refused', reason: 'on hold' })
  })
})

describe('model', () => {
  test('an effort-only switch leaves the native model of each request alone', async ($, on) => {
    let session = 'sdk-session'
    const { ask, record } = seat(on, { session: () => session, model: 'sonnet' })
    await start($)
    await step($, 't0')
    expect(await ask({ op: 'model', effort: 'medium' })).toEqual({ id: 'r1', op: 'model', model: 'sonnet', effort: 'medium' })
    await step($, 't0')
    await step($, 't0', 'a1')
    session = 'another-session'
    await step($, 't2')
    expect(record.steps).toEqual([
      ['t0', 'main', 'claude-opus-5-5', 'high'], ['t0', 'main', 'claude-opus-5-5', 'medium'],
      ['t0', 'a1', 'claude-opus-5-5', 'high'], ['t2', 'main', 'claude-opus-5-5', 'high'],
    ])
  })
  for (const command of ['model', 'effort']) {
    test(`a local /${command} clears an effort-only override`, async ($, on) => {
      const { ask, record } = seat(on, { model: 'sonnet' })
      await start($)
      await ask({ op: 'model', effort: 'medium' })
      await step($, 't1')
      await $.command.run({ command, args: command === 'model' ? 'sonnet' : 'high', origin: { kind: 'composer' }, presentation: PRESENTATION })
      await step($, 't1')
      expect(record.steps).toEqual([['t1', 'main', 'claude-opus-5-5', 'medium'], ['t1', 'main', 'claude-opus-5-5', 'high']])
    })
  }
  test('a switch applies at the next main request, including in the turn already running', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await step($, 't1')
    expect(await ask({ op: 'model', model: 'haiku', effort: 'low' })).toEqual({ id: 'r1', op: 'model', model: 'haiku', effort: 'low' })
    await step($, 't1')
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: false, reason: 'answer' })
    await $.turn.start({ text: 'again', turnId: 't2' })
    await step($, 't2')
    await step($, 't2')
    expect(record.steps).toEqual([['t1', 'main', 'claude-opus-5-5', 'high'], ['t1', 'main', 'haiku', 'low'], ['t2', 'main', 'haiku', 'low'], ['t2', 'main', 'haiku', 'low']])
  })
  test('a fresh mod reads a saved switch only for its own session', async ($, on) => {
    let session = 'sdk-session'
    const { record } = seat(on, { session: () => session, modelState: { session, model: 'haiku', effort: 'low' } })
    await start($)
    await $.turn.start({ text: 'first', turnId: 't1' })
    await step($, 't1')
    session = 'another-session'
    await $.turn.start({ text: 'second', turnId: 't2' })
    await step($, 't2')
    expect(record.steps).toEqual([['t1', 'main', 'haiku', 'low'], ['t2', 'main', 'claude-opus-5-5', 'high']])
  })
  test('a model switch whose saved state write refuses leaves the previous selection in force', async ($, on) => {
    const { ask, record } = seat(on, { modelState: { session: 'sdk-session', model: 'haiku', effort: 'low' }, refuseModelState: true })
    await start($)
    expect(await ask({ op: 'model', model: 'sonnet' })).toMatchObject({ op: 'error' })
    await $.turn.start({ text: 'first', turnId: 't1' })
    await step($, 't1')
    expect(record.steps).toEqual([['t1', 'main', 'haiku', 'low']])
  })
  test('a subagent\'s steps keep the model Claude picks', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await ask({ op: 'model', model: 'haiku' })
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'a1' })
    await step($, 't2', 'a1')
    await step($, 't1')
    expect(record.steps).toEqual([['t2', 'a1', 'claude-opus-5-5', 'high'], ['t1', 'main', 'haiku', 'high']])
  })
  test('an effort alone keeps the model in force, and a model alone drops a switched effort', async ($, on) => {
    const { ask, record } = seat(on, { model: 'sonnet' })
    await start($)
    expect(await ask({ op: 'model', effort: 'low' })).toEqual({ id: 'r1', op: 'model', model: 'sonnet', effort: 'low' })
    expect(await ask({ op: 'model', model: 'haiku', effort: 'max' })).toEqual({ id: 'r2', op: 'model', model: 'haiku', effort: 'max' })
    expect(await ask({ op: 'model', effort: 'medium' })).toEqual({ id: 'r3', op: 'model', model: 'haiku', effort: 'medium' })
    await step($, 't1')
    expect(await ask({ op: 'model', model: 'opus' })).toEqual({ id: 'r4', op: 'model', model: 'opus' })
    await step($, 't1')
    expect(record.steps).toEqual([['t1', 'main', 'haiku', 'medium'], ['t1', 'main', 'opus', 'high']])
  })
  test('a /model run at the seat ends the switch from the next turn', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await ask({ op: 'model', model: 'haiku', effort: 'low' })
    await $.command.run({ command: 'model', args: 'sonnet', origin: { kind: 'composer' }, presentation: PRESENTATION })
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await step($, 't1')
    expect(record.steps).toEqual([['t1', 'main', 'claude-opus-5-5', 'high']])
  })
  test('an /effort run at the seat ends the switched effort and keeps the switched model', async ($, on) => {
    const { ask, record } = seat(on)
    await start($)
    await ask({ op: 'model', model: 'haiku', effort: 'low' })
    await $.command.run({ command: 'effort', args: 'max', origin: { kind: 'composer' }, presentation: PRESENTATION })
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await step($, 't1')
    expect(record.steps).toEqual([['t1', 'main', 'haiku', 'high']])
  })
})

describe('reader and helper', () => {
  test('an interactive session starts its reader before any request', async ($, on) => {
    const clock = mock.clock(on)
    const { record } = seat(on)
    await start($)
    await clock.settle()
    expect(record.reader).toHaveLength(1)
  })
  test('a -p run starts no reader', async ($, on) => {
    const clock = mock.clock(on)
    const { record } = seat(on)
    await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
    await clock.settle()
    expect(record.reader).toHaveLength(0)
  })
  for (const bound of [true, false]) {
    test(`a noninteractive native conversation ${bound ? 'serves one prompt and relays its streamed reply' : 'refuses a foreign binding'}`, async ($, on) => {
      const clock = mock.clock(on)
      const node = '/bundled runtime/cotal-node'
      on('classic.MessageDisplay', () => ({}))
      const { record, ask } = seat(on, { env: {}, node, nativeBinding: bound ? 'sdk-session' : 'other-session' })
      await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
      for (let i = 0; i < 2; i++) await $.tool.call({ tool: 'mcp__cotal__cotal_connect', input: {} })
      await clock.settle()
      expect(record.reader).toHaveLength(bound ? 1 : 0)
      if (bound) {
        expect(await ask({ op: 'prompt', text: 'one native instruction' })).toEqual({ id: 'r1', op: 'prompt', outcome: 'submitted' })
        expect(record.reader[0]?.[0]).toBe(node)
        expect(record.helper[0]?.[0]).toBe(node)
        expect(record.prompts).toHaveLength(1)
        const streamed = ask({ op: 'stream' })
        await clock.settle()
        await $.classic.MessageDisplay({ session_id: 'other-session', transcript_path: '/work/other-session.jsonl', turn_id: 't', prompt_id: 'p', message_id: 'm', index: 0, final: true, delta: 'foreign' })
        await clock.settle()
        expect(record.helper).toHaveLength(1)
        await $.classic.MessageDisplay({ session_id: 'sdk-session', transcript_path: '/work/sdk-session.jsonl', turn_id: 't', prompt_id: 'p', message_id: 'm', index: 0, final: true, delta: 'reply' })
        expect(await streamed).toEqual({ id: 'r2', op: 'deltas', deltas: [{ session: 'sdk-session', transcript: '/work/sdk-session.jsonl', key: 'stream:p:1', text: 'reply' }] })
        expect(record.helper[1]).toEqual([node, record.reader[0]![1], 'answer', ROUTE])
      }
    })
  }
  test('a reader that fails leaves nothing unhandled', async ($, on) => {
    const clock = mock.clock(on)
    const { record } = seat(on, { readerFails: true })
    await start($)
    await clock.settle()
    expect(record.reader).toHaveLength(1)
  })
  for (const [kind, env] of [['a managed seat', { COTAL_NAME: 'seat-a' }], ['a personal session', {}]] as const) {
    test(`serves ${kind}`, async ($, on) => {
      const { ask, record } = seat(on, { env })
      await start($)
      await ask({ op: 'list' })
      const script = record.reader[0]?.[1] ?? ''
      expect(script.endsWith('/dist/command-reader.cjs')).toBe(true)
      expect(record.reader).toEqual([['node', script, 'read', '--claude', '2.1.330']])
      expect(record.helper).toEqual([['node', script, 'answer', ROUTE]])
    })
  }
})

describe('a lost command reader', () => {
  const looks = async (clock: ReturnType<typeof mock.clock>, count: number) => {
    for (let i = 0; i < count; i++) {
      await clock.advance(5_000)
      await clock.settle()
    }
  }
  test('is started again at the second look that finds it gone, and serves', async ($, on) => {
    const clock = mock.clock(on)
    const { record, ask, endReader } = seat(on)
    await start($)
    await looks(clock, 3)
    expect(record.reader).toHaveLength(1)
    endReader()
    await looks(clock, 1)
    expect(record.reader).toHaveLength(1)
    await looks(clock, 1)
    expect(record.reader).toHaveLength(2)
    expect(record.reader[1]).toEqual(record.reader[0])
    expect(record.logs).toHaveLength(1)
    expect((await ask({ op: 'list' })).op).toBe('list')
    await looks(clock, 20)
    expect(record.reader).toHaveLength(2)
    expect(record.runs).toEqual([])
  })
  test('that cannot start is tried again after 20 s, 65 s and 5 min', async ($, on) => {
    const clock = mock.clock(on)
    const { record } = seat(on, { readerFails: true })
    await start($)
    await looks(clock, 2)
    expect(record.reader).toHaveLength(2)
    for (const [wait, starts] of [[4, 3], [13, 4], [61, 5]] as const) {
      await looks(clock, wait - 1)
      expect(record.reader).toHaveLength(starts - 1)
      await looks(clock, 1)
      expect(record.reader).toHaveLength(starts)
    }
  })
})

describe('a lost Cotal server', () => {
  const engine = (state: string) => ({ servers: [{ name: 'docs', scope: 'user', state: 'failed' }, { name: 'cotal', scope: 'dynamic', state }] })
  const RECONNECT = ['mcp', 'reconnect cotal']
  // One look at the server every five seconds.
  const looks = async (clock: ReturnType<typeof mock.clock>, count: number) => {
    for (let i = 0; i < count; i++) {
      await clock.advance(5_000)
      await clock.settle()
    }
  }
  const watched = async ($: Engine, on: On, first: string, more: Options = {}) => {
    const clock = mock.clock(on)
    const options: Options = { engine: engine(first), ...more }
    const { record } = seat(on, options)
    await start($)
    await clock.settle()
    await looks(clock, 1)
    return { record, look: (count: number) => looks(clock, count), becomes: (state: string) => { options.engine!.servers = engine(state).servers }, lists: (servers: unknown) => { options.engine!.servers = servers } }
  }
  test('is connected again at the second look that finds it failed', async ($, on) => {
    const { record, look, becomes } = await watched($, on, 'connected')
    becomes('failed')
    await look(1)
    expect(record.runs).toEqual([])
    await look(1)
    expect(record.runs).toEqual([RECONNECT])
    expect(record.logs).toHaveLength(1)
    becomes('connected')
    await look(20)
    expect(record.runs).toEqual([RECONNECT])
  })
  test('that stays lost is tried again after 20 s, 65 s and 5 min', async ($, on) => {
    const { record, look, becomes } = await watched($, on, 'connected')
    becomes('failed')
    await look(2)
    for (const [wait, tries] of [[4, 2], [13, 3], [61, 4]] as const) {
      await look(wait - 1)
      expect(record.runs).toHaveLength(tries - 1)
      await look(1)
      expect(record.runs).toHaveLength(tries)
    }
  })
  test('that ends again soon waits longer, and after five steady minutes it does not', async ($, on) => {
    const { record, look, becomes } = await watched($, on, 'connected')
    becomes('failed')
    await look(2)
    becomes('connected')
    await look(59)
    becomes('failed')
    await look(3)
    expect(record.runs).toHaveLength(1)
    await look(1)
    expect(record.runs).toHaveLength(2)
    becomes('connected')
    await look(60)
    becomes('failed')
    await look(2)
    expect(record.runs).toHaveLength(3)
  })
  for (const state of ['disabled', 'needs-auth', 'pending']) {
    test(`that reads ${state} is left as it is`, async ($, on) => {
      const { record, look, becomes } = await watched($, on, 'connected')
      becomes(state)
      await look(20)
      expect(record.runs).toEqual([])
    })
  }
  test('that never connected is left as it is', async ($, on) => {
    const { record, look } = await watched($, on, 'failed')
    await look(20)
    expect(record.runs).toEqual([])
  })
  const RETURNED = {
    hook_event_name: 'SessionStart', source: 'resume', session_id: 'sdk-session', transcript_path: '/work/session.jsonl',
    cwd: '/work', model: 'claude-opus-5-5', cotal_returned: true,
  }
  test('that comes back is told the session once', async ($, on) => {
    const { record, look, becomes } = await watched($, on, 'connected', { messages: TRANSCRIPT })
    await look(3)
    expect(record.told).toEqual([])
    becomes('failed')
    await look(2)
    becomes('connected')
    await look(1)
    expect(record.told).toEqual([RETURNED])
    await look(20)
    expect(record.told).toHaveLength(1)
  })
  test('that took no event is told again, and a session with no message yet starts new', async ($, on) => {
    let reply = ''
    const { record, look, becomes } = await watched($, on, 'connected', { relayed: () => reply })
    becomes('failed')
    await look(1)
    becomes('connected')
    await look(1)
    expect(record.told).toHaveLength(1)
    for (const [wait, told] of [[2, 2], [4, 3], [13, 4]] as const) {
      await look(wait - 1)
      expect(record.told).toHaveLength(told - 1)
      if (told === 4) reply = '{}\n'
      await look(1)
      expect(record.told).toHaveLength(told)
    }
    await look(70)
    expect(record.told).toHaveLength(4)
    expect(record.told[0]).toEqual({ ...RETURNED, source: 'startup' })
  })
  test('that the list does not name for a while is neither told again nor connected again', async ($, on) => {
    const { record, look, lists } = await watched($, on, 'connected', { messages: TRANSCRIPT })
    for (const servers of [undefined, [], [{ name: 'docs', scope: 'user', state: 'connected' }]]) {
      lists(servers)
      await look(3)
      lists(engine('connected').servers)
      await look(3)
    }
    expect(record.told).toEqual([])
    expect(record.runs).toEqual([])
  })
  test('that comes back during a turn is told after it, or in the next one', async ($, on) => {
    const { record, look, becomes } = await watched($, on, 'connected', { messages: TRANSCRIPT })
    const ends = (turnId: string) => $.turn.complete({ turnId, answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' })
    await $.turn.start({ text: 'hi', turnId: 't1' })
    becomes('failed')
    await look(2)
    becomes('connected')
    await look(3)
    expect(record.told).toEqual([])
    await ends('t1')
    await look(1)
    expect(record.told).toHaveLength(1)
    await $.turn.start({ text: 'hi', turnId: 't2' })
    becomes('failed')
    await look(1)
    becomes('connected')
    await look(1)
    await ends('t2')
    await $.turn.start({ text: 'hi', turnId: 't3' })
    expect(record.told).toHaveLength(1)
    await look(1)
    expect(record.told).toHaveLength(2)
    await ends('t3')
  })
  test('of a session Cotal did not launch is left as it is', async ($, on) => {
    // Nothing is on the clock here, and each step of it then takes a real second: two steps, not one per look.
    const clock = mock.clock(on)
    const options: Options = { env: {}, engine: engine('connected') }
    const { record, endReader } = seat(on, options)
    await start($)
    await clock.advance(10_000)
    options.engine!.servers = engine('failed').servers
    endReader()
    await clock.advance(100_000)
    expect(record.runs).toEqual([])
    expect(record.reader).toHaveLength(1)
  })
})
