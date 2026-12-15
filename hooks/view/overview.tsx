// Adapted from dsh-context (Copyright 2025 bowenliang123, Apache-2.0).
// Modified for Claude Code session data and the cc-context panel.
// The top bar and the 概览 tab (SPEC §4): context stats, the token and timing donuts, the current
// context, the trend with its step selector and step brief, plugin info. Pure: data in, tree out.

import type { RenderChildren, RenderElement } from 'claude-code'

import type { CcStatus } from '../../types'
import {
  BILLED_COLOR,
  BILLED_KEYS,
  BILLED_LABEL,
  CATS,
  CAT_COLOR,
  CAT_LABEL,
  EVENT_LABEL,
  FREE_COLOR,
  LIMITS,
  PLUGIN,
  REPO_URL,
  SPAN_COLOR,
  SPAN_KINDS,
  SPAN_LABEL,
  TABS,
  TAB_LABEL,
  VERSION,
} from '../schema'
import type { Cat, Composition, FileOpKind, Ledger, Parts, Section, Step, UiState } from '../schema'
import {
  billedParts,
  cacheHit,
  fmtClock,
  fmtDuration,
  fmtPct,
  fmtTokens,
  timingSpans,
  sumParts,
  timingBuckets,
  trendBars,
} from '../model'
import type { Timing, TrendBar } from '../model'
import { overviewRibbonSvg, rankedBarsSvg, segmentedBarSvg, timingStripSvg, trendSvg } from './svg'
import {
  badge,
  barColumns,
  chip,
  clamp,
  clean,
  column,
  compactMarks,
  compositionBar,
  grid,
  hero,
  hint,
  innerWidth,
  isGraphical,
  legendRow,
  picker,
  primary,
  row,
  section,
  space,
  svgOrText,
  textBar,
  tile,
  tiles,
  toggleGroup,
} from './kit'
import type { Ctx } from './kit'

const TOP_TOOLS = 8
const TOP_PROGRAMS = 6
// The trend's axes take this much of the chart's width (labels left, curve labels right)
const TREND_AXES_PX = 44
const TREND_CURVE_PX = 34
// SVG source budget (the renderer caps a tree at 262144 characters, Svg sources included): a
// trend bar is ~600 characters, so bars narrower than this page instead; the strip and the
// ribbon get one band per this many px
const MIN_BAR_PX = 8
const STRIP_PX_PER_BAND = 6
const RIBBON_PX_PER_BAND = 3
const SPARK = '▁▂▃▄▅▆▇█'
const ESTIMATE_NOTE =
  '估算口径：系统提示词 ≈2.43 字符/token，工具定义 ≈4.28，消息 ≈2.31，中日韩字符 ≈1.16 token/字；分类按实际用量等比校准。'
const SETTINGS_HELP = [
  '在配置菜单中修改，或写入 `~/.claude/settings.json` 的 `pluginConfigs` → `cc-context`：',
  '',
  '- `autoOpen`：`off` | `desktop`，会话开始时自动打开面板',
  '- `breakdown`：`summary` | `full`，当前上下文的统计方式（`full` 会发送计数请求）',
  '- `trendDefault`：`step` | `turn`，趋势图默认粒度',
  '- `insights`：`on` | `off`，是否记录跨会话洞察',
  '',
  '命令：`/ctx` 打开 · `/ctx status` 文字摘要 · `/ctx full` 精确统计后打开 · `/ctx close` 关闭',
].join('\n')

// ---------------------------------------------------------------------------------------------
// Top bar

// Tabs, then status and the 刷新 button; 补全历史 when `gap` (see historyGap)
export function renderTopBar(ctx: Ctx, ui: UiState, status: CcStatus, updatedAt: number, gap = false): RenderElement {
  const { Box, Button } = ctx.els
  const tabs = TABS.map(t => (
    <Button key={`tab:${t}`} label={TAB_LABEL[t]} {...primary(ui.tab === t)} onPress={() => ctx.act.setTab(t)} />
  ))
  const actions = [
    gap ? <Button key="backfill" label="补全历史" onPress={() => ctx.act.backfill()} /> : null,
    <Button key="refresh" label="刷新" onPress={() => ctx.act.refresh()} />,
  ]

  return (
    <Box flexDirection="column" rowGap={space(ctx)}>
      {row(ctx, tabs)}
      <Box flexDirection="row" flexWrap="wrap" justifyContent="space-between" alignItems="center" columnGap={1}>
        {statusLine(ctx, status, updatedAt)}
        {row(ctx, actions)}
      </Box>
    </Box>
  )
}

// Whether the ledger misses steps the session had before recording began: no backfill merged
// yet, and the first recorded step is not the session's first
export function historyGap(ledger: Ledger): boolean {
  if (ledger.backfilledThrough !== undefined) return false
  const first = ledger.steps[0]
  if (first === undefined) return ledger.turns > 0

  return first.turn > 1 || first.step > ledger.droppedSteps + 1
}

function statusLine(ctx: Ctx, status: CcStatus, updatedAt: number): RenderElement {
  const { Text } = ctx.els
  const time = updatedAt > 0 ? `更新于 ${fmtClock(updatedAt)}` : '尚无数据'

  return (
    <Text size="caption">
      {status.busy !== null ? <Text color="warning">{`⟳ ${status.busy} · `}</Text> : null}
      {status.error !== null ? <Text color="error">{`${status.error} · `}</Text> : null}
      {status.note !== null ? <Text dimColor>{`${status.note} · `}</Text> : null}
      <Text dimColor>{time}</Text>
    </Text>
  )
}

// ---------------------------------------------------------------------------------------------
// The tab

export function renderOverview(ctx: Ctx, ledger: Ledger, live: Composition | null, ui: UiState): RenderElement {
  const { Box } = ctx.els
  const shut = (s: Section) => ui.collapsed.includes(s)
  const timing = timingBuckets(ledger.steps, ledger.spans)

  return (
    <Box flexDirection="column" rowGap={space(ctx)}>
      {section(ctx, 'stats', '上下文统计', null, () => statsBody(ctx, ledger, live), shut('stats'))}
      {section(ctx, 'tokens', 'Token 统计', cacheLabel(ctx, ledger), () => tokensBody(ctx, ledger), shut('tokens'))}
      {section(ctx, 'timing', '耗时统计', tpsLabel(ctx, timing), () => timingBody(ctx, ledger, timing), shut('timing'))}
      {section(ctx, 'current', '当前上下文', modelLabel(ctx, ledger, live), () => currentBody(ctx, ledger, live), shut('current'))}
      {section(ctx, 'trend', '上下文趋势', trendControls(ctx, ui), () => trendBody(ctx, ledger, ui), shut('trend'))}
      {section(ctx, 'about', '插件信息', null, () => aboutBody(ctx, ui), shut('about'))}
    </Box>
  )
}

// ---------------------------------------------------------------------------------------------
// 上下文统计

function statsBody(ctx: Ctx, ledger: Ledger, live: Composition | null): RenderChildren {
  const events = countBy(ledger.events, e => e.kind)
  const kinds = ['inject', 'compact', 'prune'] as const
  const eventChips = kinds.map(k =>
    chip(ctx, `${EVENT_LABEL[k]} ${events.get(k) ?? 0}`, {
      key: `stats:event:${k}`,
      onPress: () => ctx.act.patchUi({ tab: 'events', eventKinds: [k] }),
    }),
  )
  const eventTotal = kinds.reduce((a, k) => a + (events.get(k) ?? 0), 0)

  return column(ctx, [
    tiles(ctx, [
      tile(ctx, '轮次', String(ledger.turns)),
      tile(ctx, '步数', String(ledger.steps.length + ledger.droppedSteps)),
      tile(ctx, '模型回复', String(ledger.answers)),
      tile(ctx, '技能加载', String(ledger.skillLoads.length)),
    ]),
    statRow(ctx, '上下文事件', String(eventTotal), eventChips),
    ioRow(ctx, ledger),
    toolRow(ctx, ledger),
    commandRow(ctx, ledger),
    fleetRow(ctx, ledger, live),
  ])
}

// "工具调用  96   Read 30 · Bash 22 · …": the label in a fixed column, the total, then the parts as
// quiet text buttons (each opens the tab or filter it names)
function statRow(ctx: Ctx, label: string, total: string, chips: RenderChildren[]): RenderElement {
  const { Box, Text } = ctx.els

  return (
    <Box flexDirection="row" alignItems="flex-start" columnGap={1}>
      {/* five CJK labels take ten terminal cells */}
      <Box flexShrink={0} width={isGraphical(ctx) ? 8 : 11}>
        <Text color="inactive">{label}</Text>
      </Box>
      <Box flexShrink={0} minWidth={6}>
        <Text weight="medium" tabular>
          {total}
        </Text>
      </Box>
      <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={0} flexGrow={1} flexShrink={1}>
        {chips.length > 0 ? chips : hint(ctx, '暂无')}
      </Box>
    </Box>
  )
}

function ioRow(ctx: Ctx, ledger: Ledger): RenderElement {
  const ops = countBy(ledger.fileOps, o => o.op)
  const n = (...kinds: FileOpKind[]) => kinds.reduce((a, k) => a + (ops.get(k) ?? 0), 0)
  const toFiles = (fileOps: FileOpKind[]) => () => ctx.act.patchUi({ tab: 'files', fileOps })
  const entries: Array<[string, number, string, () => void]> = [
    ['用户', ledger.humanInputs, 'user', () => ctx.act.patchUi({ tab: 'browser', selected: null, view: 'cats', open: ['user'] })],
    ['读取', n('read'), 'read', toFiles(['read'])],
    ['写入', n('write', 'edit'), 'write', toFiles(['write', 'edit'])],
    ['搜索', n('search'), 'search', toFiles(['search'])],
    ['图片', n('image'), 'image', toFiles(['image'])],
  ]
  const total = entries.reduce((a, [, count]) => a + count, 0)
  const chips = entries.map(([label, count, id, onPress]) => chip(ctx, `${label} ${count}`, { key: `stats:io:${id}`, onPress }))

  return statRow(ctx, '输入输出', String(total), chips)
}

function toolRow(ctx: Ctx, ledger: Ledger): RenderElement {
  const ranked = Object.entries(ledger.toolTally).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const total = ranked.reduce((a, [, count]) => a + count, 0)
  const toBrowser = (name?: string) => () =>
    ctx.act.patchUi({ tab: 'browser', selected: null, view: 'cats', open: ['tool'], query: name === undefined ? {} : { tool: name } })
  const chips = ranked
    .slice(0, TOP_TOOLS)
    .map(([name, count]) => chip(ctx, `${shortTool(name)} ${count}`, { key: `stats:tool:${name}`, onPress: toBrowser(name) }))
  const rest = ranked.length - TOP_TOOLS
  if (rest > 0) chips.push(chip(ctx, `其他 +${rest}`, { key: 'stats:tool:more', onPress: toBrowser() }))

  return statRow(ctx, '工具调用', String(total), chips)
}

function commandRow(ctx: Ctx, ledger: Ledger): RenderElement {
  const programs = [...countBy(ledger.commands, c => c.program)].filter(([p]) => p !== '')
  programs.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const chips = programs.slice(0, TOP_PROGRAMS).map(([program, count]) =>
    chip(ctx, `${program} ${count}`, {
      key: `stats:cmd:${program}`,
      onPress: () => ctx.act.patchUi({ tab: 'commands', cmdProgram: program }),
    }),
  )
  const rest = programs.length - TOP_PROGRAMS
  if (rest > 0) chips.push(chip(ctx, `其他 +${rest}`, { key: 'stats:cmd:more', onPress: () => ctx.act.setTab('commands') }))

  // the list keeps the newest runs only; the tool tally counts every Bash call
  const runs = Math.max(ledger.commands.length, ledger.toolTally.Bash ?? 0)
  return statRow(ctx, '命令执行', String(runs), chips)
}

// Billed tokens of this agent and of its subagents (ported from dsh-context statsContext.tsx)
function fleetRow(ctx: Ctx, ledger: Ledger, live: Composition | null): RenderElement {
  const t = ledger.totals
  const own = t.input + t.cacheRead + t.cacheWrite + t.output
  const agents = Object.values(ledger.agents)
  const subs = agents.reduce((a, g) => a + g.prompt + g.output, 0)
  const toFleet = () => ctx.act.setTab('fleet')
  const context = live?.used ?? ledger.steps[ledger.steps.length - 1]?.prompt ?? 0
  const chips = [
    chip(ctx, `当前 Agent ${fmtTokens(own)}`, { key: 'stats:fleet:main', onPress: toFleet }),
    agents.length > 0 ? chip(ctx, `子 Agent × ${agents.length} ${fmtTokens(subs)}`, { key: 'stats:fleet:subs', onPress: toFleet }) : null,
    context > 0 ? hint(ctx, `上下文 ${fmtTokens(context)}`) : null,
  ]

  return statRow(ctx, '编队', fmtTokens(own + subs), chips)
}

// ---------------------------------------------------------------------------------------------
// Token 统计

function cacheLabel(ctx: Ctx, ledger: Ledger): RenderChildren {
  const { Text } = ctx.els
  const t = ledger.totals
  if (t.input + t.cacheRead + t.cacheWrite <= 0) return null

  return (
    <Text size="footnote" color="inactive">
      {'缓存命中 '}
      <Text color="text" weight="medium">
        {fmtPct(cacheHit(t), 2, true)}
      </Text>
    </Text>
  )
}

type Slice = { label: string; value: number; color: string }

// The billed total leads; its parts compared as ranked bars, largest first (the dataviz form for
// "which part is big": a donut of eight slivers beside one 86% slice compared nothing)
function tokensBody(ctx: Ctx, ledger: Ledger): RenderChildren {
  const billed = billedParts(ledger.steps, ledger.totals)
  const slices: Slice[] = BILLED_KEYS.map(k => ({ label: BILLED_LABEL[k], value: billed[k], color: BILLED_COLOR[k] }))
  const total = slices.reduce((a, s) => a + s.value, 0)
  if (total <= 0) return hint(ctx, '暂无 token 用量 · 对话开始后显示')
  const t = ledger.totals
  const note = `输入 ${fmtTokens(t.input + t.cacheRead + t.cacheWrite)} · 输出 ${fmtTokens(t.output)}`
  const ranked = [...slices].sort((a, b) => b.value - a.value)
  const fallback = () => column(ctx, ranked.map(s => legendRow(ctx, s.color, s.label, fmtTokens(s.value, true), fmtPct(s.value / total))))

  return column(ctx, [
    hero(ctx, fmtTokens(total), 'tokens', note),
    svgOrText(ctx, () => rankedBarsSvg({ items: slices, width: innerWidth(ctx), total, top: 5 }), fallback, true),
  ])
}

// A whole split into parts beside its legend rows: a tall segmented bar on graphical surfaces
// (shares printed on the blocks that fit), a text bar elsewhere
function splitBlock(ctx: Ctx, slices: readonly Slice[], legend: RenderChildren[], format: (n: number) => string): RenderElement {
  const fallback = () => textBar(ctx, slices, barColumns(ctx))

  // one legend row per part: their values are long ("2h19m · 755 次"), two columns would wrap them
  return column(ctx, [
    svgOrText(ctx, () => segmentedBarSvg({ parts: slices, width: innerWidth(ctx), size: 'tall', format }), fallback, true),
    column(ctx, legend),
  ])
}

// ---------------------------------------------------------------------------------------------
// 耗时统计

function tpsLabel(ctx: Ctx, timing: Timing): RenderChildren {
  const { Text } = ctx.els
  if (!(timing.tps > 0)) return null

  return (
    <Text size="footnote" color="inactive">
      {'输出 '}
      <Text color="text" weight="medium">
        {timing.tps.toFixed(0)}
      </Text>
      {' tok/s'}
    </Text>
  )
}

function timingBody(ctx: Ctx, ledger: Ledger, timing: Timing): RenderChildren {
  const active = timing.activeMs
  if (!(active > 0)) return hint(ctx, '暂无耗时数据 · 对话开始后这里会显示时长分布')
  const slices: Slice[] = SPAN_KINDS.map(k => ({ label: SPAN_LABEL[k], value: timing.buckets[k].ms, color: SPAN_COLOR[k] }))
  const legend = SPAN_KINDS.map(k => {
    const { ms, count } = timing.buckets[k]
    const value = k === 'other' || count === 0 ? fmtDuration(ms) : `${fmtDuration(ms)} · ${count} 次`
    return legendRow(ctx, SPAN_COLOR[k], SPAN_LABEL[k], value, fmtPct(ms / active))
  })
  const spans = timingSpans(ledger.steps, ledger.spans)
  const isMixed = ledger.steps.some(s => s.source === 'backfill') && ledger.steps.some(s => s.source === 'live')

  return column(ctx, [
    hero(ctx, fmtDuration(active), '活跃'),
    splitBlock(ctx, slices, legend, fmtDuration),
    hint(ctx, '时间线（去掉 2 分钟以上的空闲）'),
    svgOrText(ctx, () => timingStripSvg({ spans, width: innerWidth(ctx), maxBands: stripBands(ctx) }), null, true),
    isMixed ? hint(ctx, '含回填步骤：思考 / 回复 / 工具参数的拆分为估算') : null,
  ])
}

function stripBands(ctx: Ctx): number {
  return Math.max(40, Math.floor(innerWidth(ctx) / STRIP_PX_PER_BAND))
}

// ---------------------------------------------------------------------------------------------
// 当前上下文

function modelLabel(ctx: Ctx, ledger: Ledger, live: Composition | null): RenderChildren {
  const last = ledger.steps[ledger.steps.length - 1]
  const model = live?.model || last?.model
  if (model === undefined || model === '') return null
  const effort = last?.effort === undefined ? '' : ` · ${last.effort}`

  return hint(ctx, model + effort)
}

function currentBody(ctx: Ctx, ledger: Ledger, live: Composition | null): RenderChildren {
  if (live !== null) return liveContext(ctx, live)
  const last = ledger.steps[ledger.steps.length - 1]
  if (last === undefined) return hint(ctx, '尚未统计当前上下文 · 点击「刷新」')
  const used = last.prompt > 0 ? last.prompt : sumParts(last.parts)

  return column(ctx, [
    hint(ctx, '最近一步的构成 · 点「刷新」统计下一次请求'),
    headline(ctx, used, 0),
    compositionBar(ctx, last.parts, used),
    catGrid(ctx, last.parts, used),
  ])
}

function liveContext(ctx: Ctx, live: Composition): RenderChildren {
  return column(ctx, [
    headline(ctx, live.used, live.window),
    compositionBar(ctx, live.parts, live.window, compactMarks(live)),
    catGrid(ctx, live.parts, live.used, live.window),
    hint(ctx, contextNotes(live).join(' · ')),
  ])
}

// "73.7k / 1.0M tokens   7.0% 上下文已用"
function headline(ctx: Ctx, used: number, window: number): RenderElement {
  const unit = window > 0 ? `/ ${fmtTokens(window)} tokens` : 'tokens'
  const note = window > 0 ? `已用 ${fmtPct(Math.min(1, used / window), 1)}` : undefined

  return hero(ctx, fmtTokens(used), unit, note)
}

// "■ 名称 ≈2.7k 4%" per category, then the free room when the window is known
function catGrid(ctx: Ctx, parts: Parts, used: number, window = 0): RenderElement {
  const rows = CATS.map(c => legendRow(ctx, CAT_COLOR[c], CAT_LABEL[c], fmtTokens(parts[c], true), shareOf(parts[c], used)))
  if (window > used) rows.push(legendRow(ctx, FREE_COLOR, '剩余空间', fmtTokens(window - used, true)))

  return grid(ctx, rows)
}

function contextNotes(live: Composition): string[] {
  const notes: string[] = []
  if (!live.isAutoCompactEnabled) notes.push('自动压缩已关闭')
  else if (live.autoCompactThreshold !== undefined) notes.push(`自动压缩阈值 ≈ ${fmtTokens(live.autoCompactThreshold)}`)
  if (live.compactWindow > 0 && live.compactWindow < live.window) {
    notes.push(`压缩窗口 ${fmtTokens(live.compactWindow)} / 窗口 ${fmtTokens(live.window)}`)
  }
  if (live.actual !== undefined && live.actual > 0 && live.actual !== live.used) notes.push(`上次请求实际 ${fmtTokens(live.actual)}`)
  if (live.costUsd !== undefined) notes.push(`费用 $${live.costUsd.toFixed(2)}`)
  notes.push(live.detail === 'full' ? '精确计数' : '本地估算')

  return notes
}

// ---------------------------------------------------------------------------------------------
// 上下文趋势

function trendControls(ctx: Ctx, ui: UiState): RenderChildren {
  const { Button } = ctx.els
  const grains = [
    { value: 'step' as const, label: '步骤' },
    { value: 'turn' as const, label: '轮次' },
  ]
  const modes = [
    { value: 'total' as const, label: '全量' },
    { value: 'delta' as const, label: '增量' },
  ]

  return [
    toggleGroup(ctx, 'trend:grain', grains, ui.grain, grain => ctx.act.patchUi({ grain, trendOffset: 0 })),
    toggleGroup(ctx, 'trend:mode', modes, ui.mode, mode => ctx.act.patchUi({ mode })),
    <Button key="trend:curve" label="耗时曲线" {...primary(ui.curve)} onPress={() => ctx.act.patchUi({ curve: !ui.curve })} />,
  ]
}

// The bars shown: [start, end) of n, `offset` bars back from the newest, `fit` at most
type TrendWindow = { n: number; start: number; end: number; offset: number; fit: number }

function trendWindow(ctx: Ctx, n: number, ui: UiState): TrendWindow {
  const plotPx = innerWidth(ctx) - TREND_AXES_PX - (ui.curve ? TREND_CURVE_PX : 0)
  const fit = isGraphical(ctx) ? Math.max(8, Math.floor(plotPx / MIN_BAR_PX)) : barColumns(ctx)
  const shown = Math.min(n, fit)
  const offset = clamp(ui.trendOffset, 0, n - shown)

  return { n, start: n - offset - shown, end: n - offset, offset, fit }
}

// The offset that keeps bar `index` in view: the current one when it already is, else centred
function offsetShowing(index: number, win: TrendWindow): number {
  if (index >= win.start && index < win.end) return win.offset
  const shown = win.end - win.start

  return clamp(win.n - index - Math.ceil(shown / 2), 0, win.n - shown)
}

// The bar standing for the selected step (at turn grain: its turn's bar); -1 when none
function selectedIndex(bars: readonly TrendBar[], steps: readonly Step[], selected: string | null): number {
  if (selected === null) return -1
  const i = bars.findIndex(b => b.id === selected)
  if (i >= 0) return i
  const step = steps.find(s => s.id === selected)

  return step === undefined ? -1 : bars.findIndex(b => b.turn === step.turn)
}

function trendBody(ctx: Ctx, ledger: Ledger, ui: UiState): RenderChildren {
  const bars = trendBars(ledger.steps, ui.grain, ui.mode, ledger.events)
  if (bars.length === 0) return hint(ctx, '发起一轮对话后，这里会展示每次模型请求的上下文构成')
  const sel = selectedIndex(bars, ledger.steps, ui.selected)
  const win = trendWindow(ctx, bars.length, ui)
  const shown = bars.slice(win.start, win.end)

  return column(ctx, [
    trendChart(ctx, shown, win, sel, ui),
    win.end - win.start < bars.length ? trendPager(ctx, bars, win, ui) : null,
    stepSelector(ctx, bars, sel, win, ui),
    stepBrief(ctx, ledger, bars, sel >= 0 ? sel : bars.length - 1, ui),
  ])
}

function trendChart(ctx: Ctx, shown: readonly TrendBar[], win: TrendWindow, sel: number, ui: UiState): RenderChildren {
  if (ctx.els.Svg === undefined) return sparkBlock(ctx, shown, win, sel, ui)
  const out = trendSvg({
    bars: shown.map((b, i) => ({
      parts: b.parts,
      delta: b.delta,
      title: b.title,
      isCompact: b.isCompact,
      isSelected: win.start + i === sel,
      step: ui.grain === 'turn' ? b.turn : b.step,
    })),
    width: innerWidth(ctx),
    height: 150,
    mode: ui.mode,
    ...(ui.curve ? { curve: shown.map(b => b.durationMs ?? 0) } : {}),
  })

  return [svgOrText(ctx, out, null, true), out.perBar > 1 ? hint(ctx, `每柱 = ${out.perBar} 步`) : null]
}

// Surfaces without Svg: a sparkline of the bars, a ▲ under the selected one
function sparkBlock(ctx: Ctx, shown: readonly TrendBar[], win: TrendWindow, sel: number, ui: UiState): RenderChildren {
  const { Text } = ctx.els
  const values = shown.map(b => (ui.mode === 'delta' ? Math.abs(b.net) : b.total))
  const peak = Math.max(0, ...values)
  const at = sel - win.start

  return [
    <Text color={CAT_COLOR.assistant}>{sparkline(values, peak)}</Text>,
    at >= 0 && at < shown.length ? <Text dimColor>{`${' '.repeat(at)}▲`}</Text> : null,
    hint(ctx, `${ui.mode === 'delta' ? '变化' : '峰值'} ${fmtTokens(peak)}`),
  ]
}

function sparkline(values: readonly number[], peak: number): string {
  const top = SPARK.length - 1
  return values.map(v => SPARK[peak > 0 ? Math.round((Math.max(0, v) / peak) * top) : 0] ?? '▁').join('')
}

// The overview ribbon of every bar (the window outlined) and the 更早 / 更新 pages
function trendPager(ctx: Ctx, bars: readonly TrendBar[], win: TrendWindow, ui: UiState): RenderChildren {
  const { Button, Text } = ctx.els
  const shown = win.end - win.start
  const unit = ui.grain === 'turn' ? '轮' : '步'
  const ribbon = () => overviewRibbonSvg({ ...ribbonOf(bars, win, Math.floor(innerWidth(ctx) / RIBBON_PX_PER_BAND)), width: innerWidth(ctx), height: 16 })
  const older = () => ctx.act.patchUi({ trendOffset: Math.min(win.n - shown, win.offset + shown) })
  const newer = () => ctx.act.patchUi({ trendOffset: Math.max(0, win.offset - shown) })

  return [
    svgOrText(ctx, ribbon, null),
    row(ctx, [
      win.start > 0 ? <Button key="trend:older" label="‹ 更早" plain onPress={older} /> : null,
      <Text color="inactive" size="footnote" tabular>
        {`第 ${win.start + 1}–${win.end} ${unit} / 共 ${win.n} ${unit}`}
      </Text>,
      win.end < win.n ? <Button key="trend:newer" label="更新 ›" plain onPress={newer} /> : null,
    ]),
  ]
}

// Bars folded into at most `bands` columns (each its peak), the window and compactions mapped onto them
function ribbonOf(bars: readonly TrendBar[], win: TrendWindow, bands: number) {
  const k = Math.max(1, Math.ceil(bars.length / Math.max(1, bands)))
  const values: number[] = []
  for (let i = 0; i < bars.length; i += k) values.push(Math.max(...bars.slice(i, i + k).map(b => b.total)))
  const marks = [...new Set(bars.flatMap((b, i) => (b.isCompact ? [Math.floor(i / k)] : [])))]

  return { values, from: Math.floor(win.start / k), to: Math.ceil(win.end / k), marks }
}

function barLabel(b: TrendBar, grain: 'step' | 'turn'): string {
  const head = grain === 'turn' ? `第 ${b.turn} 轮（${b.steps} 步）` : `第 ${b.turn} 轮 · 第 ${b.step} 步`
  return `${head} · ${fmtTokens(b.total)}`
}

// ◀ 上一步 / 下一步 ▶ / a Select of the bars / 最新; a pick keeps the picked bar in view
function stepSelector(ctx: Ctx, bars: readonly TrendBar[], sel: number, win: TrendWindow, ui: UiState): RenderElement {
  const { Button } = ctx.els
  const options = bars.map(b => ({ value: b.id, label: barLabel(b, ui.grain) }))
  const pick = (id: string) => {
    ctx.act.selectStep(id)
    ctx.act.patchUi({ trendOffset: offsetShowing(bars.findIndex(b => b.id === id), win) })
  }
  const latest = () => {
    ctx.act.selectStep(null)
    ctx.act.patchUi({ trendOffset: 0 })
  }

  return row(ctx, [
    picker(ctx, 'step', options, sel >= 0 ? sel : bars.length - 1, pick, ui.grain === 'turn' ? '轮' : '步'),
    <Button key="step:latest" label="最新" {...primary(ui.selected === null)} onPress={latest} />,
  ])
}

// 步骤摘要: the focused step's numbers, what opened its turn, what came in, what it answered
function stepBrief(ctx: Ctx, ledger: Ledger, bars: readonly TrendBar[], focus: number, ui: UiState): RenderChildren {
  const { Box, Text } = ctx.els
  const bar = bars[focus]
  const step = bar === undefined ? undefined : ledger.steps.find(s => s.id === bar.id)
  if (bar === undefined || step === undefined) return null
  const { index, count } = placeInTurn(ledger.steps, step)
  const prompt = ledger.prompts.find(p => p.turn === step.turn)?.text
  // what this step changed, largest move first; the full split is the 当前上下文 section's
  const deltas = CATS.filter(c => Math.round(bar.delta[c]) !== 0)
    .sort((a, b) => Math.abs(bar.delta[b]) - Math.abs(bar.delta[a]))
    .map(c => legendRow(ctx, CAT_COLOR[c], CAT_LABEL[c], fmtTokens(bar.parts[c], true), undefined, badge(ctx, bar.delta[c], fmtTokens)))

  return (
    <Box flexDirection="column" rowGap={space(ctx)}>
      <Text>
        <Text weight="semibold">{`第 ${step.turn} 轮 · 第 ${step.step} 步`}</Text>
        <Text color="inactive">{`  本轮第 ${index}/${count} 步 · ${fmtClock(step.at)}${ui.selected === null ? ' · 最新' : ''}`}</Text>
      </Text>
      {row(ctx, stepChips(ctx, step, bar), 2)}
      {briefRow(ctx, 'brief:turn', '本轮', prompt ?? '（未记录）', 'user')}
      {briefRow(ctx, 'brief:input', '输入', inputsText(step), 'tool')}
      {briefRow(ctx, 'brief:reply', '回复', replyText(step), 'assistant')}
      {deltas.length > 0 ? hint(ctx, '比上一步') : null}
      {deltas.length > 0 ? grid(ctx, deltas) : null}
    </Box>
  )
}

function stepChips(ctx: Ctx, step: Step, bar: TrendBar): RenderChildren[] {
  const { Text } = ctx.els
  const fact = (label: string, value: string) => (
    <Text color="inactive">
      {`${label} `}
      <Text color="text" weight="medium">
        {value}
      </Text>
    </Text>
  )
  return [
    step.prompt > 0 ? fact('实际', fmtTokens(step.prompt)) : fact('估算', fmtTokens(bar.total, true)),
    fact('输出', fmtTokens(step.output)),
    step.prompt > 0 ? fact('缓存', fmtPct(step.cacheRead / step.prompt, 2, true)) : null,
    step.durationMs !== undefined ? fact('时长', fmtDuration(step.durationMs)) : null,
  ]
}

// One brief line; pressing it opens the browser on the matching category
function briefRow(ctx: Ctx, key: string, tag: string, text: string, cat: Cat): RenderElement {
  const { Box, Button, Text } = ctx.els

  // Desktop draws a Button's label alone: the line itself is a Text beside it
  return (
    <Box flexDirection="row" alignItems="flex-start" columnGap={1}>
      <Box flexShrink={0} width={5}>
        <Button key={key} label={tag} plain dimColor onPress={() => ctx.act.patchUi({ tab: 'browser', view: 'cats', open: [cat] })} />
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="wrap">{oneLine(text)}</Text>
      </Box>
    </Box>
  )
}

function inputsText(step: Step): string {
  const inputs = step.inputs ?? []
  if (inputs.length === 0) return '（无新增）'
  const more = inputs.length > 6 ? ` +${inputs.length - 6}` : ''
  return inputs.slice(0, 6).join(' · ') + more
}

function replyText(step: Step): string {
  const calls = step.tools.length > 0 ? `调用 ${step.tools.join('、')}` : ''
  const answer = step.answerPreview ?? ''
  return [answer, calls].filter(s => s !== '').join(' · ') || '—'
}

function placeInTurn(steps: readonly Step[], step: Step): { index: number; count: number } {
  let index = 0
  let count = 0
  for (const s of steps) {
    if (s.turn !== step.turn) continue
    count += 1
    if (s.step <= step.step) index += 1
  }
  return { index, count }
}

// ---------------------------------------------------------------------------------------------
// 插件信息

function aboutBody(ctx: Ctx, ui: UiState): RenderChildren {
  const { Text, Link, Button, Markdown } = ctx.els
  const isOpen = ui.expanded.includes('about:settings')

  return column(ctx, [
    <Text>
      <Text weight="semibold">{PLUGIN}</Text>
      <Text dimColor>{` v${VERSION} · 复刻自 dsh-context（Apache-2.0）`}</Text>
    </Text>,
    <Link href={REPO_URL} label="github.com/bowenliang123/dsh-context" />,
    hint(ctx, ESTIMATE_NOTE),
    <Button
      key="about:settings"
      label={isOpen ? '收起设置说明' : '打开设置说明'}
      onPress={() => ctx.act.toggleIn('expanded', 'about:settings')}
    />,
    isOpen ? <Markdown text={SETTINGS_HELP} /> : null,
  ])
}

// ---------------------------------------------------------------------------------------------
// Small helpers

// An MCP tool's own name without its server prefix (mcp__ccd_turn__update_plan → update_plan); the
// button still filters on the full name
function shortTool(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  return m === null ? name : `${m[2]}`
}

function countBy<T>(list: readonly T[], keyOf: (item: T) => string): Map<string, number> {
  const out = new Map<string, number>()
  for (const item of list) {
    const k = keyOf(item)
    out.set(k, (out.get(k) ?? 0) + 1)
  }
  return out
}

function shareOf(part: number, whole: number): string {
  return whole > 0 ? fmtPct(part / whole, 0) : ''
}

// Whitespace folded, cut to the preview length
function oneLine(text: string, max: number = LIMITS.previewChars): string {
  const flat = clean(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
