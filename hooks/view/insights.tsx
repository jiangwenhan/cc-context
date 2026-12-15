// Adapted from dsh-context (Copyright 2025 bowenliang123, Apache-2.0).
// Modified for Claude Code session data and the cc-context panel.
// 洞察 tab (Insights): usage across sessions from the $.store index: KPI tiles for a range, daily
// bars, an 8-week heatmap, the summed composition and a sortable, searchable session list.
// Pure: no `$`, types only from 'claude-code'.

import type { RenderChildren, RenderElement } from 'claude-code'

import { CATS, CAT_COLOR, CAT_LABEL } from '../schema'
import type { Insights, Parts, UiState } from '../schema'
import { fmtDuration, fmtPct, fmtTokens, fmtWan } from '../model'
import { aggregate, rangeStartDay } from '../insights'
import type { Aggregate, DayTokens, Kpis, SessionRow } from '../insights'
import { listPage, listPager, pagePatch, searchBox, sortPicker } from './files'
import { column, hint, isGraphical, legendRow, row, section, svgOrText, textBar, tile, tiles, toggleGroup } from './kit'
import type { Ctx } from './kit'
import { barsSvg, heatmapSvg, rankedBarsSvg, stackedBarSvg } from './svg'

const SESSION_PAGE = 20
const HEAT_WEEKS = 8
const HEAT_GLYPHS = ['·', '░', '▒', '▓', '█']
const RANGES: ReadonlyArray<{ value: UiState['range']; label: string }> = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'all', label: '全部' },
]
const SORTS: ReadonlyArray<{ value: UiState['insightSort']; label: string }> = [
  { value: 'recent', label: '最近' },
  { value: 'tokens', label: 'Token' },
  { value: 'context', label: '上下文' },
]

// "刚刚", "5 分钟前", "3 小时前", "2 天前" (ported from dsh-context src/client/overview.ts relativeTime)
export function relativeTime(at: number, now: number): string {
  const diff = now - at
  if (!Number.isFinite(diff) || diff < 60_000) return '刚刚'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function svgWidth(ctx: Ctx): number {
  return Math.max(200, ctx.pxWidth - 32)
}

function setUi(ctx: Ctx, patch: Partial<UiState>): void {
  ctx.act.patchUi({ ...patch, ...pagePatch('insightPage', 0) })
}

function importButton(ctx: Ctx): RenderElement {
  const { Button } = ctx.els
  return <Button key="ins:import" label="导入历史会话" onPress={() => ctx.act.importHistory()} />
}

function kpiTiles(ctx: Ctx, k: Kpis): RenderElement {
  return tiles(ctx, [
    tile(ctx, '会话数', fmtWan(k.sessions)),
    tile(ctx, '计费 token', fmtWan(k.tokens)),
    k.costUsd === undefined ? null : tile(ctx, '费用', `$${k.costUsd.toFixed(2)}`),
    tile(ctx, '缓存命中', k.tokens > 0 ? fmtPct(k.cacheHit, 2, true) : '—'),
    tile(ctx, '轮次', fmtWan(k.turns)),
    tile(ctx, '工具调用', fmtWan(k.toolCalls)),
    tile(ctx, '活跃时长', fmtDuration(k.activeMs)),
  ])
}

function dayLabel(day: string, today: string): string {
  return day === today ? '今天' : `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`
}

function dailyBars(ctx: Ctx, days: readonly DayTokens[], today: string): RenderChildren {
  const { Box, Text } = ctx.els
  const max = Math.max(1, ...days.map(d => d.tokens))
  const cells = Math.max(6, Math.min(40, ctx.columns - 18))
  const fallback = () => (
    <Box flexDirection="column">
      {days.map(d => (
        <Text tabular>
          {`${dayLabel(d.day, today).padStart(4)} `}
          {textBar(ctx, [{ value: d.tokens, color: CAT_COLOR.assistant }], cells, max)}
          {` ${fmtTokens(d.tokens)}`}
        </Text>
      ))}
    </Box>
  )
  const bars = days.map(d => ({ key: d.day, label: dayLabel(d.day, today), value: d.tokens }))
  return svgOrText(ctx, () => barsSvg({ days: bars, width: svgWidth(ctx), height: 120 }), fallback, true)
}

// Weekday rows × week columns of level glyphs, for surfaces without Svg. `heat` ends today; days
// before its first and after today are blank so each column is one Monday-first week.
function heatText(ctx: Ctx, heat: readonly DayTokens[]): RenderElement {
  const { Box, Text } = ctx.els
  const max = Math.max(0, ...heat.map(d => d.tokens))
  const level = (v: number) => (v > 0 && max > 0 ? Math.min(4, Math.max(1, Math.ceil((v / max) * 4))) : 0)
  const todayWeekday = (new Date(ctx.now).getDay() + 6) % 7
  const lead = (((todayWeekday - (heat.length - 1)) % 7) + 7) % 7
  const cells: Array<DayTokens | null> = [...Array<null>(lead).fill(null), ...heat, ...Array<null>(6 - todayWeekday).fill(null)]
  const rows = ['一', '二', '三', '四', '五', '六', '日'].map((label, r) => {
    const glyphs: string[] = []
    for (let i = r; i < cells.length; i += 7) {
      const d = cells[i]
      glyphs.push(d === null || d === undefined ? ' ' : (HEAT_GLYPHS[level(d.tokens)] ?? ' '))
    }
    return <Text tabular>{`${label} ${glyphs.join(' ')}`}</Text>
  })
  return <Box flexDirection="column">{rows}</Box>
}

function heatmap(ctx: Ctx, heat: readonly DayTokens[]): RenderChildren {
  const values: Record<string, number> = {}
  for (const d of heat) values[d.day] = d.tokens
  const active = heat.filter(d => d.tokens > 0).length
  return [
    svgOrText(ctx, () => heatmapSvg({ values, end: ctx.now, weeks: HEAT_WEEKS, width: svgWidth(ctx) }), () => heatText(ctx, heat), true),
    hint(ctx, `近 ${HEAT_WEEKS} 周有 ${active} 天有用量`),
  ]
}

function composition(ctx: Ctx, parts: Parts): RenderChildren {
  const total = CATS.reduce((a, c) => a + parts[c], 0)
  if (total <= 0) return hint(ctx, '暂无上下文组成数据')
  const slices = CATS.map(c => ({ label: CAT_LABEL[c], value: parts[c], color: CAT_COLOR[c] }))
  const fallback = () => CATS.filter(c => parts[c] > 0).map(c => legendRow(ctx, CAT_COLOR[c], CAT_LABEL[c], fmtTokens(parts[c]), fmtPct(parts[c] / total)))
  return svgOrText(ctx, () => rankedBarsSvg({ items: slices, width: svgWidth(ctx), total }), fallback, true)
}

function miniBar(ctx: Ctx, s: SessionRow): RenderChildren {
  const parts = s.summary.parts
  const used = CATS.reduce((a, c) => a + parts[c], 0)
  if (used <= 0) return null
  const window = Math.max(s.summary.window, used)
  const width = Math.min(240, svgWidth(ctx))
  const segments = CATS.map(c => ({ value: parts[c], color: CAT_COLOR[c] }))
  return svgOrText(
    ctx,
    () => stackedBarSvg({ parts, window, width, height: 6 }),
    () => textBar(ctx, segments, Math.min(30, Math.max(8, ctx.columns - 8)), window),
  )
}

function baseName(path: string): string {
  const parts = path.split('/').filter(p => p !== '')
  return parts[parts.length - 1] ?? ''
}

function sessionRow(ctx: Ctx, s: SessionRow, ranged: boolean): RenderElement {
  const { Box, Text } = ctx.els
  const sum = s.summary
  const folder = baseName(sum.cwd)
  const tokens = ranged && s.rangeTokens !== s.tokens ? `${fmtTokens(s.rangeTokens)} / ${fmtTokens(s.tokens)}` : fmtTokens(s.tokens)
  const meta = [
    relativeTime(sum.lastAt, ctx.now),
    `${tokens} tokens`,
    `${sum.turns} 轮`,
    `缓存 ${fmtPct(s.cacheHit, 1, true)}`,
    sum.context > 0 ? `上下文 ${fmtTokens(sum.context)}` : '',
  ].filter(v => v !== '')
  return (
    <Box flexDirection="column">
      <Text weight="medium" wrap="truncate-end">
        {sum.title}
        {folder !== '' && folder !== sum.title ? <Text color="inactive" size="footnote">{`  ${folder}`}</Text> : null}
      </Text>
      <Text color="inactive" size="footnote" tabular wrap="wrap">
        {meta.join(' · ')}
      </Text>
      {miniBar(ctx, s)}
    </Box>
  )
}

function sessionList(ctx: Ctx, agg: Aggregate, ui: UiState): RenderChildren {
  const page = listPage(ui, 'insightPage', agg.sessions, SESSION_PAGE)
  const controls = row(ctx, [
    searchBox(ctx, 'ins:query', ui.insightQuery, '搜索标题或目录，回车确认', q => setUi(ctx, { insightQuery: q })),
    sortPicker(ctx, 'ins:sort', SORTS, ui.insightSort, s => setUi(ctx, { insightSort: s })),
  ])
  const ranged = ui.range !== 'all'
  const rows = page.items.length === 0 ? hint(ctx, ui.insightQuery === '' ? '该时间范围内没有会话' : '没有符合搜索的会话') : column(ctx, page.items.map(s => sessionRow(ctx, s, ranged)))
  return [controls, rows, listPager(ctx, 'insightPage', page, agg.sessions.length)]
}

function emptyState(ctx: Ctx): RenderElement {
  return section(ctx, 'insights', '跨会话洞察', null, [
    hint(ctx, '还没有会话摘要。开启设置「跨会话洞察」后，每轮结束时会记录本会话的用量摘要；也可以导入历史会话，从 ~/.claude/projects 下最近的会话记录生成摘要。'),
    importButton(ctx),
  ])
}

// A sub-block of the section: air above it, a semibold title, its content
function block(ctx: Ctx, title: string, body: RenderChildren): RenderElement {
  const { Box, Text } = ctx.els
  return (
    <Box flexDirection="column" rowGap="sm" {...(isGraphical(ctx) ? { marginTop: 'sm' as const } : {})}>
      <Text weight="semibold">{title}</Text>
      {body}
    </Box>
  )
}

export function renderInsights(ctx: Ctx, insights: Insights | null | undefined, ui: UiState): RenderElement {
  if (insights === null || insights === undefined || insights.sessions.length === 0) return emptyState(ctx)
  const agg = aggregate(insights, ui.range, ctx.now, { sort: ui.insightSort, query: ui.insightQuery })
  const today = rangeStartDay('today', ctx.now) ?? ''
  const right = row(ctx, [toggleGroup(ctx, 'ins:range', RANGES, ui.range, r => setUi(ctx, { range: r })), importButton(ctx)])

  return section(ctx, 'insights', '跨会话洞察', right, [
    kpiTiles(ctx, agg.kpis),
    block(ctx, '近 7 天 token', dailyBars(ctx, agg.days7, today)),
    block(ctx, `近 ${HEAT_WEEKS} 周`, heatmap(ctx, agg.heat)),
    block(ctx, '上下文组成（各会话最新一次合计）', composition(ctx, agg.parts)),
    block(ctx, `会话（${agg.sessions.length}）`, sessionList(ctx, agg, ui)),
  ])
}
