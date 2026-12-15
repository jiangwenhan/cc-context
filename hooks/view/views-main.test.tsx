import { describe, expect, test } from 'claude-code/testing'
import type { RenderElement } from 'claude-code'

import { CATS, LIMITS, defaultUi, emptyLedger, emptyParts } from '../schema'
import type { Cat, Composition, CtxEvent, Item, Ledger, Parts, Span, Step, UiState } from '../schema'
import type { CcStatus } from '../../types'
import { fmtTokens } from '../model'
import type { Actions, Ctx, Els } from './kit'
import { SELECT_MAX, badge, barCells, pageOf, pxWidthOf, selectWindow, textBar } from './kit'
import { historyGap, renderOverview, renderTopBar } from './overview'
import { renderBrowser } from './browser'

const T0 = new Date(2026, 9, 30, 9, 0, 0).getTime()
const NOW = T0 + 3_600_000
const STATUS: CcStatus = { busy: null, note: null, error: null, at: 0 }

// ---------------------------------------------------------------------------------------------
// A fake element table: constructors that build plain objects, as $.ui.resolve hands out data

type Node = { type: string; props: Record<string, unknown> & { children?: unknown } }

function make(type: string) {
  return (props: Record<string, unknown>) => ({ type, props }) as unknown as RenderElement
}

function fakeEls(graphical: boolean): Els {
  const base = {
    Box: make('Box'),
    Text: make('Text'),
    Button: make('Button'),
    Code: make('Code'),
    Markdown: make('Markdown'),
    Link: make('Link'),
  }
  const extra = graphical ? { Svg: make('Svg'), Input: make('Input'), Select: make('Select') } : {}
  return { ...base, ...extra } as unknown as Els
}

type Call = { name: string; args: unknown[] }

function fakeCtx(graphical = true, columns = 64): { ctx: Ctx; calls: Call[] } {
  const calls: Call[] = []
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push({ name, args })
    }
  const act: Actions = {
    setTab: record('setTab'),
    toggleSection: record('toggleSection'),
    patchUi: record('patchUi'),
    toggleIn: record('toggleIn'),
    selectStep: record('selectStep'),
    refresh: record('refresh'),
    backfill: record('backfill'),
    importHistory: record('importHistory'),
    viewAgent: record('viewAgent'),
  }
  return { ctx: { els: fakeEls(graphical), columns, pxWidth: pxWidthOf(columns), now: NOW, act }, calls }
}

function childrenOf(n: unknown): unknown[] {
  if (n === null || typeof n !== 'object') return []
  if (Array.isArray(n)) return n.flat(Infinity)
  const c = (n as Node).props?.children
  if (c === undefined || c === null) return []
  return Array.isArray(c) ? c.flat(Infinity) : [c]
}

function walk(n: unknown, visit: (node: Node) => void): void {
  if (n === null || n === undefined || typeof n !== 'object') return
  if (Array.isArray(n)) {
    for (const c of n) walk(c, visit)
    return
  }
  visit(n as Node)
  for (const c of childrenOf(n)) walk(c, visit)
}

function nodes(tree: unknown, type?: string): Node[] {
  const out: Node[] = []
  walk(tree, n => {
    if (type === undefined || n.type === type) out.push(n)
  })
  return out
}

// What Claude Desktop paints: a Button is its label alone (its children are dropped)
function textOf(n: unknown): string {
  if (typeof n === 'string' || typeof n === 'number') return String(n)
  if (n === null || n === undefined || typeof n === 'boolean') return ''
  if (Array.isArray(n)) return n.map(textOf).join('')
  const node = n as Node
  if (node.type === 'Button') return String(node.props.label ?? '')
  return childrenOf(n).map(textOf).join('')
}

// The strings a surface draws: texts, labels, Code sources, Markdown, options; with `svg` the Svg
// sources too (the renderer's 262144 cap counts them, the engine's 100k text cut does not)
function charsOf(tree: unknown, svg = false): number {
  let chars = 0
  walk(tree, n => {
    for (const k of ['label', 'text', 'source', 'alt', 'placeholder', 'value'] as const) {
      const v = n.props[k]
      if (typeof v === 'string' && (svg || n.type !== 'Svg' || k === 'alt')) chars += v.length
    }
    if (n.type === 'Select') for (const o of n.props.options as Array<{ value: string; label?: string }>) chars += o.value.length + (o.label ?? '').length
    for (const c of childrenOf(n)) if (typeof c === 'string' || typeof c === 'number') chars += String(c).length
  })
  return chars
}

// Nodes as the renderer counts them: elements, strings, and each Select option
function nodeCount(tree: unknown): number {
  let count = 0
  walk(tree, n => {
    count += 1 + (n.type === 'Select' ? ((n.props.options as unknown[]) ?? []).length : 0)
    count += childrenOf(n).filter(c => typeof c === 'string' || typeof c === 'number').length
  })
  return count
}

function buttons(tree: unknown): Node[] {
  return nodes(tree, 'Button')
}

function keysOf(tree: unknown): string[] {
  return buttons(tree).map(b => String(b.props.key))
}

function button(tree: unknown, key: string): Node {
  const b = buttons(tree).find(n => n.props.key === key)
  if (b === undefined) throw new Error(`no Button ${key}; have ${keysOf(tree).slice(0, 40).join(', ')}`)
  return b
}

function press(tree: unknown, key: string): void {
  ;(button(tree, key).props.onPress as () => void)()
}

function expectUniqueKeys(tree: unknown): void {
  const keys = keysOf(tree)
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i)
  expect(dupes).toEqual([])
  for (const k of keys) expect(k === 'undefined' || k === '').toBe(false)
}

// Every Button, Input and Select carries a key; no prop holds undefined (props are plain data)
function expectWellFormed(tree: unknown): void {
  walk(tree, n => {
    for (const [k, v] of Object.entries(n.props)) if (v === undefined) throw new Error(`${n.type}.${k} is undefined`)
    if (n.type === 'Button' || n.type === 'Input' || n.type === 'Select') expect(typeof n.props.key).toBe('string')
  })
}

function expectBudget(tree: unknown): void {
  expect(nodeCount(tree)).toBeLessThan(1500)
  expect(charsOf(tree)).toBeLessThan(80_000)
  expect(charsOf(tree, true)).toBeLessThan(200_000)
}

// Button labels and visible text together (a toggle's words are its label)
function wordsOf(tree: unknown): string {
  return `${textOf(tree)} ${buttons(tree).map(b => String(b.props.label)).join(' ')}`
}

// ---------------------------------------------------------------------------------------------
// Seed: 60 steps over 12 turns, a compaction at step 31, tools, file ops, commands

function parts(n: number, compacted: boolean): Parts {
  const grow = compacted ? (n - 30) * 900 : n * 1500
  return {
    system: 2700,
    tools: 14_000,
    user: 400 + grow * 0.05,
    inject: 3000 + grow * 0.1,
    skill: n > 10 ? 1200 : 0,
    assistant: 500 + grow * 0.3,
    tool: grow * 0.55,
  }
}

function seedLedger(stepCount = 60): Ledger {
  const ledger = emptyLedger('s1', T0)
  const steps: Step[] = []
  const spans: Span[] = []
  for (let i = 1; i <= stepCount; i++) {
    const turn = Math.ceil(i / 5)
    const at = T0 + i * 20_000
    const p = parts(i, i > 30)
    const prompt = Math.round(Object.values(p).reduce((a, b) => a + b, 0) * 1.1)
    const toolsCalled = i % 5 === 0 ? [] : i % 2 === 0 ? ['Read'] : ['Bash', 'Grep']
    steps.push({
      id: `t${turn}:${i}`,
      turn,
      step: i,
      at,
      model: i > 40 ? 'claude-opus-5' : 'claude-sonnet-5',
      effort: 'high',
      parts: p,
      prompt,
      input: 10,
      cacheRead: Math.round(prompt * 0.9),
      cacheWrite: prompt - 10 - Math.round(prompt * 0.9),
      output: 300 + i,
      thinkingTokens: 80,
      ttftMs: 1200,
      thinkMs: 800,
      textMs: 1500,
      argsMs: 400,
      durationMs: 3900,
      tools: toolsCalled,
      answerPreview: i % 5 === 0 ? `第 ${i} 步的回复：已完成修改` : '',
      answerChars: 400,
      argsChars: 120,
      inputs: i % 5 === 1 ? [] : ['Read 结果', 'system-reminder'],
      source: i <= 20 ? 'backfill' : 'live',
    })
    spans.push({ kind: 'ttft', start: at, end: at + 1200, step: i })
    spans.push({ kind: 'think', start: at + 1200, end: at + 2000, step: i })
    spans.push({ kind: 'text', start: at + 2000, end: at + 3500, step: i })
    spans.push({ kind: 'args', start: at + 3500, end: at + 3900, step: i })
    spans.push({ kind: 'tool', start: at + 4000, end: at + 9000, step: i })
  }
  const events: CtxEvent[] = [
    { kind: 'inject', at: T0 + 1000, turn: 1, step: 1, label: '注入：CLAUDE.md', tokens: 1800 },
    { kind: 'inject', at: T0 + 300_000, turn: 3, step: 15, label: '注入：技能列表', tokens: 900 },
    { kind: 'compact', at: T0 + 30 * 20_000 + 10_000, turn: 6, step: 30, label: '上下文已压缩（96.8 万 → 2.1 万）', tokens: -40_000 },
    { kind: 'switch', at: T0 + 41 * 20_000, turn: 9, step: 41, label: '模型切换 claude-sonnet-5 → claude-opus-5', tokens: 0 },
  ]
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
    ...ledger,
    turns: Math.ceil(stepCount / 5),
    steps,
    events,
    spans,
    toolTally: { Read: 30, Bash: 22, Grep: 22, Edit: 9, Write: 4, Glob: 3, Skill: 2, Agent: 2, WebFetch: 1, TodoWrite: 1 },
    skillLoads: ['pdf', 'xlsx'],
    humanInputs: 12,
    answers: 12,
    fileOps: [
      { at: T0, step: 2, path: 'a.ts', op: 'read', tool: 'Read', toolUseId: 'u1' },
      { at: T0, step: 3, path: 'a.ts', op: 'edit', added: 3, removed: 1, tool: 'Edit', toolUseId: 'u2' },
      { at: T0, step: 4, path: 'src', op: 'search', hits: 4, tool: 'Grep', toolUseId: 'u3' },
    ],
    commands: [
      { at: T0, step: 3, toolUseId: 'c1', command: 'npm test', program: 'npm', status: 'ok', durationMs: 4000 },
      { at: T0, step: 5, toolUseId: 'c2', command: 'git status', program: 'git', status: 'ok', durationMs: 90 },
      { at: T0, step: 7, toolUseId: 'c3', command: 'git diff', program: 'git', status: 'failed', durationMs: 80 },
    ],
    agents: {
      a1: { id: 'a1', type: 'Explore', description: '调研', status: 'completed', steps: 4, prompt: 40_000, output: 2000, lastPrompt: 12_000 },
    },
    totals,
    prompts: Array.from({ length: Math.ceil(stepCount / 5) }, (_, i) => ({ turn: i + 1, at: T0 + i * 100_000, text: `请帮我完成第 ${i + 1} 个任务` })),
    updatedAt: NOW,
  }
}

function item(cat: Cat, n: number, extra: Partial<Item> = {}): Item {
  return {
    id: `${cat}:${n}`,
    cat,
    tag: cat === 'tool' ? (n % 2 === 0 ? 'Read' : 'Bash') : cat === 'tools' ? `Tool${String(n).padStart(3, '0')}` : `${cat}-${n}`,
    preview: `${cat} 预览 ${n}`,
    tokens: 100 + n * 7,
    body: `# 标题 ${n}\n\n${'正文 '.repeat(40)}`,
    bodyKind: cat === 'tool' ? 'code' : 'markdown',
    ...extra,
  }
}

function seedLive(): Composition {
  const counts: Record<Cat, number> = { system: 6, tools: 45, user: 12, inject: 30, skill: 3, assistant: 70, tool: 120 }
  const items = {} as Record<Cat, Item[]>
  let pos = 0
  for (const c of CATS) {
    items[c] = Array.from({ length: counts[c] }, (_, i) => {
      const n = i + 1
      const extra: Partial<Item> = {}
      if (c === 'tools') Object.assign(extra, { source: n % 9 === 0 ? 'mcp' : 'builtin', server: 'jira', tokens: 50 + ((n * 37) % 400) })
      if (c === 'tool') Object.assign(extra, { isError: n % 10 === 0, lines: n * 3 })
      if (c === 'assistant') Object.assign(extra, { kinds: n % 3 === 0 ? ['answer'] : ['tool'] })
      if (c !== 'system' && c !== 'tools') Object.assign(extra, { pos: ++pos, turn: 1 + Math.floor(pos / 20) })
      return item(c, n, extra)
    })
  }
  const p = parts(61, true)
  return {
    at: NOW,
    model: 'claude-opus-5',
    window: 1_000_000,
    compactWindow: 1_000_000,
    autoCompactThreshold: 900_000,
    isAutoCompactEnabled: true,
    actual: 47_000,
    parts: p,
    used: Object.values(p).reduce((a, b) => a + b, 0),
    estimated: p,
    items,
    counts,
    deferred: [
      { name: 'NotebookEdit', tokens: 0, source: 'deferred' },
      { name: 'mcp__jira__search', tokens: 300, source: 'mcp', server: 'jira' },
    ],
    detail: 'summary',
  }
}

function ui(patch: Partial<UiState> = {}): UiState {
  return { ...defaultUi(), opened: true, ...patch }
}

// ---------------------------------------------------------------------------------------------
// kit

describe('kit', () => {
  test('barCells adds up to the cells and keeps proportions', () => {
    expect(barCells([1, 1, 2], 4, 8)).toEqual([2, 2, 4])
    expect(barCells([1, 1, 1], 3, 10).reduce((a, b) => a + b, 0)).toBe(10)
    expect(barCells([1, 1], 4, 8).reduce((a, b) => a + b, 0)).toBe(4)
    expect(barCells([5], 0, 8)).toEqual([0])
  })

  test('textBar fills the room past the parts with ░', () => {
    const { ctx } = fakeCtx(false)
    const bar = textBar(ctx, [{ value: 25, color: '#111111' }, { value: 25, color: '#222222' }], 20, 100)
    const text = textOf(bar)
    expect(text.length).toBe(20)
    expect((text.match(/█/g) ?? []).length).toBe(10)
    expect((text.match(/░/g) ?? []).length).toBe(10)
  })

  test('badge: green plus, red minus, nothing for zero', () => {
    const { ctx } = fakeCtx()
    const up = badge(ctx, 2700, n => `${(n / 1000).toFixed(1)}k`) as unknown as Node
    const down = badge(ctx, -1200, n => `${(n / 1000).toFixed(1)}k`) as unknown as Node
    expect(textOf(up)).toBe('+2.7k')
    expect(up.props.color).toBe('success')
    expect(textOf(down)).toBe('−1.2k')
    expect(down.props.color).toBe('error')
    expect(badge(ctx, 0)).toBe(null)
    expect(badge(ctx, 0.3)).toBe(null)
  })

  test('selectWindow: ≤ 64 options, newest first, the current one and the newest always in', () => {
    const list = Array.from({ length: 300 }, (_, i) => i)
    for (const current of [0, 31, 150, 268, 298, 299]) {
      const w = selectWindow(list, current)
      expect(w.length).toBe(SELECT_MAX)
      expect(w[0]).toBe(299)
      expect(w).toContain(current)
      expect(new Set(w).size).toBe(w.length)
      expect(w.slice(1)).toEqual([...w.slice(1)].sort((a, b) => b - a))
    }
    expect(selectWindow([1, 2, 3], 0)).toEqual([3, 2, 1])
  })

  test('pageOf clamps the page into range', () => {
    const list = Array.from({ length: 95 }, (_, i) => i)
    expect(pageOf(list, 0, 40).items.length).toBe(40)
    expect(pageOf(list, 2, 40).items).toEqual(list.slice(80))
    expect(pageOf(list, 9, 40).page).toBe(2)
    expect(pageOf([], 3, 40)).toEqual({ items: [], page: 0, pages: 1, start: 0 })
  })
})

// ---------------------------------------------------------------------------------------------
// Top bar

describe('top bar', () => {
  test('tabs, the active one primary, 刷新; 补全历史 only with a gap', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderTopBar(ctx, ui({ tab: 'browser' }), STATUS, NOW)
    const labels = buttons(tree).map(b => b.props.label)
    expect(labels).toEqual(['概览', '浏览器', '事件', '文件', '命令', '编队', '洞察', '刷新'])
    expect(button(tree, 'tab:browser').props.variant).toBe('primary')
    expect(button(tree, 'tab:overview').props.variant).toBeUndefined()
    expectUniqueKeys(tree)
    press(tree, 'tab:files')
    press(tree, 'refresh')
    expect(calls).toEqual([
      { name: 'setTab', args: ['files'] },
      { name: 'refresh', args: [] },
    ])

    const withGap = renderTopBar(ctx, ui(), { ...STATUS, busy: '正在补全历史' }, NOW, true)
    press(withGap, 'backfill')
    expect(calls[calls.length - 1]).toEqual({ name: 'backfill', args: [] })
    expect(textOf(withGap)).toContain('正在补全历史')
  })

  test('historyGap: steps recorded mid-session, nothing merged yet', () => {
    const full = seedLedger(10)
    expect(historyGap(full)).toBe(false)
    expect(historyGap({ ...full, steps: full.steps.slice(5) })).toBe(true)
    expect(historyGap({ ...full, steps: full.steps.slice(5), backfilledThrough: 'r9' })).toBe(false)
    expect(historyGap({ ...emptyLedger('s', T0), turns: 2 })).toBe(true)
    expect(historyGap(emptyLedger('s', T0))).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// 概览

function count(source: string, needle: string): number {
  return source.split(needle).length - 1
}

describe('overview', () => {
  for (const graphical of [true, false]) {
    test(`all six sections draw within budget (${graphical ? 'desktop' : 'terminal'})`, () => {
      const { ctx } = fakeCtx(graphical)
      const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
      const text = textOf(tree)
      for (const title of ['上下文统计', 'Token 统计', '耗时统计', '当前上下文', '上下文趋势', '插件信息']) expect(text).toContain(title)
      for (const label of ['轮次', '步数', '技能加载', '模型回复', '上下文事件', '输入输出', '工具调用', '命令执行', '编队']) {
        expect(text).toContain(label)
      }
      expect(text).toContain('缓存命中')
      expect(text).toContain('tok/s')
      expect(text).toMatch(/已用 [\d.]+%/)
      expect(text).toContain('复刻自 dsh-context（Apache-2.0）')
      expectUniqueKeys(tree)
      expectWellFormed(tree)
      expectBudget(tree)
      // ranked token bars, timing split, timing strip, context bar, trend, ribbon (60 bars do not fit 64 columns)
      expect(nodes(tree, 'Svg').length).toBe(graphical ? 6 : 0)
      if (!graphical) expect(text).toContain('█')
      for (const s of ['stats', 'tokens', 'timing', 'current', 'trend', 'about']) button(tree, `sec:${s}`)
    })
  }

  test('totals lead as hero figures; token parts as ranked bars, timing as a tall segmented bar', () => {
    const { ctx } = fakeCtx()
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    const text = textOf(tree)
    expect(text).toContain('tokens')
    expect(text).toContain('活跃')
    expect(text).toMatch(/输入 [\d.]+[kM]? · 输出 [\d.]+[kM]?/)
    const svgs = nodes(tree, 'Svg')
    const ranked = svgs.filter(s => String(s.props.source).includes('<tspan font-weight="600">'))
    expect(ranked.length).toBe(1)
    expect(ranked[0]?.props.isInteractive).toBe(true)
    expect(count(String(ranked[0]?.props.source), '<title>')).toBe(6)
    expect(String(ranked[0]?.props.source)).toContain('其他 ')
    const split = svgs.filter(s => s.props.height === 26 && !String(s.props.source).includes('clip-path'))
    expect(split.length).toBe(1)
    expect(split[0]?.props.isInteractive).toBe(true)
    expect(String(split[0]?.props.alt)).toContain('模型等待')
    for (const s of svgs) expect(String(s.props.source).length).toBeLessThanOrEqual(131_072)
  })

  test('legends: token slices and timing buckets in Chinese', () => {
    const { ctx } = fakeCtx()
    const text = textOf(renderOverview(ctx, seedLedger(), seedLive(), ui()))
    for (const l of ['系统提示词', '工具定义', '用户消息', '注入内容', '技能注入', '工具调用', '模型思考', '模型回复']) expect(text).toContain(l)
    for (const l of ['模型等待', '工具参数', '工具执行', '其他开销']) expect(text).toContain(l)
    expect(text).toContain('剩余空间')
    expect(text).toContain('自动压缩阈值')
    expect(text).toContain('含回填步骤')
  })

  test('a collapsed section draws only its header', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui({ collapsed: ['tokens', 'timing', 'trend'] }))
    const text = textOf(tree)
    expect(text).not.toContain('总用量')
    expect(text).not.toContain('模型等待')
    expect(nodes(tree, 'Svg').length).toBe(1)
    expect(buttons(tree).some(b => String(b.props.key).startsWith('step:'))).toBe(false)
    press(tree, 'sec:trend')
    expect(calls[0]).toEqual({ name: 'toggleSection', args: ['trend'] })
  })

  test('stat chips jump to their tabs', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    expect(textOf(tree)).toContain('其他 +2')
    press(tree, 'stats:tool:Read')
    press(tree, 'stats:event:compact')
    press(tree, 'stats:cmd:git')
    press(tree, 'stats:io:read')
    expect(calls.map(c => c.args[0])).toEqual([
      { tab: 'browser', selected: null, view: 'cats', open: ['tool'], query: { tool: 'Read' } },
      { tab: 'events', eventKinds: ['compact'] },
      { tab: 'commands', cmdProgram: 'git' },
      { tab: 'files', fileOps: ['read'] },
    ])
  })

  test('trend: the newest bars fit, older ones page, the ribbon shows the window', () => {
    const { ctx, calls } = fakeCtx(true, 40)
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    const trend = nodes(tree, 'Svg').find(s => String(s.props.source).includes('class="b"') && String(s.props.alt).includes('趋势'))
    expect(trend?.props.isInteractive).toBe(true)
    const text = textOf(tree)
    expect(text).toMatch(/第 \d+–60 步 \/ 共 60 步/)
    press(tree, 'trend:older')
    const patch = calls[0]?.args[0] as { trendOffset: number }
    expect(patch.trendOffset).toBeGreaterThan(0)
    expect(buttons(tree).some(b => b.props.key === 'trend:newer')).toBe(false)

    const older = renderOverview(ctx, seedLedger(), seedLive(), ui({ trendOffset: patch.trendOffset }))
    button(older, 'trend:newer')
  })

  test('trend: ✂ on the compaction step, titles in Chinese; no ribbon when every bar fits', () => {
    const { ctx } = fakeCtx(true, 120)
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    expect(nodes(tree, 'Svg').some(s => String(s.props.alt).startsWith('总览'))).toBe(false)
    expect(buttons(tree).some(b => String(b.props.key).startsWith('trend:older'))).toBe(false)
    const source = String(nodes(tree, 'Svg').find(s => String(s.props.alt).includes('趋势'))?.props.source)
    expect(source).toContain('✂')
    expect(source).toContain('第 7 轮 · 第 31 步')
  })

  test('trend controls patch grain, mode and the curve', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    expect(button(tree, 'trend:grain:step').props.variant).toBe('primary')
    press(tree, 'trend:grain:turn')
    press(tree, 'trend:mode:delta')
    press(tree, 'trend:curve')
    expect(calls.map(c => c.args[0])).toEqual([{ grain: 'turn', trendOffset: 0 }, { mode: 'delta' }, { curve: true }])
  })

  test('step selector: ‹ / › / Select / 最新, and the brief of the selected step', () => {
    const { ctx, calls } = fakeCtx()
    const ledger = seedLedger()
    const tree = renderOverview(ctx, ledger, seedLive(), ui({ selected: 't4:17' }))
    const select = nodes(tree, 'Select').find(s => s.props.key === 'step:select')
    expect(select?.props.value).toBe('t4:17')
    expect((select?.props.options as unknown[]).length).toBe(60)
    expect((select?.props.options as Array<{ value: string }>)[0]?.value).toBe('t12:60')
    const text = textOf(tree)
    expect(text).toContain('第 4 轮 · 第 17 步')
    expect(text).toContain('本轮第 2/5 步')
    expect(text).toContain('请帮我完成第 4 个任务')
    expect(text).toContain('Read 结果')
    expect(text).toContain('缓存 ')
    press(tree, 'step:prev')
    press(tree, 'step:next')
    press(tree, 'step:latest')
    expect(calls.filter(c => c.name === 'selectStep').map(c => c.args[0])).toEqual(['t4:16', 't4:18', null])
    press(tree, 'brief:input')
    expect(calls[calls.length - 1]?.args[0]).toEqual({ tab: 'browser', view: 'cats', open: ['tool'] })
  })

  test('step selector at the latest step has no 下一步; the brief shows deltas', () => {
    const { ctx } = fakeCtx()
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    expect(buttons(tree).some(b => b.props.key === 'step:next')).toBe(false)
    button(tree, 'step:prev')
    expect(button(tree, 'step:latest').props.variant).toBe('primary')
    const text = textOf(tree)
    expect(text).toContain('第 12 轮 · 第 60 步')
    expect(text).toContain('+') // the step's growth over the step before
  })

  test('turn grain: one option per turn, arrows say 轮', () => {
    const { ctx } = fakeCtx()
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui({ grain: 'turn', selected: 't4:17' }))
    const select = nodes(tree, 'Select').find(s => s.props.key === 'step:select')
    expect((select?.props.options as unknown[]).length).toBe(12)
    expect(select?.props.value).toBe('t4:20')
    expect(button(tree, 'step:prev').props.label).toBe('‹ 上一轮')
  })

  test('terminal: a sparkline instead of the trend SVG, no Select', () => {
    const { ctx } = fakeCtx(false, 50)
    const tree = renderOverview(ctx, seedLedger(), seedLive(), ui())
    expect(nodes(tree, 'Select').length).toBe(0)
    expect(textOf(tree)).toMatch(/[▁▂▃▄▅▆▇█]{10,}/)
  })

  test('empty ledger and no live composition: hints, no charts', () => {
    const { ctx } = fakeCtx()
    const tree = renderOverview(ctx, emptyLedger('s', T0), null, ui())
    const text = textOf(tree)
    expect(text).toContain('暂无 token 用量')
    expect(text).toContain('暂无耗时数据')
    expect(text).toContain('尚未统计当前上下文')
    expect(text).toContain('发起一轮对话后')
    expect(nodes(tree, 'Svg').length).toBe(0)
    expectUniqueKeys(tree)
  })

  test('settings help opens on press', () => {
    const { ctx, calls } = fakeCtx()
    const shut = renderOverview(ctx, seedLedger(), seedLive(), ui())
    press(shut, 'about:settings')
    expect(calls[0]).toEqual({ name: 'toggleIn', args: ['expanded', 'about:settings'] })
    const open = renderOverview(ctx, seedLedger(), seedLive(), ui({ expanded: ['about:settings'] }))
    const md = nodes(open, 'Markdown')
    expect(String(md[0]?.props.text)).toContain('pluginConfigs')
    expect(nodes(open, 'Link')[0]?.props.href).toBe('https://github.com/bowenliang123/dsh-context')
  })

  for (const columns of [40, 90, 125]) {
    test(`1500 steps stay within budget at ${columns} columns`, () => {
      const { ctx } = fakeCtx(true, columns)
      const tree = renderOverview(ctx, seedLedger(LIMITS.steps), seedLive(), ui({ curve: true }))
      expectBudget(tree)
      expectUniqueKeys(tree)
      const select = nodes(tree, 'Select').find(s => s.props.key === 'step:select')
      expect((select?.props.options as unknown[]).length).toBe(SELECT_MAX)
      for (const svg of nodes(tree, 'Svg')) expect(String(svg.props.source).length).toBeLessThanOrEqual(120_000)
    })
  }
})

// ---------------------------------------------------------------------------------------------
// 浏览器

// The row a Button heads: the nearest Box holding it, as Desktop paints it (label + Text siblings)
function rowOf(tree: unknown, key: string): string {
  let found: Node | undefined
  walk(tree, n => {
    if (found === undefined && n.type === 'Box' && childrenOf(n).some(c => (c as Node)?.type === 'Button' && (c as Node).props.key === key)) found = n
  })
  return textOf(found ?? button(tree, key))
}

function catRow(tree: unknown, c: Cat): string {
  return rowOf(tree, `cat:${c}`)
}

describe('browser', () => {
  for (const graphical of [true, false]) {
    test(`live: header, totals, bar, seven category rows (${graphical ? 'desktop' : 'terminal'})`, () => {
      const { ctx } = fakeCtx(graphical)
      const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ tab: 'browser' }))
      const text = wordsOf(tree)
      expect(text).toContain('当前 · 下一次请求')
      expect(text).toContain('估算合计 ≈')
      expect(text).toContain('实际 47.0k')
      expect(text).toContain('比前步')
      expect(text).toContain('分类')
      for (const c of CATS) button(tree, `cat:${c}`)
      expect(catRow(tree, 'system')).toContain('系统提示词')
      expect(catRow(tree, 'tool')).toContain('120 项')
      expect(nodes(tree, 'Svg').length).toBe(graphical ? 1 : 0)
      if (!graphical) expect(text).toContain('█')
      expectUniqueKeys(tree)
      expectWellFormed(tree)
      expectBudget(tree)
    })
  }

  test('live diff badges compare with the latest step', () => {
    const { ctx } = fakeCtx()
    const ledger = seedLedger()
    const live = seedLive()
    const last = ledger.steps[ledger.steps.length - 1] as Step
    const tree = renderBrowser(ctx, ledger, live, ui())
    const tool = catRow(tree, 'tool')
    const delta = live.parts.tool - last.parts.tool
    expect(delta).toBeGreaterThan(0)
    expect(tool).toContain(`+${fmtTokens(delta)}`)
    // unchanged rows carry no badge
    expect(catRow(tree, 'system')).not.toMatch(/[+−]/)
    expect(textOf(tree)).toContain(`对比 第 ${last.turn} 轮 · 第 ${last.step} 步`)
  })

  test('a step compares with the step before, or the last step of the previous turn', () => {
    const { ctx } = fakeCtx()
    const ledger = seedLedger()
    const byStep = renderBrowser(ctx, ledger, seedLive(), ui({ selected: 't7:33' }))
    expect(textOf(byStep)).toContain('对比 第 7 轮 · 第 32 步')
    expect(textOf(byStep)).toContain(HISTORY)
    const byTurn = renderBrowser(ctx, ledger, seedLive(), ui({ selected: 't7:33', baseline: 'turn' }))
    expect(textOf(byTurn)).toContain('对比 第 6 轮末步')
    // the compaction step shrank: red badges
    const compacted = renderBrowser(ctx, ledger, seedLive(), ui({ selected: 't7:31' }))
    expect(textOf(compacted)).toContain('−')
    // the first step has no step before: all of it is new
    const first = renderBrowser(ctx, ledger, seedLive(), ui({ selected: 't1:1' }))
    expect(textOf(first)).toContain('对比 空')
  })

  test('historical step: totals only, rows not pressable, no items', () => {
    const { ctx } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ selected: 't4:17', open: ['tool'] }))
    expect(buttons(tree).some(b => String(b.props.key).startsWith('cat:'))).toBe(false)
    expect(buttons(tree).some(b => String(b.props.key).startsWith('item:'))).toBe(false)
    expect(textOf(tree)).toContain('第 4 轮 · 第 17 步')
    const select = nodes(tree, 'Select').find(s => s.props.key === 'br:step:select')
    expect(select?.props.value).toBe('t4:17')
  })

  test('step selector: live is the newest option; picking a step selects it', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui())
    const select = nodes(tree, 'Select').find(s => s.props.key === 'br:step:select')
    expect(select?.props.value).toBe('live')
    ;(select?.props.onSelect as (v: string) => void)('t2:8')
    press(tree, 'br:step:prev')
    ;(select?.props.onSelect as (v: string) => void)('live')
    expect(calls.map(c => c.args[0])).toEqual(['t2:8', 't12:60', null])
  })

  test('baseline and view toggles', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui())
    press(tree, 'br:base:turn')
    press(tree, 'br:view:dna')
    press(tree, 'cat:inject')
    expect(calls).toEqual([
      { name: 'patchUi', args: [{ baseline: 'turn' }] },
      { name: 'patchUi', args: [{ view: 'dna' }] },
      { name: 'toggleIn', args: ['open', 'inject'] },
    ])
  })

  test('an open category pages its items', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tool'] }))
    const items = keysOf(tree).filter(k => k.startsWith('item:tool:'))
    expect(items.length).toBe(LIMITS.page)
    expect(textOf(tree)).toContain('1–40 / 共 120 项')
    expect(buttons(tree).some(b => b.props.key === 'page:tool:prev')).toBe(false)
    press(tree, 'page:tool:next')
    expect(calls[0]).toEqual({ name: 'patchUi', args: [{ pages: { tool: 1 } }] })

    const last = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tool'], pages: { tool: 2 } }))
    expect(textOf(last)).toContain('81–120 / 共 120 项')
    button(last, 'page:tool:prev')
    expect(buttons(last).some(b => b.props.key === 'page:tool:next')).toBe(false)
    expect(keysOf(last)).toContain('item:tool:120')
    expectBudget(last)
  })

  test('every category open at once stays within budget', () => {
    const { ctx } = fakeCtx()
    const all = [...CATS]
    const expanded = ['tool:1', 'tool:2', 'assistant:3', 'system:1', 'inject:4', 'deferred']
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: all, expanded }))
    expectBudget(tree)
    expectUniqueKeys(tree)
    expectWellFormed(tree)
    expect(textOf(tree)).toContain('按需加载（不计入）2 项')
  })

  test('search Input filters a category (desktop only)', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tool'], query: { tool: 'read' } }))
    const items = keysOf(tree).filter(k => k.startsWith('item:tool:'))
    expect(items.length).toBe(40)
    expect(textOf(tree)).toContain('共 60 项')
    const input = nodes(tree, 'Input').find(n => n.props.key === 'q:tool')
    ;(input?.props.onSubmit as (v: string) => void)('bash')
    expect(calls[0]?.args[0]).toEqual({ query: { tool: 'bash' }, pages: { tool: 0 } })

    const { ctx: term } = fakeCtx(false)
    expect(nodes(renderBrowser(term, seedLedger(), seedLive(), ui({ open: ['tool'] })), 'Input').length).toBe(0)
  })

  test('tool definitions sort by size or name; deferred tools listed apart', () => {
    const { ctx } = fakeCtx()
    const bySize = keysOf(renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tools'] }))).filter(k => k.startsWith('item:tools:'))
    const byName = keysOf(renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tools'], toolSort: 'name' }))).filter(k => k.startsWith('item:tools:'))
    expect(byName.slice(0, 3)).toEqual(['item:tools:1', 'item:tools:2', 'item:tools:3'])
    expect(bySize[0]).not.toBe('item:tools:1')
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tools'], expanded: ['deferred'] }))
    expect(textOf(tree)).toContain('mcp__jira__search [mcp:jira]')
    expect(textOf(tree)).toContain('[mcp:jira]')
    expect(textOf(tree)).toContain('[内置]')
  })

  test('assistant kind chips filter and toggle', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['assistant'], assistantKinds: ['answer'] }))
    expect(keysOf(tree).filter(k => k.startsWith('item:assistant:')).length).toBe(23)
    expect(button(tree, 'kind:answer').props.variant).toBe('primary')
    press(tree, 'kind:thinking')
    expect(calls[0]).toEqual({ name: 'toggleIn', args: ['assistantKinds', 'thinking'] })
  })

  test('a tool result expands as Markdown, 原文 switches to Code', () => {
    const { ctx, calls } = fakeCtx()
    const md = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tool'], expanded: ['tool:10'] }))
    expect(nodes(md, 'Markdown').length).toBe(1)
    expect(rowOf(md, 'item:tool:10')).toContain('错误')
    expect(rowOf(md, 'item:tool:9')).toContain('OK')
    press(md, 'raw:tool:10:raw')
    expect(calls[0]).toEqual({ name: 'toggleIn', args: ['rawResults', 'tool:10'] })
    const raw = renderBrowser(ctx, seedLedger(), seedLive(), ui({ open: ['tool'], expanded: ['tool:10'], rawResults: ['tool:10'] }))
    expect(nodes(raw, 'Code').length).toBe(1)
    expect(nodes(raw, 'Markdown').length).toBe(0)
  })

  test('long bodies are cut with a note', () => {
    const { ctx } = fakeCtx()
    const live = seedLive()
    const first = live.items.user[0] as Item
    live.items.user[0] = { ...first, body: 'x'.repeat(20_000), bodyKind: 'text' }
    const tree = renderBrowser(ctx, seedLedger(), live, ui({ open: ['user'], expanded: ['user:1'] }))
    expect(textOf(tree)).toContain('已截断')
  })

  test('DNA view: newest first, paged, with the strip', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), seedLive(), ui({ view: 'dna' }))
    const dna = keysOf(tree).filter(k => k.startsWith('dna:'))
    expect(dna.length).toBe(LIMITS.dnaPage)
    const text = textOf(tree)
    expect(text).toContain('#235 ')
    expect(text.indexOf('#235 ')).toBeLessThan(text.indexOf('#234 '))
    const strip = nodes(tree, 'Svg').find(s => String(s.props.alt).includes('DNA'))
    expect(strip?.props.isInteractive).toBe(true)
    press(tree, 'page:dna:next')
    expect(calls[0]).toEqual({ name: 'patchUi', args: [{ dnaPage: 1 }] })

    const last = renderBrowser(ctx, seedLedger(), seedLive(), ui({ view: 'dna', dnaPage: 3 }))
    const lastText = textOf(last)
    expect(lastText).toContain('45 个工具')
    expect(lastText).toContain('6 段')
    expectBudget(last)
    expectUniqueKeys(last)
  })

  test('no live composition: the latest step stands in, with a note', () => {
    const { ctx } = fakeCtx()
    const tree = renderBrowser(ctx, seedLedger(), null, ui())
    expect(textOf(tree)).toContain('当前上下文尚未统计')
    expect(buttons(tree).some(b => String(b.props.key).startsWith('cat:'))).toBe(false)
  })

  test('nothing recorded: an empty state', () => {
    const { ctx } = fakeCtx()
    const tree = renderBrowser(ctx, emptyLedger('s', T0), null, ui())
    expect(textOf(tree)).toContain('尚无上下文数据')
    expectUniqueKeys(tree)
  })
})

const HISTORY = '历史步骤仅显示分类合计；条目明细仅当前可用'

// keep the seed honest: parts sum to a positive prompt
test('seed sanity', () => {
  const s = seedLedger().steps[0] as Step
  expect(Object.values(s.parts).reduce((a, b) => a + b, 0)).toBeGreaterThan(0)
  expect(emptyParts().tool).toBe(0)
})
