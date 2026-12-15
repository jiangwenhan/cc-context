import { describe, expect, test } from 'claude-code/testing'

import { SESSION_JSONL } from '../fixtures/session'
import { emptyLedger, emptyParts } from './schema'
import type { Ledger, Step } from './schema'
import { mergeLedgers, parseTranscript, systemBlocksFromTranscript, toolSchemasFromTranscript } from './backfill'

const T0 = Date.parse('2026-10-30T08:00:00.000Z')
const at = (sec: number) => T0 + sec * 1000

function sum(parts: Record<string, number>): number {
  return Object.values(parts).reduce((a, b) => a + b, 0)
}

describe('parseTranscript on the fixture', () => {
  const l = parseTranscript(SESSION_JSONL, {})

  test('one step per response: duplicate block rows, synthetic and sidechain rows skipped', () => {
    expect(l.steps.map(s => s.id)).toEqual(['req-1', 'req-2', 'req-3', 'req-4', 'req-5', 'req-6', 'req-7', 'req-8', 'req-9'])
    expect(l.steps.map(s => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(l.steps.map(s => s.turn)).toEqual([1, 1, 1, 1, 1, 1, 2, 2, 2])
    expect(l.droppedSteps).toBe(0)
    expect(l.steps.every(s => s.source === 'backfill')).toBe(true)
  })

  test('session fields: id, cwd, last title, start, prompts', () => {
    expect(l.sessionId).toBe('fx-0000-session')
    expect(l.cwd).toBe('/Users/demo/proj')
    expect(l.title).toBe('改用 pnpm 并写发布说明')
    expect(l.startedAt).toBe(at(0))
    expect(l.updatedAt).toBe(at(334))
    expect(l.turns).toBe(2)
    expect(l.prompts.map(p => [p.turn, p.at])).toEqual([[1, at(0)], [2, at(300)]])
    expect(l.prompts[0]?.text).toBe('把 README 里的安装步骤改成 pnpm，并跑一下测试')
    expect(l.backfilledThrough).toBe('req-9')
  })

  test('usage of each response counted once; totals are the steps summed', () => {
    const first = l.steps[0] as Step
    expect([first.prompt, first.input, first.cacheRead, first.cacheWrite, first.output]).toEqual([9003, 3, 0, 9000, 220])
    expect(first.thinkingTokens).toBe(120)
    expect(l.totals).toEqual({ input: 27, cacheRead: 71500, cacheWrite: 13050, output: 1520, thinking: 120 })
  })

  test('timing: request start from api-request, ttft net of thinking, duration to the last block', () => {
    const first = l.steps[0] as Step
    expect(first.at).toBe(at(1))
    expect(first.ttftMs).toBe(1500)
    expect(first.thinkMs).toBe(1500)
    expect(first.textMs).toBe(1000)
    expect(first.durationMs).toBe(4000)
    expect(l.steps[3]?.ttftMs).toBe(1800)
    const tools = l.spans.filter(s => s.kind === 'tool')
    expect(tools.map(s => [s.step, s.end - s.start])).toEqual([[1, 300], [2, 200], [3, 100], [4, 8000], [5, 18000], [7, 200], [8, 100]])
  })

  test('tools, answers and what arrived before each step', () => {
    expect(l.steps.map(s => s.tools[0] ?? '')).toEqual(['Read', 'Grep', 'Edit', 'Bash', 'AskUserQuestion', '', 'Agent', 'Skill', ''])
    expect(l.steps[0]?.answerPreview).toBe('先看看 README。')
    expect(l.steps[5]?.stopReason).toBe('end_turn')
    expect(l.steps[0]?.inputs).toEqual(['用户消息', '环境信息', 'CLAUDE.md', '技能列表', '按需工具'])
    expect(l.steps[1]?.inputs).toEqual(['Read'])
    expect(l.steps[8]?.inputs).toEqual(['Skill', '技能：release-notes', 'CLAUDE.md', '压缩摘要', '技能列表', '技能正文', '任务通知'])
    expect(l.answers).toBe(3)
    expect(l.toolTally).toEqual({ Read: 1, Grep: 1, Edit: 1, Bash: 1, AskUserQuestion: 1, Agent: 1, Skill: 1 })
    expect(l.skillLoads).toEqual(['release-notes'])
    // two typed prompts + one AskUserQuestion answer
    expect(l.humanInputs).toBe(3)
  })

  test('events: injects with Chinese labels, compaction, mode changes, model switch', () => {
    expect(l.events.map(e => [e.kind, e.step, e.label, e.tokens])).toEqual([
      ['inject', 1, '注入：环境信息', 48],
      ['inject', 1, '注入：CLAUDE.md 等指令文件', 78],
      ['inject', 1, '注入：技能列表', 86],
      ['inject', 1, '注入：按需工具列表', 52],
      ['mode', 7, '权限模式：自动接受编辑', 0],
      ['inject', 7, '注入：环境信息', 32],
      ['mode', 7, '模式：进入超强推理（ultra effort）', 42],
      ['inject', 9, '技能：release-notes', 112],
      ['compact', 9, '上下文已压缩（1.2 万 → 3400）', -8250],
      ['inject', 9, '注入：CLAUDE.md 等指令文件', 64],
      ['inject', 9, '注入：技能列表', 50],
      ['inject', 9, '技能：release-notes', 80],
      ['mode', 9, '模式：计划模式', 0],
      ['switch', 9, '模型切换 claude-opus-5-5 → claude-sonnet-5', 0],
    ])
    expect(l.events.find(e => e.kind === 'compact')?.detail).toBe('自动触发')
    expect(l.events[1]?.detail).toBe('/Users/demo/proj/CLAUDE.md')
  })

  test('file ops and commands from tool calls and their results', () => {
    expect(l.fileOps.map(f => [f.step, f.tool, f.op, f.path, f.added, f.removed, f.hits])).toEqual([
      [1, 'Read', 'read', '/Users/demo/proj/README.md', undefined, undefined, undefined],
      [2, 'Grep', 'search', '/Users/demo/proj', undefined, undefined, 2],
      [3, 'Edit', 'edit', '/Users/demo/proj/README.md', 2, 1, undefined],
    ])
    expect(l.commands).toHaveLength(1)
    expect(l.commands[0]).toMatchObject({
      step: 4,
      toolUseId: 'toolu_bash1',
      program: 'pnpm',
      description: '运行测试',
      status: 'failed',
      exitCode: 1,
      durationMs: 8000,
    })
  })

  test('agents: Agent call, async launch re-keyed to its id, finished by the task notification', () => {
    expect(Object.keys(l.agents)).toEqual(['a1b2c3d4'])
    expect(l.agents.a1b2c3d4).toMatchObject({
      id: 'a1b2c3d4',
      type: 'Explore',
      description: '检查 CHANGELOG',
      status: 'completed',
      lastPrompt: 4200,
      startedAt: at(303),
      endedAt: at(330),
    })
  })

  test('parts: anchored to each prompt, fixed rows from the request shape, reset at compaction', () => {
    for (const s of l.steps) expect(sum(s.parts)).toBe(s.prompt)
    for (const s of l.steps) expect([s.parts.system, s.parts.tools]).toEqual([1333, 376])
    expect(l.steps[0]?.parts.assistant).toBe(0)
    expect(l.steps[1]?.parts.tool).toBeGreaterThan(0)
    // after the boundary only the preserved skill body, the summary and re-injected rows remain
    expect(l.steps[8]?.parts).toMatchObject({ user: 0, assistant: 0, tool: 0 })
    expect(l.steps[8]?.parts.skill).toBeGreaterThan(0)
    expect(l.fixed).toEqual({ ...emptyParts(), system: 1333, tools: 376, skill: 50, inject: 64 })
  })

  test('startStep and sessionId options', () => {
    const shifted = parseTranscript(SESSION_JSONL, { startStep: 11, sessionId: 'other' })
    expect(shifted.steps[0]?.step).toBe(11)
    expect(shifted.fileOps[0]?.step).toBe(11)
    expect(shifted.sessionId).toBe('other')
  })

  test('garbage lines and an empty text are ignored', () => {
    expect(parseTranscript('', {}).steps).toEqual([])
    expect(parseTranscript('not json\n{"type":\n\n', {}).turns).toBe(0)
  })
})

describe('request shape', () => {
  test('tool schemas of the latest shape row, with their source', () => {
    const tools = toolSchemasFromTranscript(SESSION_JSONL)
    expect(tools.map(t => t.name)).toEqual(['Bash', 'Read', 'Edit', 'Grep', 'Skill', 'AskUserQuestion', 'Agent', 'mcp__docs__search'])
    expect(tools.find(t => t.name === 'mcp__docs__search')?.source).toBe('mcp')
    expect(tools[0]?.source).toBe('builtin')
    expect(tools[0]?.description).toBe('Executes a bash command and returns its output.')
    expect(tools.every(t => t.tokens > 0)).toBe(true)
  })

  test('the latest shape row wins', () => {
    const later = '{"type":"api-request-shape","shape":{"system":[{"type":"text","text":"B"}],"tools":[{"name":"Only"}]}}'
    const text = SESSION_JSONL + later + '\n'
    expect(toolSchemasFromTranscript(text).map(t => t.name)).toEqual(['Only'])
    expect(systemBlocksFromTranscript(text)).toEqual(['B'])
  })

  test('system blocks; none without a shape row', () => {
    const blocks = systemBlocksFromTranscript(SESSION_JSONL)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toStartWith('You are Claude Code')
    expect(toolSchemasFromTranscript('{"type":"user"}\n')).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------

function liveStep(id: string, step: number, turn: number, sec: number, prompt: number, output: number): Step {
  return {
    id,
    turn,
    step,
    at: at(sec),
    model: 'claude-opus-5-5',
    parts: { ...emptyParts(), system: prompt },
    prompt,
    input: 3,
    cacheRead: prompt - 3,
    cacheWrite: 0,
    output,
    tools: [],
    source: 'live',
  }
}

describe('mergeLedgers', () => {
  const back = parseTranscript(SESSION_JSONL, {})

  test('an empty live ledger takes the backfill as is', () => {
    const merged = mergeLedgers(emptyLedger('fx-0000-session', at(500)), back)
    expect(merged.steps.map(s => [s.id, s.step, s.turn])).toEqual(back.steps.map(s => [s.id, s.step, s.turn]))
    expect(merged.totals).toEqual(back.totals)
    expect(merged.events).toHaveLength(back.events.length)
    expect(merged.fileOps).toEqual(back.fileOps)
    expect(merged.commands).toEqual(back.commands)
    expect(merged.turns).toBe(2)
    expect(merged.startedAt).toBe(at(0))
  })

  test('live steps after the transcript: appended, renumbered, turn continued', () => {
    const live: Ledger = {
      ...emptyLedger('fx-0000-session', at(400)),
      turns: 1,
      steps: [liveStep('t3:0', 1, 1, 400, 12000, 50), liveStep('t3:1', 2, 1, 410, 12500, 60)],
      prompts: [{ turn: 1, at: at(399), text: '再加一个测试' }],
      totals: { input: 6, cacheRead: 24494, cacheWrite: 0, output: 110, thinking: 0 },
      toolTally: { Bash: 2 },
      commands: [{ at: at(405), step: 1, toolUseId: 'toolu_live', command: 'ls', program: 'ls', status: 'ok' }],
      events: [{ kind: 'inject', at: at(399), turn: 1, step: 1, label: '注入：环境信息', tokens: 30 }],
      humanInputs: 1,
      updatedAt: at(420),
    }
    const merged = mergeLedgers(live, back)
    expect(merged.steps.map(s => [s.id, s.step, s.turn, s.source])).toEqual([
      ...back.steps.map(s => [s.id, s.step, s.turn, 'backfill']),
      ['t3:0', 10, 3, 'live'],
      ['t3:1', 11, 3, 'live'],
    ])
    expect(merged.turns).toBe(3)
    expect(merged.prompts.map(p => p.turn)).toEqual([1, 2, 3])
    expect(merged.totals.output).toBe(back.totals.output + 110)
    // no shared request: the two periods add up
    expect(merged.toolTally.Bash).toBe(3)
    expect(merged.commands.map(c => [c.toolUseId, c.step])).toEqual([['toolu_bash1', 4], ['toolu_live', 10]])
    expect(merged.events[merged.events.length - 1]).toMatchObject({ label: '注入：环境信息', step: 10, turn: 3 })
    expect(merged.humanInputs).toBe(back.humanInputs + 1)
    expect(merged.updatedAt).toBe(at(420))
  })

  test('a request recorded live and in the transcript is kept once, the live record wins', () => {
    const b9 = back.steps[8] as Step
    const twin = { ...liveStep('t2:2', 3, 1, 330.1, b9.prompt, b9.output), cacheRead: b9.cacheRead, ttftMs: 3800 }
    const live: Ledger = {
      ...emptyLedger('fx-0000-session', at(330)),
      turns: 1,
      steps: [twin],
      totals: { input: twin.input, cacheRead: twin.cacheRead, cacheWrite: 0, output: twin.output, thinking: 0 },
      spans: [{ kind: 'ttft', start: twin.at, end: twin.at + 3800, step: 3 }],
      toolTally: { Skill: 1 },
      answers: 1,
    }
    const merged = mergeLedgers(live, back)
    expect(merged.steps).toHaveLength(9)
    expect(merged.steps[8]).toMatchObject({ id: 't2:2', step: 9, turn: 2, source: 'live', ttftMs: 3800 })
    // the transcript saw the live period too: its counts stand
    expect(merged.toolTally).toEqual(back.toolTally)
    expect(merged.answers).toBe(back.answers)
    // live spans only for the shared step
    expect(merged.spans.filter(s => s.step === 9 && s.kind === 'ttft').map(s => s.end - s.start)).toEqual([3800])
    expect(merged.totals.output).toBe(back.totals.output - b9.output + twin.output)
  })

  test('same id in both: one step; tool calls deduped by toolUseId; events by time and label', () => {
    const live: Ledger = {
      ...back,
      steps: back.steps.map(s => ({ ...s, source: 'live' as const })),
      fileOps: back.fileOps.slice(0, 1),
      events: back.events.slice(0, 2),
    }
    const merged = mergeLedgers(live, back)
    expect(merged.steps).toHaveLength(9)
    expect(merged.steps.every(s => s.source === 'live')).toBe(true)
    expect(merged.fileOps.map(f => f.toolUseId)).toEqual(back.fileOps.map(f => f.toolUseId))
    expect(merged.events).toHaveLength(back.events.length)
    expect(merged.totals).toEqual(back.totals)
  })

  test('the step cap keeps the newest steps and counts the rest', () => {
    const many: Ledger = {
      ...emptyLedger('s', at(1000)),
      steps: Array.from({ length: 1499 }, (_, i) => liveStep(`l:${i}`, i + 1, 3, 1000 + i, 100, 1)),
    }
    many.totals = { input: 3 * 1499, cacheRead: 97 * 1499, cacheWrite: 0, output: 1499, thinking: 0 }
    const merged = mergeLedgers(many, back)
    expect(merged.steps).toHaveLength(1500)
    expect(merged.droppedSteps).toBe(8)
    expect(merged.steps[0]?.step).toBe(9)
    expect(merged.steps[1499]?.id).toBe('l:1498')
    expect(merged.totals.output).toBe(back.totals.output + 1499)
  })
})

// Regressions found in review: merging the same transcript again (each turn while the pane is open)
// must converge, whatever the live recorder flushed in between
describe('re-merging', () => {
  const backStep = (id: string, sec: number, output: number): Step => ({ ...liveStep(id, 0, 1, sec, 1000 + sec, output), source: 'backfill' })
  const totalsOf = (steps: readonly Step[]) => ({
    input: steps.reduce((a, s) => a + s.input, 0),
    cacheRead: steps.reduce((a, s) => a + s.cacheRead, 0),
    cacheWrite: steps.reduce((a, s) => a + s.cacheWrite, 0),
    output: steps.reduce((a, s) => a + s.output, 0),
    thinking: 0,
  })

  test('a live step flushed after the backfill added its twin stays one step', () => {
    const steps = [backStep('req_1', 10, 50), backStep('req_2', 20, 53), backStep('req_3', 30, 53)]
    const back: Ledger = { ...emptyLedger('s', at(0)), steps, totals: totalsOf(steps) }
    let ledger: Ledger = { ...emptyLedger('s', at(0)), steps: [liveStep('turn:0', 1, 1, 10, 1010, 50), liveStep('turn:1', 2, 1, 20, 1020, 53)] }
    ledger = mergeLedgers(ledger, back)
    const late = liveStep('turn:2', 3, 1, 30, 1030, 53)
    ledger = { ...ledger, steps: [...ledger.steps, late], totals: { ...ledger.totals, output: ledger.totals.output + 53 } }
    for (let i = 0; i < 3; i++) ledger = mergeLedgers(ledger, back)
    expect(ledger.steps).toHaveLength(3)
    expect(ledger.totals.output).toBe(156)
  })

  test('past the step cap the dropped prefix and totals are counted once', () => {
    const all = Array.from({ length: 1600 }, (_, i) => backStep(`r${i}`, i + 1, 10))
    const transcript = (n: number): Ledger => {
      const kept = all.slice(0, n)
      return { ...emptyLedger('s', at(0)), steps: kept.slice(-1500), droppedSteps: Math.max(0, n - 1500), totals: totalsOf(kept) }
    }
    let ledger = emptyLedger('s', at(0))
    for (const n of [1520, 1540, 1560, 1580, 1600]) {
      ledger = mergeLedgers(ledger, transcript(n))
      expect(ledger.droppedSteps).toBe(n - 1500)
      expect(ledger.totals.output).toBe(10 * n)
    }
  })

  test('an event both recorders saw is listed once', () => {
    const ev = (sec: number) => ({ kind: 'inject' as const, at: at(sec), turn: 1, step: 1, label: '注入：CLAUDE.md 等指令文件', tokens: 100 })
    const steps = [backStep('req_1', 10, 50), backStep('req_2', 90, 50)]
    const back: Ledger = { ...emptyLedger('s', at(0)), steps, events: [ev(5)], totals: totalsOf(steps) }
    let ledger: Ledger = { ...emptyLedger('s', at(0)), steps: [liveStep('turn:0', 1, 1, 10, 1010, 50)], events: [ev(6)] }
    for (let i = 0; i < 3; i++) ledger = mergeLedgers(ledger, back)
    expect(ledger.events).toHaveLength(1)
  })
})
