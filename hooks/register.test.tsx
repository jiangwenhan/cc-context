// The whole mod as a session runs it: the pane mounted through register.tsx on each surface and
// tab, the /ctx command, and the recording hooks driven by the events the engine raises.

import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { CATS, PANE_ID, TABS, TAB_LABEL, defaultUi, emptyLedger, emptyParts } from './schema'
import type { Cat, Composition, Item, Ledger, Step, Tab } from './schema'

const T0 = new Date(2026, 9, 30, 9, 0, 0).getTime()

const PANE = {
  plugin: 'cc-context',
  component: 'Pane',
  requestId: PANE_ID,
  props: {
    title: '上下文',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

function seedSteps(n: number): Step[] {
  return Array.from({ length: n }, (_, i): Step => {
    const parts = { system: 2700, tools: 14_000, user: 300 + i * 20, inject: 2000, skill: 0, assistant: 500 + i * 90, tool: i * 400 }
    const prompt = Object.values(parts).reduce((a, b) => a + b, 0)
    return {
      id: `t:${i}`,
      turn: Math.floor(i / 4) + 1,
      step: i + 1,
      at: T0 + i * 15_000,
      model: 'claude-opus-5',
      parts,
      prompt,
      input: 4,
      cacheRead: Math.round(prompt * 0.9),
      cacheWrite: prompt - 4 - Math.round(prompt * 0.9),
      output: 250,
      thinkingTokens: 60,
      ttftMs: 1500,
      thinkMs: 600,
      textMs: 900,
      argsMs: 300,
      durationMs: 3300,
      tools: i % 2 === 0 ? ['Read'] : ['Bash'],
      answerPreview: '已完成',
      source: 'live',
    }
  })
}

function seedLedger(): Ledger {
  const steps = seedSteps(24)
  const totals = steps.reduce(
    (t, s) => ({
      input: t.input + s.input,
      cacheRead: t.cacheRead + s.cacheRead,
      cacheWrite: t.cacheWrite + s.cacheWrite,
      output: t.output + s.output,
      thinking: t.thinking + (s.thinkingTokens ?? 0),
    }),
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 },
  )
  return {
    ...emptyLedger('session-1', T0),
    turns: 6,
    steps,
    totals,
    events: [{ kind: 'compact', at: T0 + 100_000, turn: 3, step: 10, label: '上下文已压缩（50 万 → 2 万）', tokens: -480_000 }],
    toolTally: { Read: 12, Bash: 12 },
    fileOps: [{ at: T0, step: 2, path: '/work/a.ts', op: 'read', tool: 'Read', toolUseId: 'u1' }],
    commands: [{ at: T0, step: 3, toolUseId: 'c1', command: 'npm test', program: 'npm', status: 'ok', durationMs: 4000 }],
    agents: { a1: { id: 'a1', type: 'Explore', description: '调研', status: 'completed', steps: 3, prompt: 9000, output: 500, lastPrompt: 4000 } },
    prompts: [{ turn: 1, at: T0, text: '帮我看看这个仓库' }],
    cwd: '/work',
    updatedAt: T0 + 400_000,
  }
}

function seedLive(): Composition {
  const items = {} as Record<Cat, Item[]>
  const counts = {} as Record<Cat, number>
  for (const c of CATS) {
    items[c] = [1, 2, 3].map(n => ({ id: `${c}:${n}`, cat: c, tag: `${c}-${n}`, preview: `${c} 预览 ${n}`, tokens: 100 * n, body: `内容 ${n}`, bodyKind: 'text' as const }))
    counts[c] = 3
  }
  const parts = { ...emptyParts(), system: 2700, tools: 14_000, user: 800, inject: 2500, assistant: 2600, tool: 9000 }
  return {
    at: T0 + 400_000,
    model: 'claude-opus-5',
    window: 1_000_000,
    compactWindow: 1_000_000,
    autoCompactThreshold: 900_000,
    isAutoCompactEnabled: true,
    actual: 31_600,
    parts,
    used: Object.values(parts).reduce((a, b) => a + b, 0),
    estimated: parts,
    items,
    counts,
    deferred: [],
    detail: 'summary',
  }
}

// The engine beneath the plugin: state in memory (what the mod reads back), the calls it makes
function engine(on: On, seeded: Record<string, unknown>, extra: { tab?: Tab } = {}) {
  const cells = new Map<string, { value: unknown; version: number }>()
  for (const [key, value] of Object.entries(seeded)) cells.set(key, { value, version: 1 })
  if (extra.tab !== undefined) cells.set('ui', { value: { shape: 'ui-1', value: { ...defaultUi(), opened: true, tab: extra.tab } }, version: 1 })
  const calls = { opened: 0, closed: 0, registered: [] as string[] }
  mock.store(on)
  mock.clock(on, { now: T0 + 500_000 })
  on('state.get', (_$, e) => ({ value: cells.get(e.key) ?? { value: undefined, version: 0 } }))
  on('state.set', (_$, e) => {
    const cur = cells.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== cur) return { value: { isSet: false, version: cur } }
    cells.set(e.key, { value: e.value, version: cur + 1 })
    return { value: { isSet: true, version: cur + 1 } }
  })
  on('session.id', () => ({ value: 'session-1' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.model', () => ({ value: 'claude-opus-5' }))
  on('session.turns', () => ({ value: 6 }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: 31_600, window: 1_000_000, percent: 3 }, rateLimits: [] } }))
  on('session.messages', () => ({ value: [] }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude Code.', scope: 'shared' as const }] }))
  on('tool.list', () => ({ value: [{ name: 'Read', description: 'Reads a file', mcp: false }] }))
  on('agent.list', () => ({ value: [] }))
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/nohome' : 'claude-desktop-3p' }))
  on('fs.list', () => ({ value: [] }))
  on('ui.log', () => ({ value: undefined }))
  on('command.register', (_$, e) => {
    calls.registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('ui.open', () => {
    calls.opened += 1
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    calls.closed += 1
    return { value: undefined }
  })
  const stored = (key: string) => (cells.get(key)?.value as { value?: unknown } | undefined)?.value
  return { calls, stored }
}

const command = (args = '') => ({
  command: 'ctx',
  args,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 100 },
})

function seeded() {
  return {
    ledger: { shape: 'ledger-1', value: seedLedger() },
    live: { shape: 'live-1', value: seedLive() },
  }
}

describe('the pane', () => {
  for (const surface of ['desktop', 'terminal'] as const) {
    for (const tab of TABS) {
      test(`draws the ${tab} tab on ${surface}`, async ($, on) => {
        engine(on, seeded(), { tab })
        const ui = await $.ui.mount({ ...PANE, surface })
        const tabButton = await ui.find({ key: `tab:${tab}` })
        expect(tabButton?.type).toBe('Button')
        expect(JSON.stringify(await ui.drawn())).toContain(TAB_LABEL[tab])
        await ui.unmount()
      })
    }
  }

  test('switches tabs from the top bar', async ($, on) => {
    const { stored } = engine(on, seeded())
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.press({ key: 'tab:events' })
    expect((stored('ui') as { tab: string }).tab).toBe('events')
    // the test's own state cells raise no redraw; the engine's do
    await ui.redraw()
    expect(JSON.stringify(await ui.drawn())).toContain('上下文已压缩')
    await ui.unmount()
  })

  test('draws an empty session without failing', async ($, on) => {
    engine(on, {})
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ key: 'tab:overview' })).toBeDefined()
    await ui.unmount()
  })
})

describe('/ctx', () => {
  test('registers the command at session start', async ($, on) => {
    const { calls } = engine(on, {})
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    await $.session.start({ cwd: '/work', surface: 'desktop', isInteractive: true })
    expect(calls.registered).toContain('ctx')
  })

  test('opens the pane and marks it opened', async ($, on) => {
    const { calls, stored } = engine(on, seeded())
    const result = await $.command.run(command())
    expect(result.text).toBe('已打开上下文面板')
    expect(calls.opened).toBe(1)
    expect((stored('ui') as { opened: boolean }).opened).toBe(true)
  })

  test('status answers a Markdown summary without opening the pane', async ($, on) => {
    const { calls } = engine(on, seeded())
    const result = await $.command.run(command('status'))
    expect(result.text).toContain('**上下文概况**')
    expect(result.text).toContain('当前上下文')
    expect(result.text).toContain('缓存命中')
    expect(calls.opened).toBe(0)
  })

  test('close closes the pane', async ($, on) => {
    const { calls } = engine(on, seeded())
    const result = await $.command.run(command('close'))
    expect(result.text).toBe('已关闭上下文面板')
    expect(calls.closed).toBe(1)
  })
})

describe('recording', () => {
  test('a turn with a tool call lands in the ledger', async ($, on) => {
    const { stored } = engine(on, {})
    on('turn.start', (_$, e) => ({ turnId: e.turnId }))
    on('turn.complete', (_$, e) => ({ text: e.answer }))
    on('tool.call', () => ({ result: {}, text: 'ok' }))
    on('session.append', (_$, e) => ({ message: e.message, uuid: e.uuid }))

    await $.turn.start({ text: '读一下 a.ts', turnId: 'turn-1' })
    await $.tool.call({ tool: 'Read', file_path: '/work/a.ts' })
    await $.turn.complete({ answer: '读完了', durationMs: 900, isAborted: false, turnId: 'turn-1', reason: 'answer' })

    const ledger = stored('ledger') as Ledger
    expect(ledger.sessionId).toBe('session-1')
    expect(ledger.turns).toBe(1)
    expect(ledger.toolTally.Read).toBe(1)
    expect(ledger.fileOps[0]?.op).toBe('read')
  })

  test('a tool call still returns what the engine answered when recording cannot write', async ($, on) => {
    on('state.get', () => {
      throw new Error('state is gone')
    })
    on('session.id', () => ({ value: 'session-1' }))
    on('ui.log', () => ({ value: undefined }))
    mock.clock(on, { now: T0 })
    on('tool.call', () => ({ result: { ok: true }, text: 'engine answer' }))
    const result = await $.tool.call({ tool: 'Bash', command: 'ls' })
    expect('text' in result ? result.text : '').toBe('engine answer')
  })
})

describe('what the pane survives', () => {
  test('a coloured Bash output in an expanded command draws instead of failing the whole pane', async ($, on) => {
    const ledger = seedLedger()
    const id = 'c-ansi'
    ledger.commands = [
      { at: T0, step: 3, toolUseId: id, command: 'npm test', program: 'npm', status: 'ok', durationMs: 4000, outputPreview: '\u001b[32mPASS\u001b[0m all\u009b2' },
    ]
    engine(on, {
      ledger: { shape: 'ledger-1', value: ledger },
      ui: { shape: 'ui-1', value: { ...defaultUi(), opened: true, tab: 'commands', cmdOpen: [id] } },
    })
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const drawn = JSON.stringify(await ui.drawn())
    expect(drawn).toContain('PASS all2')
    expect(drawn.includes('\\u001b')).toBe(false)
    await ui.unmount()
  })

  test('closing the pane stops the per-turn refresh', async ($, on) => {
    const { stored } = engine(on, seeded())
    await $.command.run(command())
    expect((stored('ui') as { opened: boolean }).opened).toBe(true)
    await $.command.run(command('close'))
    expect((stored('ui') as { opened: boolean }).opened).toBe(false)
  })
})
