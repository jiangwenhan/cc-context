import { describe, expect, test } from 'claude-code/testing'
import type { RenderElement } from 'claude-code'

import { LIMITS, defaultUi, emptyLedger, emptyParts } from '../schema'
import type { AgentRecord, Command, CommandStatus, Composition, CtxEvent, EventKind, FileOp, FileOpKind, Insights, Ledger, SessionSummary, Step, UiState } from '../schema'
import { dayKey } from '../model'
import type { Actions, Ctx, Els } from './kit'
import { pxWidthOf } from './kit'
import { renderCommands, visibleCommands, attentionOf, tallyCommands, programRanking } from './commands'
import { renderEvents, eventCounts } from './events'
import { fileEntries,
  sortFiles, renderFiles } from './files'
import { fleetMembers, renderFleet, statusLabel } from './fleet'
import type { FleetAgent } from './fleet'
import { renderInsights, relativeTime } from './insights'

const NOW = new Date(2026, 9, 30, 12, 0, 0).getTime()
const DAY = 86_400_000
const CWD = '/Users/me/proj'

// ---------------------------------------------------------------------------------------------
// A fake element table: plain-object constructors, as $.ui.resolve hands out frozen data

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

function fakeCtx(graphical = true, columns = 60): { ctx: Ctx; calls: Call[] } {
  const calls: Call[] = []
  const record = (name: string) => (...args: unknown[]) => {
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
  if (Array.isArray(n)) return n.flatMap(childrenOf)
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

function textOf(n: unknown): string {
  if (typeof n === 'string' || typeof n === 'number') return String(n)
  if (n === null || n === undefined || typeof n === 'boolean') return ''
  if (Array.isArray(n)) return n.map(textOf).join('')
  const node = n as Node
  if (node.type === 'Button') return String(node.props.label ?? '')
  if (node.type === 'Code') return String(node.props.source ?? '')
  return childrenOf(node).map(textOf).join('')
}

function allText(tree: unknown): string {
  return nodes(tree, 'Text').map(textOf).join('\n') + '\n' + buttons(tree).map(b => b.props.label).join('\n')
}

function buttons(tree: unknown): Node[] {
  return nodes(tree, 'Button')
}

function button(tree: unknown, key: string): Node {
  const b = buttons(tree).find(n => n.props.key === key)
  if (b === undefined) throw new Error(`no Button keyed ${key}`)
  return b
}

function press(tree: unknown, key: string): void {
  ;(button(tree, key).props.onPress as (e: unknown) => void)({})
}

// Every Button has a key, no two share one, and every prop is plain data (no undefined values)
function wellFormed(tree: unknown): void {
  const keys = buttons(tree).map(b => b.props.key)
  expect(keys.every(k => typeof k === 'string' && k !== '')).toBe(true)
  expect(new Set(keys).size).toBe(keys.length)
  for (const b of buttons(tree)) expect(typeof b.props.label).toBe('string')
  walk(tree, n => {
    for (const [k, v] of Object.entries(n.props ?? {})) {
      if (v === undefined) throw new Error(`${n.type}.${k} is undefined`)
    }
  })
  const count = nodes(tree).length
  expect(count).toBeLessThan(1500)
}

function ui(patch: Partial<UiState> = {}): UiState {
  return { ...defaultUi(), ...patch }
}

// ---------------------------------------------------------------------------------------------
// Seeds

function ledgerWith(patch: Partial<Ledger>): Ledger {
  return { ...emptyLedger('sess-1', NOW - DAY), cwd: CWD, ...patch }
}

// 40 file ops over 12 paths (one outside the session folder), every kind
function seedFileOps(): FileOp[] {
  const kinds: FileOpKind[] = ['read', 'write', 'edit', 'search', 'image']
  return Array.from({ length: 40 }, (_, i) => {
    const p = i % 12
    const op = kinds[i % 5] ?? 'read'
    const path = p === 11 ? '/etc/hosts' : p === 10 ? `${CWD}/img/shot.png` : `${CWD}/src/file${p}.ts`
    return {
      at: NOW - (40 - i) * 60_000,
      step: i + 1,
      path,
      op,
      tool: { read: 'Read', write: 'Write', edit: 'Edit', search: 'Grep', image: 'Read' }[op],
      toolUseId: `fop${i}`,
      ...(op === 'write' ? { added: 10 } : {}),
      ...(op === 'edit' ? { added: 3, removed: 2 } : {}),
      ...(op === 'search' ? { hits: 5 } : {}),
      ...(i === 7 ? { isError: true } : {}),
    }
  })
}

// 30 commands: failures, background runs, slow ones, a repeated command, one denied, one running
function seedCommands(): Command[] {
  return Array.from({ length: 30 }, (_, i) => {
    const status: CommandStatus = i % 7 === 3 ? 'failed' : i % 9 === 4 ? 'background' : i === 29 ? 'running' : i === 13 ? 'denied' : 'ok'
    const program = ['git', 'npm', 'ls', 'python3', 'jq'][i % 5] ?? 'git'
    const command = i % 10 === 0 ? 'git status' : `${program} --run ${i}\n  --second-line ${'x'.repeat(i)}`
    return {
      at: NOW - (30 - i) * 60_000,
      step: i + 1,
      toolUseId: `cmd${i}`,
      command,
      program,
      status,
      ...(status !== 'running' ? { durationMs: i % 6 === 0 ? 12_000 + i * 100 : 200 + i * 10 } : {}),
      ...(status === 'failed' ? { exitCode: 1 } : {}),
      ...(i % 2 === 0 ? { description: `第 ${i} 条命令的说明` } : {}),
      ...(i % 3 === 0 ? { outputPreview: `output of ${i}\n${'line\n'.repeat(5)}` } : {}),
    }
  })
}

// 20 events of all five kinds
function seedEvents(): CtxEvent[] {
  const kinds: EventKind[] = ['inject', 'inject', 'compact', 'prune', 'switch', 'mode', 'inject']
  return Array.from({ length: 20 }, (_, i) => {
    const kind = kinds[i % kinds.length] ?? 'inject'
    const tokens = kind === 'inject' ? 1200 + i : kind === 'compact' || kind === 'prune' ? -(50_000 + i) : 0
    return { kind, at: NOW - (20 - i) * 60_000, turn: 1 + Math.floor(i / 4), step: i + 1, label: `事件 ${i}`, tokens, ...(i === 0 ? { detail: 'CLAUDE.md\n内容' } : {}) }
  })
}

// 6 agents in a tree: a → (b → (d), c), e, f (f known only to the ledger)
function seedAgents(): { agents: FleetAgent[]; recorded: Record<string, AgentRecord> } {
  const agents: FleetAgent[] = [
    { id: 'a', type: 'general-purpose', description: '主任务拆解', status: 'running' },
    { id: 'b', type: 'Explore', description: '探索代码', status: 'completed', parentId: 'a' },
    { id: 'c', type: 'Plan', description: '制定计划', status: 'waiting', parentId: 'a' },
    { id: 'd', type: 'Explore', description: '读文件', status: 'failed', parentId: 'b' },
    { id: 'e', type: 'reviewer', description: '代码评审', status: 'killed', name: 'rev' },
  ]
  const rec = (id: string, extra: Partial<AgentRecord> = {}): AgentRecord => ({
    id,
    type: 'x',
    description: `记录 ${id}`,
    status: 'completed',
    steps: 3,
    prompt: 30_000,
    output: 2000,
    lastPrompt: 12_000,
    startedAt: NOW - 600_000,
    endedAt: NOW - 300_000,
    ...extra,
  })
  return { agents, recorded: { a: rec('a', { endedAt: undefined as unknown as number }), b: rec('b'), f: rec('f', { type: 'old', status: 'completed' }) } }
}

// 25 session summaries across 60 days
function seedInsights(): Insights {
  const sessions: SessionSummary[] = Array.from({ length: 25 }, (_, i) => {
    const at = NOW - Math.round((i * 60) / 25) * DAY
    const tokens = 10_000 * (i + 1)
    return {
      sessionId: `s${i}`,
      title: `会话 ${i}`,
      cwd: `/Users/me/p${i}`,
      firstAt: at - 3_600_000,
      lastAt: at,
      turns: 3,
      steps: 9,
      toolCalls: 5,
      activeMs: 300_000,
      totals: { input: tokens * 0.1, cacheRead: tokens * 0.7, cacheWrite: tokens * 0.1, output: tokens * 0.1, thinking: 0 },
      context: tokens / 3,
      window: 1_000_000,
      parts: { ...emptyParts(), system: 3000, tools: 9000, user: 500, tool: 2000 },
      days: { [dayKey(at)]: { tokens, steps: 9, activeMs: 300_000 } },
      ...(i === 0 ? { costUsd: 0.42 } : {}),
    }
  })
  return { v: 1, sessions, updatedAt: NOW }
}

// ---------------------------------------------------------------------------------------------

describe('事件 tab', () => {
  const ledger = ledgerWith({ events: seedEvents() })

  test('chips carry counts, rows are newest first with icon, stamp and delta', () => {
    const { ctx } = fakeCtx()
    const tree = renderEvents(ctx, ledger, ui())
    wellFormed(tree)
    const counts = eventCounts(ledger.events)
    expect(button(tree, 'events:kind:inject').props.label).toBe(`注入 ${counts.inject}`)
    expect(button(tree, 'events:kind:compact').props.label).toBe(`压缩 ${counts.compact}`)
    expect(button(tree, 'events:kind:switch').props.label).toBe('切换')
    expect(button(tree, 'events:kind:all').props.variant).toBe('primary')
    const text = allText(tree)
    expect(text.indexOf('事件 19')).toBeLessThan(text.indexOf('事件 18'))
    expect(text).toContain('⊕ 事件 0')
    expect(text).toContain('✂ 事件 2')
    expect(text).toContain('第 1 轮 · 第 1 步')
    const deltas = nodes(tree, 'Text').filter(n => /^[+−]/.test(textOf(n)))
    expect(deltas.some(n => n.props.color === 'success')).toBe(true)
    expect(deltas.some(n => n.props.color === 'error')).toBe(true)
  })

  test('a kind filter shows only that kind; pressing a chip toggles and resets the page', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderEvents(ctx, ledger, ui({ eventKinds: ['compact'] }))
    expect(allText(tree)).not.toContain('事件 0')
    expect(allText(tree)).toContain('事件 2')
    expect(button(tree, 'events:kind:compact').props.variant).toBe('primary')
    press(tree, 'events:kind:prune')
    expect(calls[0]).toEqual({ name: 'toggleIn', args: ['eventKinds', 'prune'] })
    expect(calls[1]).toEqual({ name: 'patchUi', args: [{ eventPage: 0 }] })
  })

  test('empty ledger explains where events come from; terminal draws without Svg', () => {
    const { ctx } = fakeCtx(false)
    const tree = renderEvents(ctx, ledgerWith({}), ui())
    expect(allText(tree)).toContain('还没有上下文事件')
    expect(nodes(tree, 'Svg')).toHaveLength(0)
  })
})

describe('文件 tab', () => {
  const ledger = ledgerWith({ fileOps: seedFileOps() })

  test('aggregates per path with counts, line deltas and last step', () => {
    const entries = fileEntries(ledger.fileOps, CWD)
    expect(entries).toHaveLength(12)
    expect(entries.reduce((a, e) => a + e.total, 0)).toBe(40)
    const hosts = entries.find(e => e.path === '/etc/hosts')
    expect(hosts?.shown).toBe('/etc/hosts')
    const inside = entries.find(e => e.path === `${CWD}/src/file1.ts`)
    expect(inside?.shown).toBe('src/file1.ts')
  })

  test('chips filter with counts, rows show relative paths, newest first by default', () => {
    const { ctx } = fakeCtx()
    const tree = renderFiles(ctx, ledger, ui())
    wellFormed(tree)
    expect(button(tree, 'files:kind:read').props.label).toBe('读取 8')
    expect(button(tree, 'files:kind:image').props.label).toBe('图片 8')
    const rows = buttons(tree).filter(b => String(b.props.key).startsWith('file:'))
    expect(rows).toHaveLength(12)
    // the name leads the Button (Desktop cuts labels at their end); the folder is a caption below
    expect(String(rows[0]?.props.label)).toContain('file3.ts')
    expect(allText(tree)).toContain('src')
    expect(allText(tree)).not.toContain(`${CWD}/src`)
    expect(nodes(tree, 'Input')).toHaveLength(1)
    expect(nodes(tree, 'Select')[0]?.props.value).toBe('latest')
  })

  test('filter by kind, search, sort by path', () => {
    const { ctx } = fakeCtx()
    const images = renderFiles(ctx, ledger, ui({ fileOps: ['image'] }))
    const imageRows = buttons(images).filter(b => String(b.props.key).startsWith('file:'))
    const withImages = fileEntries(ledger.fileOps, CWD).filter(e => e.counts.image > 0)
    expect(imageRows).toHaveLength(withImages.length)
    expect(withImages.length).toBeLessThan(12)
    const searched = renderFiles(ctx, ledger, ui({ fileQuery: 'HOSTS' }))
    expect(buttons(searched).filter(b => String(b.props.key).startsWith('file:'))).toHaveLength(1)
    const byPath = renderFiles(ctx, ledger, ui({ fileSort: 'path' }))
    // sorted by the path as shown (relative inside the session's folder)
    const shown = sortFiles(fileEntries(ledger.fileOps, CWD), 'path').map(e => `file:${e.path}`)
    const keys = buttons(byPath).filter(b => String(b.props.key).startsWith('file:')).map(b => String(b.props.key))
    expect(keys).toEqual(shown)
    expect(sortFiles(fileEntries(ledger.fileOps, CWD), 'path').map(e => e.shown)).toEqual(
      [...fileEntries(ledger.fileOps, CWD).map(e => e.shown)].sort((a, b) => a.localeCompare(b)),
    )
  })

  test('expanding a path shows its operation log; pressing toggles fileOpen', () => {
    const { ctx, calls } = fakeCtx()
    const path = `${CWD}/src/file0.ts`
    const tree = renderFiles(ctx, ledger, ui({ fileOpen: [path] }))
    expect(String(button(tree, `file:${path}`).props.label).endsWith('⌄')).toBe(true)
    expect(allText(tree)).toContain('· 读取 · Read')
    press(tree, `file:${path}`)
    expect(calls[0]).toEqual({ name: 'toggleIn', args: ['fileOpen', path] })
  })

  test('pages 40 paths at a time', () => {
    const many: FileOp[] = Array.from({ length: 95 }, (_, i) => ({ at: NOW - i, step: i, path: `${CWD}/f${i}.ts`, op: 'read', tool: 'Read', toolUseId: `r${i}` }))
    const { ctx, calls } = fakeCtx()
    const first = renderFiles(ctx, ledgerWith({ fileOps: many }), ui())
    expect(buttons(first).filter(b => String(b.props.key).startsWith('file:'))).toHaveLength(LIMITS.page)
    expect(allText(first)).toContain('1–40 / 共 95 项')
    press(first, 'page:filePage:next')
    expect(calls[0]).toEqual({ name: 'patchUi', args: [{ filePage: 1 }] })
    const last = renderFiles(ctx, ledgerWith({ fileOps: many }), { ...ui(), filePage: 2 } as UiState)
    expect(buttons(last).filter(b => String(b.props.key).startsWith('file:'))).toHaveLength(15)
    wellFormed(last)
  })

  test('terminal: no Input/Select, sort as buttons', () => {
    const { ctx } = fakeCtx(false)
    const tree = renderFiles(ctx, ledger, ui({ fileQuery: 'src' }))
    expect(nodes(tree, 'Input')).toHaveLength(0)
    expect(nodes(tree, 'Select')).toHaveLength(0)
    expect(button(tree, 'files:sort:latest').props.variant).toBe('primary')
    expect(allText(tree)).toContain('搜索：src')
    wellFormed(tree)
  })
})

describe('命令 tab', () => {
  const ledger = ledgerWith({ commands: seedCommands() })

  test('summary, attention and program ranking', () => {
    const t = tallyCommands(ledger.commands)
    expect(t.runs).toBe(29)
    expect(t.failed).toBe(ledger.commands.filter(c => c.status === 'failed').length)
    expect(t.background).toBe(ledger.commands.filter(c => c.status === 'background').length)
    const a = attentionOf(ledger.commands)
    expect(a.slowest?.ms).toBe(Math.max(...ledger.commands.filter(c => c.status !== 'running').map(c => c.durationMs ?? 0)))
    expect(a.repeated).toEqual({ command: 'git status', count: 3 })
    expect(programRanking(ledger.commands)[0]?.count).toBe(6)

    const { ctx } = fakeCtx()
    const tree = renderCommands(ctx, ledger, ui())
    wellFormed(tree)
    const text = allText(tree)
    // the summary is four stat tiles: value first, its label under it
    expect(text).toContain(`${t.runs}\n运行`)
    expect(text).toContain('总耗时')
    expect(text).toContain('需要留意')
    expect(text).toContain('重复最多的命令：git status（×3）')
    expect(button(tree, 'cmd:prog:git').props.label).toBe('git ×6')
  })

  test('rows newest first with status dot colours and a two-line clamp', () => {
    const { ctx } = fakeCtx(true, 40)
    const tree = renderCommands(ctx, ledger, ui())
    const dots = nodes(tree, 'Text').filter(n => textOf(n) === '●').map(n => n.props.color)
    expect(dots[0]).toBe('warning')
    expect(dots).toContain('success')
    expect(dots).toContain('error')
    expect(dots).toContain('inactive')
    const mono = nodes(tree, 'Text').filter(n => n.props.mono === true).map(textOf)
    expect(mono.every(t => t.length <= (40 - 4) * 2)).toBe(true)
    expect(mono[0]).toContain('⏎')
  })

  test('filters, program filter, sort and search', () => {
    const failed = visibleCommands(ledger.commands, ui({ cmdFilter: 'failed' }))
    expect(failed.every(c => c.status === 'failed')).toBe(true)
    const slow = visibleCommands(ledger.commands, ui({ cmdFilter: 'slow' }))
    expect(slow.length).toBeGreaterThan(0)
    expect(slow.every(c => (c.durationMs ?? 0) >= 10_000)).toBe(true)
    const bg = visibleCommands(ledger.commands, ui({ cmdFilter: 'background' }))
    expect(bg.every(c => c.status === 'background')).toBe(true)
    const slowest = visibleCommands(ledger.commands, ui({ cmdSort: 'slowest' }))
    expect((slowest[0]?.durationMs ?? 0) >= (slowest[1]?.durationMs ?? 0)).toBe(true)
    const jq = visibleCommands(ledger.commands, ui({ cmdProgram: 'jq' }))
    expect(jq.every(c => c.program === 'jq')).toBe(true)
    expect(visibleCommands(ledger.commands, ui({ cmdQuery: '第 4 条' }))).toHaveLength(1)

    const { ctx, calls } = fakeCtx()
    const tree = renderCommands(ctx, ledger, ui())
    press(tree, 'cmd:prog:npm')
    expect(calls[0]).toEqual({ name: 'patchUi', args: [{ cmdProgram: 'npm', cmdPage: 0 }] })
    press(tree, 'cmd:filter:failed')
    expect(calls[1]).toEqual({ name: 'patchUi', args: [{ cmdFilter: 'failed', cmdPage: 0 }] })
  })

  test('expanding shows the full command as bash, the description and the output', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderCommands(ctx, ledger, ui({ cmdOpen: ['cmd12'] }))
    const codes = nodes(tree, 'Code')
    expect(codes[0]?.props.language).toBe('bash')
    expect(String(codes[0]?.props.source)).toContain('--second-line')
    expect(String(codes[1]?.props.source)).toContain('output of 12')
    expect(allText(tree)).toContain('说明：第 12 条命令的说明')
    press(tree, 'cmd:cmd12')
    expect(calls[0]).toEqual({ name: 'toggleIn', args: ['cmdOpen', 'cmd12'] })
  })

  test('pages 40 runs at a time', () => {
    const many = Array.from({ length: 85 }, (_, i): Command => ({ at: NOW - i, step: i, toolUseId: `m${i}`, command: `echo ${i}`, program: 'echo', status: 'ok', durationMs: 5 }))
    const { ctx } = fakeCtx()
    const tree = renderCommands(ctx, ledgerWith({ commands: many }), ui())
    expect(buttons(tree).filter(b => String(b.props.key).startsWith('cmd:m'))).toHaveLength(LIMITS.page)
    expect(allText(tree)).toContain('1–40 / 共 85 项')
    wellFormed(tree)
  })
})

describe('编队 tab', () => {
  const { agents, recorded } = seedAgents()
  const ledger = ledgerWith({ agents: recorded, turns: 3, steps: [] as Step[] })
  const live = { model: 'claude-opus-5', used: 73_700, window: 1_000_000 } as unknown as Composition

  test('tree order by parentId with depth', () => {
    const members = fleetMembers(agents, recorded)
    expect(members.map(m => `${m.id}:${m.depth}`)).toEqual(['a:0', 'b:1', 'd:2', 'c:1', 'f:0', 'e:0'])
    expect(members.find(m => m.id === 'f')?.isListed).toBe(false)
  })

  test('cards: main agent with model and window share, Chinese statuses, 查看对话 per listed agent', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderFleet(ctx, ledger, agents, live)
    wellFormed(tree)
    const text = allText(tree)
    expect(text).toContain('主 Agent')
    expect(text).toContain('claude-opus-5 · ')
    expect(text).toContain('73.7k / 1.0M')
    expect(text).toContain('7.4% 窗口')
    for (const label of ['运行中', '已完成', '等待中', '失败', '已终止']) expect(text).toContain(label)
    expect(text).toContain('仅显示记录')
    const views = buttons(tree).filter(b => String(b.props.key).startsWith('fleet:view:'))
    expect(views.map(b => b.props.label)).toEqual(Array(5).fill('查看对话 ›'))
    press(tree, 'fleet:view:d')
    expect(calls[0]).toEqual({ name: 'viewAgent', args: ['d'] })
    const indents = nodes(tree, 'Box').map(n => n.props.marginLeft).filter(v => typeof v === 'number')
    expect(Math.max(...(indents as number[]))).toBe(6)
  })

  test('status labels cover every AgentStatus', () => {
    const map = { pending: '排队', running: '运行中', waiting: '等待中', idle: '空闲', completed: '已完成', failed: '失败', killed: '已终止' }
    for (const [k, v] of Object.entries(map)) expect(statusLabel(k)).toBe(v)
  })

  test('no subagents', () => {
    const { ctx } = fakeCtx(false)
    const tree = renderFleet(ctx, ledgerWith({}), [], null)
    expect(allText(tree)).toContain('没有子 Agent')
    wellFormed(tree)
  })
})

describe('洞察 tab', () => {
  const insights = seedInsights()

  test('KPI tiles, range buttons, charts and the session list', () => {
    const { ctx } = fakeCtx()
    const tree = renderInsights(ctx, insights, ui({ range: '30d' }))
    wellFormed(tree)
    const text = allText(tree)
    for (const label of ['会话数', '计费 token', '缓存命中', '轮次', '工具调用', '活跃时长', '费用']) expect(text).toContain(label)
    expect(button(tree, 'ins:range:30d').props.variant).toBe('primary')
    expect(button(tree, 'ins:import').props.label).toBe('导入历史会话')
    const svgs = nodes(tree, 'Svg')
    expect(svgs.length).toBeGreaterThanOrEqual(3)
    expect(svgs.every(s => String(s.props.source).startsWith('<svg'))).toBe(true)
    // 30 days back from today: sessions 0..12 (days 0, 2, 5, ... 29)
    expect(text).toContain('会话（13）')
    expect(text).toContain('万')
  })

  test('range, sort and search presses; import calls the action', () => {
    const { ctx, calls } = fakeCtx()
    const tree = renderInsights(ctx, insights, ui())
    press(tree, 'ins:range:all')
    expect(calls[0]).toEqual({ name: 'patchUi', args: [{ range: 'all', insightPage: 0 }] })
    ;(nodes(tree, 'Select')[0]?.props.onSelect as (v: string) => void)('tokens')
    expect(calls[1]).toEqual({ name: 'patchUi', args: [{ insightSort: 'tokens', insightPage: 0 }] })
    ;(nodes(tree, 'Input')[0]?.props.onSubmit as (v: string) => void)('  会话 1 ')
    expect(calls[2]).toEqual({ name: 'patchUi', args: [{ insightQuery: '会话 1', insightPage: 0 }] })
    press(tree, 'ins:import')
    expect(calls[3]).toEqual({ name: 'importHistory', args: [] })
  })

  test('the list pages 20 at a time and filters by query', () => {
    const { ctx } = fakeCtx()
    const all = renderInsights(ctx, insights, ui({ range: 'all' }))
    expect(allText(all)).toContain('1–20 / 共 25 项')
    const found = renderInsights(ctx, insights, ui({ range: 'all', insightQuery: 'p2' }))
    // p2, p20…p24
    expect(allText(found)).toContain('会话（6）')
  })

  test('empty: explains how data gets there', () => {
    const { ctx } = fakeCtx()
    const tree = renderInsights(ctx, { v: 1, sessions: [], updatedAt: 0 }, ui())
    expect(allText(tree)).toContain('导入历史会话')
    expect(allText(tree)).toContain('跨会话洞察')
    expect(renderInsights(ctx, undefined, ui())).toBeDefined()
  })

  test('terminal: text bars and glyph heatmap, no Svg', () => {
    const { ctx } = fakeCtx(false, 50)
    const tree = renderInsights(ctx, insights, ui())
    expect(nodes(tree, 'Svg')).toHaveLength(0)
    const text = allText(tree)
    expect(text).toContain('█')
    expect(text).toContain('今天')
    expect(text).toMatch(/^一 /m)
    wellFormed(tree)
  })

  test('relative time', () => {
    expect(relativeTime(NOW - 10_000, NOW)).toBe('刚刚')
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe('5 分钟前')
    expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe('3 小时前')
    expect(relativeTime(NOW - 2 * DAY, NOW)).toBe('2 天前')
  })
})

describe('node caps at the stored limits', () => {
  test('full pages with every row expanded stay under 1500 nodes', () => {
    const fileOps = Array.from({ length: LIMITS.fileOps }, (_, i): FileOp => ({ at: NOW - i, step: i, path: `${CWD}/f${i % 300}.ts`, op: 'edit', added: 2, removed: 1, tool: 'Edit', toolUseId: `e${i}` }))
    const commands = Array.from({ length: LIMITS.commands }, (_, i): Command => ({ at: NOW - i, step: i, toolUseId: `k${i}`, command: `make ${i}`, description: 'd', program: `p${i % 40}`, status: i % 3 === 0 ? 'failed' : 'ok', durationMs: i * 50, outputPreview: 'o'.repeat(5000) }))
    const events = Array.from({ length: LIMITS.events }, (_, i): CtxEvent => ({ kind: 'inject', at: NOW - i, turn: 1, step: i, label: `注入 ${i}`, detail: 'x', tokens: 10 }))
    const ledger = ledgerWith({ fileOps, commands, events })
    const openAll = ui({ fileOpen: fileOps.map(f => f.path), cmdOpen: commands.map(c => c.toolUseId) })
    const agents: FleetAgent[] = Array.from({ length: 120 }, (_, i) => ({ id: `a${i}`, type: 't', description: 'd', status: 'running', ...(i > 0 ? { parentId: `a${i - 1}` } : {}) }))
    for (const graphical of [true, false]) {
      const { ctx } = fakeCtx(graphical)
      for (const tree of [
        renderFiles(ctx, ledger, openAll),
        renderCommands(ctx, ledger, openAll),
        renderEvents(ctx, ledger, openAll),
        renderFleet(ctx, ledger, agents, null),
        renderInsights(ctx, seedInsights(), ui({ range: 'all' })),
      ]) {
        wellFormed(tree)
        expect(JSON.stringify(tree).length).toBeLessThan(80_000)
      }
    }
  })
})
