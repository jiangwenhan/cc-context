// recorder.ts driven with a fake engine: the plugin under test is the whole mod, whose wiring is
// the integrator's, so these tests hand the helpers a `$` of their own (state cells in memory) and
// raise the events as the engine would, the streaming one through a real async generator.

import { expect, test } from 'claude-code/testing'

import type { Ledger } from './schema'
import {
  ensureLedger,
  flush,
  onAppend,
  onCompact,
  onTurnComplete,
  onTurnStart,
  recordStep,
  recordToolCall,
  resetRecorder,
} from './recorder'

type Cell = { value: unknown; version: number }

function fakeEngine(opts: { sessionId?: string; now?: number } = {}) {
  const cells = new Map<string, Cell>()
  const now = opts.now ?? 1_000_000
  const logs: string[] = []
  const engine = {
    state: {
      get: async (ref: { key: string }) => cells.get(ref.key) ?? { value: undefined, version: 0 },
      set: async (ref: { key: string }, value: unknown, o?: { ifVersion?: number }) => {
        const cur = cells.get(ref.key)?.version ?? 0
        if (o?.ifVersion !== undefined && o.ifVersion !== cur) return { isSet: false, version: cur }
        cells.set(ref.key, { value, version: cur + 1 })
        return { isSet: true, version: cur + 1 }
      },
    },
    session: {
      id: async () => opts.sessionId ?? 's1',
      cwd: async () => '/work',
      usage: async () => ({ startedAt: 500, context: { window: 200_000 }, rateLimits: {} }),
    },
    clock: { now: async () => now },
    ui: { log: (text: string) => void logs.push(text) },
  }
  const ledger = (): Ledger => {
    const stored = cells.get('ledger')?.value as { shape?: string; value?: Ledger } | undefined
    if (stored?.value === undefined) throw new Error('no ledger written')
    return stored.value
  }
  return { $: engine as never, ledger, logs }
}

const USAGE = { input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 9000, cache_creation_input_tokens: 990, model: 'claude-x' }

type Chunk = Record<string, unknown> & { kind: string }

// A next(e) as the engine hands a streaming hook: the chunks, the result as the return value
function streamOf(chunks: readonly Chunk[], result: Record<string, unknown>, failAt = -1) {
  async function* gen() {
    for (let i = 0; i < chunks.length; i++) {
      if (i === failAt) throw new Error('stream broke')
      yield chunks[i]
    }
    return result
  }
  const g = gen() as AsyncGenerator<Chunk, Record<string, unknown>> & { result?: Promise<unknown> }
  return g
}

async function runStep(fx: ReturnType<typeof fakeEngine>, e: Record<string, unknown>, chunks: readonly Chunk[], result: Record<string, unknown>) {
  const next = () => streamOf(chunks, result)
  const gen = recordStep(fx.$, e as never, next as never)
  const out: unknown[] = []
  let item = await gen.next()
  while (item.done !== true) {
    out.push(item.value)
    item = await gen.next()
  }
  return { out, result: item.value }
}

function appendRow(row: Record<string, unknown>): never {
  return { uuid: 'u', origin: { kind: 'engine' }, ...row } as never
}

const STEP_CHUNKS: Chunk[] = [
  { kind: 'engine', ref: 1 },
  { kind: 'thinking', index: 0, text: '' },
  { kind: 'text', index: 1, text: 'Hello ' },
  { kind: 'text', index: 1, text: 'world' },
  { kind: 'tool', index: 2, id: 'toolu_1', name: 'Read' },
  { kind: 'input', index: 2, json: '{"file_path":"/work/a.ts"}' },
  { kind: 'stop', stopReason: 'tool_use', usage: USAGE },
]
const STEP_RESULT = { turnId: 't1', index: 0, answer: 'Hello world', toolUses: [{ name: 'Read', input: { file_path: '/work/a.ts' } }], stopReason: 'tool_use', usage: USAGE }

test('a step passes every chunk unchanged, returns the result and lands in the ledger', async () => {
  resetRecorder()
  const fx = fakeEngine()
  await ensureLedger(fx.$)
  onTurnStart(fx.$, { text: 'fix the bug please', turnId: 't1' } as never)
  onAppend(fx.$, appendRow({ door: 'prompt', origin: { kind: 'composer' }, message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'fix the bug please' }] } }))
  const { out, result } = await runStep(fx, { turnId: 't1', index: 0, model: 'claude-x', messageCount: 1 }, STEP_CHUNKS, STEP_RESULT)
  expect(out).toEqual(STEP_CHUNKS)
  expect(result).toEqual(STEP_RESULT)
  await flush(fx.$)
  const l = fx.ledger()
  expect(l.turns).toBe(1)
  expect(l.humanInputs).toBe(1)
  expect(l.prompts[0]?.text).toBe('fix the bug please')
  expect(l.steps).toHaveLength(1)
  const s = l.steps[0]
  expect(s?.id).toBe('t1:0')
  expect(s?.prompt).toBe(10_000)
  expect(s?.output).toBe(200)
  expect(s?.tools).toEqual(['Read'])
  expect(s?.answerPreview).toBe('Hello world')
  expect(s?.source).toBe('live')
  // the composition snapshot is anchored to the actual prompt
  const sum = Object.values(s?.parts ?? {}).reduce((a, b) => a + b, 0)
  expect(sum).toBe(10_000)
  expect(l.totals.cacheRead).toBe(9000)
  expect(l.answers).toBe(1)
  expect(l.spans.some(sp => sp.kind === 'ttft')).toBe(true)
})

test('a failure inside recording never breaks the stream', async () => {
  resetRecorder()
  const fx = fakeEngine()
  // chunks of shapes the recorder does not expect, and a result with no usage
  const odd: Chunk[] = [{ kind: 'text', index: 0, text: undefined as unknown as string }, { kind: 'mystery' }]
  const weird = { turnId: 't9', index: 3, answer: 'x', toolUses: null, stopReason: 'end_turn', usage: null }
  const { out, result } = await runStep(fx, { turnId: 't9', index: 3, model: 'm', messageCount: 1 }, odd, weird)
  expect(out).toEqual(odd)
  expect(result).toEqual(weird)
  await flush(fx.$)
})

test('a broken stream beneath propagates as it was, with no step recorded', async () => {
  resetRecorder()
  const fx = fakeEngine()
  await ensureLedger(fx.$)
  const next = () => streamOf(STEP_CHUNKS, STEP_RESULT, 2)
  const gen = recordStep(fx.$, { turnId: 't1', index: 0, model: 'm', messageCount: 1 } as never, next as never)
  const seen: unknown[] = []
  let error: unknown
  try {
    for (let item = await gen.next(); item.done !== true; item = await gen.next()) seen.push(item.value)
  } catch (err) {
    error = err
  }
  expect(seen).toHaveLength(2)
  expect(String(error)).toContain('stream broke')
  await flush(fx.$)
  expect(fx.ledger().steps).toHaveLength(0)
})

test('subagent steps count on the agent, not in the main trend', async () => {
  resetRecorder()
  const fx = fakeEngine()
  await ensureLedger(fx.$)
  const e = { turnId: 'ta', index: 0, model: 'claude-x', messageCount: 3, agentId: 'agent-7' }
  await runStep(fx, e, STEP_CHUNKS, STEP_RESULT)
  await runStep(fx, { ...e, index: 1 }, STEP_CHUNKS, STEP_RESULT)
  await flush(fx.$)
  const l = fx.ledger()
  expect(l.steps).toHaveLength(0)
  expect(l.totals.output).toBe(0)
  expect(l.agents['agent-7']?.steps).toBe(2)
  expect(l.agents['agent-7']?.prompt).toBe(20_000)
  expect(l.agents['agent-7']?.lastPrompt).toBe(10_000)
  onTurnComplete(fx.$, { agentId: 'agent-7', reason: 'answer', durationMs: 5000, turnId: 'ta', answer: '', isAborted: false } as never)
  await flush(fx.$)
  expect(fx.ledger().agents['agent-7']?.status).toBe('completed')
})

test('a model change between steps is a switch event', async () => {
  resetRecorder()
  const fx = fakeEngine()
  await ensureLedger(fx.$)
  await runStep(fx, { turnId: 't1', index: 0, model: 'a', messageCount: 1 }, [], { ...STEP_RESULT, usage: { ...USAGE, model: 'model-a' } })
  await runStep(fx, { turnId: 't1', index: 1, model: 'b', messageCount: 2 }, [], { ...STEP_RESULT, usage: { ...USAGE, model: 'model-b' } })
  await flush(fx.$)
  const sw = fx.ledger().events.find(ev => ev.kind === 'switch')
  expect(sw?.label).toBe('模型切换 model-a → model-b')
})

test('a tool call returns next’s result unchanged and records file ops, commands, skills, agents', async () => {
  resetRecorder()
  const fx = fakeEngine()
  await ensureLedger(fx.$)
  const answers: Record<string, unknown> = {
    toolu_r: { ref: 1, result: {}, text: '1\tline' },
    toolu_b: { ref: 2, result: {}, text: 'Exit code 2\nboom', isError: true },
    toolu_s: { ref: 3, result: {}, text: 'Launching skill' },
    toolu_q: { ref: 4, result: {}, text: 'answered' },
    toolu_a: { ref: 5, result: { status: 'completed', agentId: 'sub-1', agentType: 'Explore' }, text: 'done' },
    toolu_d: { deny: 'not allowed' },
  }
  let calls = 0
  const next = async (e: { tool_use_id: string }) => {
    calls++
    // durations are measured on performance.now(): spend a few real milliseconds
    const until = performance.now() + 3
    while (performance.now() < until) {}
    return answers[e.tool_use_id]
  }
  const call = (e: Record<string, unknown>) => recordToolCall(fx.$, e as never, next as never)
  expect(await call({ tool: 'Read', tool_use_id: 'toolu_r', file_path: '/work/src/a.ts' })).toBe(answers.toolu_r)
  expect(await call({ tool: 'Bash', tool_use_id: 'toolu_b', command: 'npm test', description: 'Run tests' })).toBe(answers.toolu_b)
  expect(await call({ tool: 'Skill', tool_use_id: 'toolu_s', skill: 'pdf' })).toBe(answers.toolu_s)
  expect(await call({ tool: 'AskUserQuestion', tool_use_id: 'toolu_q', questions: [] })).toBe(answers.toolu_q)
  expect(await call({ tool: 'Agent', tool_use_id: 'toolu_a', description: 'Find usages', prompt: 'p', subagent_type: 'Explore' })).toBe(answers.toolu_a)
  expect(await call({ tool: 'Bash', tool_use_id: 'toolu_d', command: 'rm -rf x' })).toBe(answers.toolu_d)
  expect(calls).toBe(6)
  await flush(fx.$)
  const l = fx.ledger()
  expect(l.toolTally).toEqual({ Read: 1, Bash: 2, Skill: 1, AskUserQuestion: 1, Agent: 1 })
  expect(l.fileOps.map(f => [f.op, f.path])).toEqual([['read', '/work/src/a.ts']])
  expect(l.commands).toHaveLength(2)
  expect(l.commands[0]).toMatchObject({ toolUseId: 'toolu_b', status: 'failed', exitCode: 2, program: 'npm' })
  expect(l.commands[0]?.durationMs ?? 0).toBeGreaterThanOrEqual(2)
  expect(l.commands[1]?.status).toBe('denied')
  expect(l.skillLoads).toEqual(['pdf'])
  expect(l.humanInputs).toBe(1)
  expect(l.agents['sub-1']).toMatchObject({ type: 'Explore', description: 'Find usages', status: 'completed' })
  expect(l.spans.filter(s => s.kind === 'tool').length).toBeGreaterThan(0)
})

test('a tool call whose recording throws still returns next’s result', async () => {
  resetRecorder()
  const fx = fakeEngine()
  const broken = { ...(fx.$ as object), clock: { now: async () => { throw new Error('no clock') } } }
  const answer = { ref: 1, result: {}, text: 'ok' }
  const got = await recordToolCall(broken as never, { tool: 'Bash', tool_use_id: 'x', command: 'ls' } as never, (async () => answer) as never)
  expect(got).toBe(answer)
})

test('appends feed the running sums; a compaction resets them and records the event', async () => {
  resetRecorder()
  const fx = fakeEngine()
  await ensureLedger(fx.$)
  const big = 'x'.repeat(23_100)
  onAppend(fx.$, appendRow({ door: 'tool-result', origin: { kind: 'tool', tool: 'Read' }, message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: big }] } }))
  onAppend(fx.$, appendRow({ door: 'attachment', message: { type: 'attachment', name: 'instructions', role: 'user', content: [{ type: 'text', text: '<system-reminder>Contents of /work/CLAUDE.md: rules</system-reminder>' }] } }))
  onAppend(fx.$, appendRow({ door: 'attachment', message: { type: 'attachment', name: 'hook_success', content: [] } }))
  // subagent rows never touch the main sums
  onAppend(fx.$, appendRow({ door: 'response', agentId: 'a1', origin: { kind: 'model', model: 'm' }, message: { type: 'assistant', role: 'assistant', content: [{ type: 'text', text: big }] } }))
  await runStep(fx, { turnId: 't1', index: 0, model: 'm', messageCount: 2 }, [], STEP_RESULT)
  await flush(fx.$)
  let l = fx.ledger()
  const before = l.steps[0]
  expect((before?.parts.tool ?? 0) > (before?.parts.assistant ?? 0)).toBe(true)
  expect(before?.inputs).toEqual(['Read', 'CLAUDE.md 等指令文件'])
  const inject = l.events.find(ev => ev.kind === 'inject')
  expect(inject?.label).toBe('注入：CLAUDE.md 等指令文件')
  expect(inject?.detail).toBe('/work/CLAUDE.md')

  onAppend(fx.$, appendRow({ door: 'compaction', message: { type: 'system', name: 'compact_boundary', content: [{ type: 'text', text: 'Conversation compacted' }] } }))
  onAppend(fx.$, appendRow({ door: 'compaction', message: { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text: 'This session is being continued from a previous conversation.' }] } }))
  onCompact(fx.$, { trigger: 'auto', messages: [] } as never, { messages: [], tokensBefore: 968_000, tokensAfter: 21_000 } as never)
  onCompact(fx.$, { trigger: 'precompute', messages: [] } as never, { messages: [], tokensBefore: 1, tokensAfter: 0 } as never)
  await runStep(fx, { turnId: 't2', index: 0, model: 'm', messageCount: 2 }, [], STEP_RESULT)
  await flush(fx.$)
  l = fx.ledger()
  const compacts = l.events.filter(ev => ev.kind === 'compact')
  expect(compacts).toHaveLength(1)
  expect(compacts[0]?.label).toBe('上下文已压缩（96.8 万 → 2.1 万）')
  expect(compacts[0]?.tokens).toBe(-947_000)
  const after = l.steps[1]
  // the tool result was compacted away: the new snapshot is the summary alone
  expect(after?.parts.tool).toBe(0)
  expect((after?.parts.inject ?? 0) > 0).toBe(true)
})

test('ensureLedger starts afresh for another session', async () => {
  resetRecorder()
  const a = fakeEngine({ sessionId: 'one' })
  await ensureLedger(a.$)
  onTurnStart(a.$, { text: 'hi', turnId: 't' } as never)
  await flush(a.$)
  expect(a.ledger().turns).toBe(1)
  const id = { value: 'two' }
  const b = { ...(a.$ as object), session: { ...(a.$ as { session: object }).session, id: async () => id.value } }
  const fresh = await ensureLedger(b as never)
  expect(fresh.sessionId).toBe('two')
  expect(fresh.turns).toBe(0)
  expect(fresh.cwd).toBe('/work')
})
