// Adapted from dsh-context (Copyright 2025 bowenliang123, Apache-2.0).
// Modified for Claude Code session data and the cc-context panel.
// 命令 tab (Command Executions): the session's Bash calls with a summary, what needs attention,
// a program ranking, filters, sort, search and an expandable row per run. Pure: no `$`.

import type { RenderElement } from 'claude-code'

import { COMMAND_STATUS_LABEL } from '../schema'
import type { Command, CommandStatus, Ledger, UiState } from '../schema'
import { fmtDuration } from '../model'
import { listPage, listPager, pagePatch, searchBox, sortPicker } from './files'
import { chip, column, cut, hint, row, section, tile, tiles, toggleGroup } from './kit'
import type { Ctx } from './kit'

export const SLOW_MS = 10_000
const ATTENTION_MIN_MS = 1000
const PROGRAM_CHIPS = 10
const OUTPUT_CHARS = 4000
const DETAIL_BUDGET = 40_000
const ROW_BUDGET_MIN = 800
const ROW_BUDGET_MAX = 12_000

const STATUS_COLOR: Record<CommandStatus, string> = {
  ok: 'success',
  failed: 'error',
  running: 'warning',
  denied: 'warning',
  background: 'inactive',
}
const FILTERS: ReadonlyArray<{ value: UiState['cmdFilter']; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'failed', label: '失败' },
  { value: 'slow', label: '慢（≥10s）' },
  { value: 'background', label: '后台' },
]
const SORTS: ReadonlyArray<{ value: UiState['cmdSort']; label: string }> = [
  { value: 'latest', label: '最近' },
  { value: 'slowest', label: '最慢' },
]

// ---------------------------------------------------------------------------------------------
// Figures (ported from dsh-context src/client/commands.ts: tallyOfCommands, attentionOf, programsOf)

export type CommandTally = { runs: number; failed: number; ms: number; background: number }

// Runs that finished (a running one is not counted yet), their failures and summed duration
export function tallyCommands(cmds: readonly Command[]): CommandTally {
  const t: CommandTally = { runs: 0, failed: 0, ms: 0, background: 0 }
  for (const c of cmds) {
    if (c.status === 'background') t.background += 1
    if (c.status === 'running') continue
    t.runs += 1
    if (c.status === 'failed') t.failed += 1
    t.ms += c.durationMs ?? 0
  }
  return t
}

export type Attention = {
  slowest?: { command: string; ms: number }
  failing?: { program: string; count: number }
  repeated?: { command: string; count: number }
  background?: number
}

export function attentionOf(cmds: readonly Command[]): Attention {
  const out: Attention = {}
  const failures = new Map<string, number>()
  const repeats = new Map<string, number>()
  let background = 0
  for (const c of cmds) {
    const ms = c.durationMs
    if (c.status !== 'running' && ms !== undefined && ms >= ATTENTION_MIN_MS && (out.slowest === undefined || ms > out.slowest.ms)) {
      out.slowest = { command: c.command, ms }
    }
    if (c.status === 'failed') failures.set(c.program, (failures.get(c.program) ?? 0) + 1)
    if (c.status === 'background') background += 1
    if (c.status !== 'running') repeats.set(c.command, (repeats.get(c.command) ?? 0) + 1)
  }
  for (const [program, count] of failures) {
    if (out.failing === undefined || count > out.failing.count) out.failing = { program, count }
  }
  for (const [command, count] of repeats) {
    if (count >= 2 && (out.repeated === undefined || count > out.repeated.count)) out.repeated = { command, count }
  }
  if (background > 0) out.background = background
  return out
}

export type ProgramCount = { name: string; count: number; failed: number }

export function programRanking(cmds: readonly Command[]): ProgramCount[] {
  const byName = new Map<string, ProgramCount>()
  for (const c of cmds) {
    const name = c.program || 'shell'
    const p = byName.get(name) ?? { name, count: 0, failed: 0 }
    p.count += 1
    if (c.status === 'failed') p.failed += 1
    byName.set(name, p)
  }
  return [...byName.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

export function matchesFilter(c: Command, filter: UiState['cmdFilter']): boolean {
  if (filter === 'failed') return c.status === 'failed'
  if (filter === 'slow') return (c.durationMs ?? 0) >= SLOW_MS
  if (filter === 'background') return c.status === 'background'
  return true
}

function matchesQuery(c: Command, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return [c.command, c.description ?? '', c.program].some(v => v.toLowerCase().includes(q))
}

export function visibleCommands(cmds: readonly Command[], ui: UiState): Command[] {
  const list = cmds.filter(
    c => matchesFilter(c, ui.cmdFilter) && (ui.cmdProgram === '' || c.program === ui.cmdProgram) && matchesQuery(c, ui.cmdQuery),
  )
  const latest = (a: Command, b: Command) => b.at - a.at || b.step - a.step
  const slowest = (a: Command, b: Command) => (b.durationMs ?? -1) - (a.durationMs ?? -1) || latest(a, b)
  return list.sort(ui.cmdSort === 'slowest' ? slowest : latest)
}

// ---------------------------------------------------------------------------------------------
// Drawing

// The first line of a command, cut to `max` characters
function oneLine(command: string, max: number): string {
  const first = command.trim().split('\n')[0] ?? ''
  return first.length > max ? `${first.slice(0, max - 1)}…` : first
}

// Up to two lines' worth of characters at the pane's width, newlines shown as ⏎
export function clampTwoLines(command: string, columns: number): string {
  const flat = command.trim().replace(/\s*\n\s*/g, ' ⏎ ')
  const max = Math.max(24, (columns - 4) * 2)
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function setFilter(ctx: Ctx, patch: Partial<UiState>): void {
  ctx.act.patchUi({ ...patch, ...pagePatch('cmdPage', 0) })
}

function summaryTiles(ctx: Ctx, t: CommandTally): RenderElement {
  const failed = t.runs > 0 ? `${((t.failed / t.runs) * 100).toFixed(1)}%` : '0%'
  return tiles(ctx, [
    tile(ctx, '运行', String(t.runs)),
    tile(ctx, '总耗时', fmtDuration(t.ms)),
    tile(ctx, '失败', failed),
    tile(ctx, '后台', String(t.background)),
  ])
}

function attentionList(ctx: Ctx, a: Attention): RenderElement | null {
  const { Box, Text } = ctx.els
  const items: string[] = []
  if (a.slowest !== undefined) items.push(`最慢一次：${oneLine(a.slowest.command, 60)}（${fmtDuration(a.slowest.ms)}）`)
  if (a.failing !== undefined) items.push(`失败最多的程序：${a.failing.program}（${a.failing.count} 次）`)
  if (a.repeated !== undefined) items.push(`重复最多的命令：${oneLine(a.repeated.command, 60)}（×${a.repeated.count}）`)
  if (a.background !== undefined) items.push(`后台运行：${a.background} 个`)
  if (items.length === 0) return null
  return (
    <Box flexDirection="column">
      <Text weight="medium">需要留意</Text>
      {items.map(item => (
        <Text size="footnote" color="inactive" wrap="wrap">
          {`·  ${item}`}
        </Text>
      ))}
    </Box>
  )
}

function programChips(ctx: Ctx, cmds: readonly Command[], ui: UiState): RenderElement {
  const ranking = programRanking(cmds)
  const shown = ranking.slice(0, PROGRAM_CHIPS)
  const rest = ranking.length - shown.length
  const chips = shown.map(p =>
    chip(ctx, `${p.name} ×${p.count}`, {
      key: `cmd:prog:${p.name}`,
      active: ui.cmdProgram === p.name,
      onPress: () => setFilter(ctx, { cmdProgram: ui.cmdProgram === p.name ? '' : p.name }),
    }),
  )
  return row(ctx, [...chips, rest > 0 ? hint(ctx, `其他 +${rest}`) : null])
}

function statusText(c: Command): string {
  const exit = c.exitCode !== undefined && c.exitCode !== 0 ? `（退出码 ${c.exitCode}）` : ''
  return COMMAND_STATUS_LABEL[c.status] + exit
}

// Characters one expanded run may draw (command + output): the open rows of a page share part of
// the pane's ~80k text budget; with few open, the whole command and a 4k output preview show
function detailBudget(openOnPage: number): number {
  return Math.max(ROW_BUDGET_MIN, Math.min(ROW_BUDGET_MAX, Math.floor(DETAIL_BUDGET / Math.max(1, openOnPage))))
}

function details(ctx: Ctx, c: Command, budget: number): RenderElement {
  const { Box, Code, Text } = ctx.els
  const half = Math.floor(budget / 2)
  return (
    <Box flexDirection="column" paddingLeft={2} rowGap={1}>
      <Code language="bash" source={cut(c.command, half)} />
      {c.description === undefined ? null : (
        <Text size="caption" wrap="wrap">
          {`说明：${c.description}`}
        </Text>
      )}
      {c.outputPreview === undefined ? hint(ctx, '没有输出') : <Code source={cut(c.outputPreview, Math.min(OUTPUT_CHARS, half))} />}
    </Box>
  )
}

// The id a run is opened by: its tool_use id, or where it has none its time and step
export function commandId(c: Command): string {
  return c.toolUseId || `${c.at}:${c.step}`
}

function commandRow(ctx: Ctx, c: Command, budget: number | null): RenderElement {
  const { Box, Button, Text } = ctx.els
  const id = commandId(c)
  const isOpen = budget !== null
  const meta = [c.durationMs === undefined ? '—' : fmtDuration(c.durationMs), `第 ${c.step} 步`, statusText(c)]
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" columnGap={1} alignItems="flex-start">
        <Text color={STATUS_COLOR[c.status]} size="footnote">
          ●
        </Text>
        <Box flexGrow={1} flexShrink={1}>
          <Text mono size="footnote" wrap="wrap">
            {clampTwoLines(c.command, ctx.columns)}
          </Text>
        </Box>
      </Box>
      <Box flexDirection="row" columnGap={1} paddingLeft={2} alignItems="center">
        <Text color="inactive" size="footnote" tabular>
          {meta.join(' · ')}
        </Text>
        <Button key={`cmd:${id}`} plain dimColor label={isOpen ? '收起' : '详情'} onPress={() => ctx.act.toggleIn('cmdOpen', id)} />
      </Box>
      {budget === null ? null : details(ctx, c, budget)}
    </Box>
  )
}

export function renderCommands(ctx: Ctx, ledger: Ledger, ui: UiState): RenderElement {
  const cmds = ledger.commands
  if (cmds.length === 0) {
    return section(ctx, 'commands', '命令执行', null, hint(ctx, '还没有命令执行。Bash 工具的每次调用会记录在这里：耗时、状态、输出预览。'))
  }
  const list = visibleCommands(cmds, ui)
  const page = listPage(ui, 'cmdPage', list)
  const open = new Set(ui.cmdOpen)
  const budget = detailBudget(page.items.filter(c => open.has(commandId(c))).length)
  const controls = row(ctx, [
    toggleGroup(ctx, 'cmd:filter', FILTERS, ui.cmdFilter, f => setFilter(ctx, { cmdFilter: f })),
    sortPicker(ctx, 'cmd:sort', SORTS, ui.cmdSort, s => setFilter(ctx, { cmdSort: s })),
  ])
  const search = searchBox(ctx, 'cmd:query', ui.cmdQuery, '搜索命令、说明或程序，回车确认', q => setFilter(ctx, { cmdQuery: q }))
  const programNote = ui.cmdProgram === '' ? null : hint(ctx, `只看程序：${ui.cmdProgram}（再点一次取消）`)
  const rows =
    page.items.length === 0
      ? hint(ctx, '没有符合筛选的命令')
      : column(ctx, page.items.map(c => commandRow(ctx, c, open.has(commandId(c)) ? budget : null)))

  const total = ledger.toolTally.Bash ?? 0
  const capNote = total > cmds.length ? hint(ctx, `共 ${total} 次运行，以下统计和列表只含最近 ${cmds.length} 次`) : null

  const tally = tallyCommands(cmds)
  return section(ctx, 'commands', '命令执行', null, [
    summaryTiles(ctx, tally),
    capNote,
    attentionList(ctx, attentionOf(cmds)),
    programChips(ctx, cmds, ui),
    programNote,
    controls,
    search,
    rows,
    listPager(ctx, 'cmdPage', page, list.length),
  ])
}
