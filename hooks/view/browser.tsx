// Adapted from dsh-context (Copyright 2025 bowenliang123, Apache-2.0).
// Modified for Claude Code session data and the cc-context panel.
// The 浏览器 tab (SPEC §4): what the next request (or a recorded step) is made of, by category
// with diff badges against a baseline, or as a DNA list in read order. Pure: data in, tree out.

import type { RenderChildren, RenderElement } from 'claude-code'

import { CATS, CAT_COLOR, CAT_LABEL, LIMITS } from '../schema'
import type { Cat, Composition, Item, Ledger, Parts, Step, UiState } from '../schema'
import { fmtClock, fmtPct, fmtTokens, sumParts } from '../model'
import { dnaStripSvg } from './svg'
import {
  badge,
  chip,
  clean,
  column,
  compactMarks,
  compositionBar,
  cut,
  hint,
  innerWidth,
  isGraphical,
  pageOf,
  pager,
  picker,
  primary,
  row,
  space,
  svgOrText,
  toggleGroup,
} from './kit'
import type { Ctx } from './kit'

type Kind = 'thinking' | 'tool' | 'answer'
const KIND_LABEL: Record<Kind, string> = { thinking: '思考', tool: '工具', answer: '回复' }
const KINDS: readonly Kind[] = ['thinking', 'tool', 'answer']
const SOURCE_LABEL = { builtin: '内置', mcp: 'mcp', plugin: '插件', deferred: '按需' } as const
const SEARCH_HINT: Partial<Record<Cat, string>> = {
  system: '按段落过滤…',
  tools: '按工具名或描述过滤…',
  user: '按消息内容过滤…',
  inject: '按注入内容过滤…',
  skill: '按技能过滤…',
  assistant: '按回复、调用过滤…',
  tool: '按工具或结果过滤…',
}
const HISTORY_NOTE = '历史步骤仅显示分类合计；条目明细仅当前可用'
const UNMEASURED_NOTE = '当前上下文尚未统计，以上为最近一步的分类合计 · 点击「刷新」'
const LIVE = 'live'
// Render budgets (SPEC: a pane render stays under ~1500 nodes and ~80k characters): item rows
// across every open category, and the characters of all expanded bodies together
const ROW_BUDGET = 80
const BODY_BUDGET = 48_000
const BODY_MIN = 1_500

// ---------------------------------------------------------------------------------------------
// What is looked at, and what it is compared with

type Baseline = { label: string; parts: Parts } | null

type Target = {
  // the step looked at; undefined = the live composition
  step?: Step
  parts: Parts
  // items exist only for the live composition
  live: Composition | null
  baseline: Baseline
}

function targetOf(ledger: Ledger, live: Composition | null, ui: UiState): Target {
  const step = ui.selected === null ? undefined : ledger.steps.find(s => s.id === ui.selected)
  if (step !== undefined) return { step, parts: step.parts, live: null, baseline: stepBaseline(ledger.steps, step, ui.baseline) }
  const parts = live?.parts ?? ledger.steps[ledger.steps.length - 1]?.parts ?? zeroParts()

  return { parts, live, baseline: liveBaseline(ledger.steps, ui.baseline) }
}

// Live compares with the latest step (比前步) or the last step of the turn before it (比前轮)
function liveBaseline(steps: readonly Step[], base: UiState['baseline']): Baseline {
  const last = steps[steps.length - 1]
  if (last === undefined) return null
  if (base === 'step') return { label: `第 ${last.turn} 轮 · 第 ${last.step} 步`, parts: last.parts }

  return turnBaseline(steps, last.turn)
}

// A step compares with the step before it, or with the last step of the previous turn
function stepBaseline(steps: readonly Step[], step: Step, base: UiState['baseline']): Baseline {
  if (base === 'turn') return turnBaseline(steps, step.turn)
  const i = steps.indexOf(step)
  const prev = i > 0 ? steps[i - 1] : undefined

  return prev === undefined ? emptyBaseline() : { label: `第 ${prev.turn} 轮 · 第 ${prev.step} 步`, parts: prev.parts }
}

// The last step of the latest turn before `turn` (ported from dsh-context browserHelpers lastOfTurn)
function turnBaseline(steps: readonly Step[], turn: number): Baseline {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i] as Step
    if (s.turn < turn) return { label: `第 ${s.turn} 轮末步`, parts: s.parts }
  }
  return emptyBaseline()
}

// No earlier step: everything counts as new
function emptyBaseline(): Baseline {
  return { label: '空', parts: zeroParts() }
}

function zeroParts(): Parts {
  return { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0 }
}

// ---------------------------------------------------------------------------------------------
// The tab

export function renderBrowser(ctx: Ctx, ledger: Ledger, live: Composition | null, ui: UiState): RenderElement {
  const { Box } = ctx.els
  const target = targetOf(ledger, live, ui)
  const total = sumParts(target.parts)
  const hasData = total > 0 || target.live !== null

  return (
    <Box flexDirection="column" rowGap={space(ctx)}>
      {header(ctx, ledger, target, ui)}
      {hasData ? summary(ctx, target, total) : hint(ctx, '尚无上下文数据 · 点击「刷新」统计当前上下文')}
      {hasData ? body(ctx, target, total, ui) : null}
    </Box>
  )
}

function header(ctx: Ctx, ledger: Ledger, target: Target, ui: UiState): RenderElement {
  const { Button } = ctx.els
  const steps = ledger.steps
  const options = [
    ...steps.map(s => ({ value: s.id, label: `第 ${s.turn} 轮 · 第 ${s.step} 步 · ${fmtTokens(s.prompt || sumParts(s.parts))}` })),
    { value: LIVE, label: '当前 · 下一次请求' },
  ]
  const index = target.step === undefined ? options.length - 1 : steps.indexOf(target.step)
  const pick = (value: string) => ctx.act.selectStep(value === LIVE ? null : value)
  const bases = [
    { value: 'step' as const, label: '比前步' },
    { value: 'turn' as const, label: '比前轮' },
  ]
  const views = [
    { value: 'cats' as const, label: '分类' },
    { value: 'dna' as const, label: 'DNA' },
  ]

  return column(ctx, [
    row(ctx, [
      <Button key="br:live" label="当前 · 下一次请求" {...primary(target.step === undefined)} onPress={() => ctx.act.selectStep(null)} />,
      options.length > 1 ? picker(ctx, 'br:step', options, index, pick) : null,
    ]),
    row(ctx, [
      toggleGroup(ctx, 'br:base', bases, ui.baseline, baseline => ctx.act.patchUi({ baseline })),
      toggleGroup(ctx, 'br:view', views, ui.view, view => ctx.act.patchUi({ view })),
    ]),
  ])
}

// "估算合计 ≈ 61.8k · 实际 73.5k" over the stacked bar
function summary(ctx: Ctx, target: Target, total: number): RenderChildren {
  const { Box, Text } = ctx.els
  const { step, live } = target
  const actual = step !== undefined ? step.prompt : (live?.actual ?? 0)
  const estimated = live !== null ? sumParts(live.estimated) : total
  const window = live?.window ?? 0
  const where = step !== undefined ? `第 ${step.turn} 轮 · 第 ${step.step} 步 · ${fmtClock(step.at)}` : '当前 · 下一次请求'

  const totals = `估算合计 ≈ ${fmtTokens(estimated)}${actual > 0 ? ` · 实际 ${fmtTokens(actual)}` : ''}`

  return [
    <Box flexDirection="column">
      <Text weight="semibold" {...(isGraphical(ctx) ? { size: 'heading' as const } : {})}>
        {where}
      </Text>
      <Text size="footnote" color="inactive">
        {totals + (target.baseline !== null ? ` · 对比 ${target.baseline.label}` : '')}
      </Text>
    </Box>,
    compositionBar(ctx, target.parts, Math.max(window, total), live !== null ? compactMarks(live) : {}),
  ]
}

function body(ctx: Ctx, target: Target, total: number, ui: UiState): RenderChildren {
  if (target.live === null) {
    return [catRows(ctx, target, total, ui, null), hint(ctx, target.step === undefined ? UNMEASURED_NOTE : HISTORY_NOTE)]
  }
  if (ui.view === 'dna') return dnaView(ctx, target.live, ui)

  return catRows(ctx, target, total, ui, target.live)
}

// Rows per open category: a full page while few are open, fewer as more open
function pageSize(ui: UiState): number {
  return Math.max(10, Math.min(LIMITS.page, Math.floor(ROW_BUDGET / Math.max(1, ui.open.length))))
}

// Characters per expanded body, so many open bodies stay within the render's text budget
function bodyChars(ui: UiState): number {
  return Math.max(BODY_MIN, Math.min(LIMITS.expandChars, Math.floor(BODY_BUDGET / Math.max(1, ui.expanded.length))))
}

// ---------------------------------------------------------------------------------------------
// 分类 view: one row per category, expanded to its items

function catRows(ctx: Ctx, target: Target, total: number, ui: UiState, live: Composition | null): RenderElement {
  const rows = CATS.map(c => {
    const isOpen = live !== null && ui.open.includes(c)
    return column(ctx, [catRow(ctx, c, target, total, isOpen, live), isOpen && live !== null ? catBody(ctx, c, live, ui) : null])
  })

  return column(ctx, rows)
}

// "● 系统提示词 › 1 项 ≈2.7k 4%" with the token change against the baseline ("+1.2k" / "−3.4k")
function catRow(ctx: Ctx, c: Cat, target: Target, total: number, isOpen: boolean, live: Composition | null): RenderElement {
  const { Box, Button, Text } = ctx.els
  const value = target.parts[c]
  const base = target.baseline
  const count = live === null ? null : live.counts[c]
  const tokenDelta = base === null ? 0 : value - base.parts[c]
  const share = total > 0 ? fmtPct(value / total, 0) : ''
  // Desktop draws a Button's label alone: the facts beside it are Text siblings
  const name =
    live === null ? (
      <Text weight="medium">{CAT_LABEL[c]}</Text>
    ) : (
      <Button key={`cat:${c}`} label={`${CAT_LABEL[c]}  ${isOpen ? '⌄' : '›'}`} plain onPress={() => ctx.act.toggleIn('open', c)} />
    )

  return (
    <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1}>
      <Text color={CAT_COLOR[c]}>●</Text>
      {name}
      {count === null ? null : <Text size="footnote" color="inactive">{`${count} 项`}</Text>}
      <Box flexGrow={1} />
      {tokenDelta !== 0 ? badge(ctx, tokenDelta, fmtTokens) : null}
      <Text tabular weight="medium">{`≈${fmtTokens(value)}`}</Text>
      {share === '' ? null : (
        <Box width={4} justifyContent="flex-end">
          <Text tabular color="inactive">
            {share}
          </Text>
        </Box>
      )}
    </Box>
  )
}

function catBody(ctx: Ctx, c: Cat, live: Composition, ui: UiState): RenderChildren {
  const { Box } = ctx.els
  const query = (ui.query[c] ?? '').trim().toLowerCase()
  const all = sortItems(c, live.items[c], ui)
  const kinds = c === 'assistant' ? ui.assistantKinds : []
  const shown = all.filter(item => matches(item, query) && matchesKinds(item, kinds))
  const page = pageOf(shown, ui.pages[c] ?? 0, pageSize(ui))
  const cutCount = live.counts[c] - live.items[c].length

  return (
    <Box flexDirection="column" rowGap={space(ctx)} paddingLeft={2}>
      {catTools(ctx, c, ui)}
      {page.items.length === 0 ? hint(ctx, all.length === 0 ? '暂无条目' : '没有匹配当前过滤条件的条目') : null}
      {page.items.map(item => itemRow(ctx, item, ui))}
      {pager(ctx, c, page, shown.length, p => ctx.act.patchUi({ pages: { ...ui.pages, [c]: p } }))}
      {cutCount > 0 ? hint(ctx, `另有 ${cutCount} 项较小或较早的条目未列出`) : null}
      {c === 'tools' ? deferredGroup(ctx, live, ui) : null}
    </Box>
  )
}

// Per-category controls: search (where Input exists), tool sort, assistant kind chips
function catTools(ctx: Ctx, c: Cat, ui: UiState): RenderChildren {
  const { Input } = ctx.els
  const search =
    Input === undefined ? null : (
      <Input
        key={`q:${c}`}
        placeholder={SEARCH_HINT[c] ?? '过滤…'}
        value={ui.query[c] ?? ''}
        submitLabel="过滤"
        onSubmit={value => ctx.act.patchUi({ query: { ...ui.query, [c]: value }, pages: { ...ui.pages, [c]: 0 } })}
      />
    )
  const sorts = [
    { value: 'size' as const, label: '大小' },
    { value: 'name' as const, label: '名称' },
  ]
  const extra =
    c === 'tools'
      ? toggleGroup(ctx, 'sort:tools', sorts, ui.toolSort, toolSort => ctx.act.patchUi({ toolSort }))
      : c === 'assistant'
        ? row(ctx, KINDS.map(k => chip(ctx, KIND_LABEL[k], { key: `kind:${k}`, active: ui.assistantKinds.includes(k), onPress: () => ctx.act.toggleIn('assistantKinds', k) })))
        : null
  if (search === null && extra === null) return null

  return row(ctx, [search, extra])
}

function sortItems(c: Cat, items: readonly Item[], ui: UiState): Item[] {
  if (c !== 'tools') return items.slice()
  const out = items.slice()
  if (ui.toolSort === 'name') out.sort((a, b) => a.tag.localeCompare(b.tag))
  else out.sort((a, b) => b.tokens - a.tokens || a.tag.localeCompare(b.tag))

  return out
}

function matches(item: Item, query: string): boolean {
  if (query === '') return true
  return item.tag.toLowerCase().includes(query) || item.preview.toLowerCase().includes(query)
}

function matchesKinds(item: Item, kinds: readonly Kind[]): boolean {
  return kinds.length === 0 || (item.kinds ?? []).some(k => kinds.includes(k))
}

// ---------------------------------------------------------------------------------------------
// Items

// "› tag [source] OK 12 行 preview · 第 t 轮 ≈2.7k"; expanded below when open
function itemRow(ctx: Ctx, item: Item, ui: UiState): RenderChildren {
  const { Box, Button, Text } = ctx.els
  const isOpen = ui.expanded.includes(item.id)
  const stamp = `${item.turn !== undefined ? `第 ${item.turn} 轮 · ` : ''}≈${fmtTokens(item.tokens)}`
  const meta = itemMeta(item).trim()
  // the Button carries only its label on Desktop; the preview and facts are Text beside it
  const row = (
    <Box flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1}>
        <Button key={`item:${item.id}`} label={`${item.tag}  ${isOpen ? '⌄' : '›'}`} plain onPress={() => ctx.act.toggleIn('expanded', item.id)} />
        {item.isError === undefined ? null : (
          <Text size="footnote" color={item.isError ? 'error' : 'success'}>
            {item.isError ? '错误' : 'OK'}
          </Text>
        )}
        {meta === '' ? null : <Text size="footnote" color="inactive">{meta}</Text>}
        <Box flexGrow={1} />
        <Text size="footnote" color="inactive" tabular>
          {stamp}
        </Text>
      </Box>
      {item.preview.trim() === '' ? null : (
        <Text size="footnote" color="inactive" wrap="truncate-end">
          {preview(item.preview)}
        </Text>
      )}
    </Box>
  )

  return isOpen ? column(ctx, [row, itemBody(ctx, item, ui)]) : row
}

// What kind of thing an item is: tool source, line count, assistant kinds
function itemMeta(item: Item): string {
  const source = item.source === undefined ? '' : item.source === 'mcp' && item.server !== undefined ? ` [mcp:${item.server}]` : ` [${SOURCE_LABEL[item.source]}]`
  const lines = item.lines === undefined ? '' : ` ${item.lines} 行`
  const kinds = item.kinds === undefined || item.kinds.length === 0 ? '' : ` ${item.kinds.map(k => KIND_LABEL[k]).join('/')}`

  return source + lines + kinds
}

// A tool result (a Skill tool's result too: it carries isError) reads either way: 原文 | Markdown
function isTogglable(item: Item): boolean {
  return item.cat === 'tool' || item.isError !== undefined
}

// The full text: Markdown, Code or plain by its kind; a result is Markdown unless its id is in
// `rawResults` (原文, drawn as Code)
function itemBody(ctx: Ctx, item: Item, ui: UiState): RenderElement {
  const { Box, Code, Markdown, Text } = ctx.els
  const text = cut(clean(item.body ?? item.preview), bodyChars(ui))
  const togglable = isTogglable(item)
  const isRaw = ui.rawResults.includes(item.id)
  const view = togglable ? (isRaw ? 'code' : 'markdown') : (item.bodyKind ?? 'text')
  const lang = item.bodyLang !== undefined ? { language: item.bodyLang } : {}
  const toggle = togglable
    ? toggleGroup(ctx, `raw:${item.id}`, RESULT_VIEWS, isRaw ? 'raw' : 'md', v => {
        if ((v === 'raw') !== isRaw) ctx.act.toggleIn('rawResults', item.id)
      })
    : null
  const content =
    view === 'markdown' ? <Markdown text={text} /> : view === 'code' ? <Code source={text} {...lang} /> : <Text wrap="wrap">{text}</Text>
  const frame = isGraphical(ctx) ? { borderStyle: 'single', borderDimColor: true, paddingX: 1 } : {}

  return (
    <Box {...frame} flexDirection="column" rowGap={space(ctx)} marginLeft={2}>
      {toggle}
      {content}
    </Box>
  )
}

const RESULT_VIEWS = [
  { value: 'raw' as const, label: '原文' },
  { value: 'md' as const, label: 'Markdown' },
]

// Tools the model loads on demand: listed, never counted in the bar
function deferredGroup(ctx: Ctx, live: Composition, ui: UiState): RenderChildren {
  const { Button, Text } = ctx.els
  if (live.deferred.length === 0) return null
  const isOpen = ui.expanded.includes('deferred')
  const shown = isOpen ? live.deferred.slice(0, LIMITS.page) : []
  const names = shown.map(d => {
    const server = d.source === 'mcp' && d.server !== undefined ? ` [mcp:${d.server}]` : ''
    return `${d.name}${server}${d.tokens > 0 ? ` ≈${fmtTokens(d.tokens)}` : ''}`
  })

  return column(ctx, [
    <Button
      key="deferred"
      label={`按需加载（不计入）${live.deferred.length} 项  ${isOpen ? '⌄' : '›'}`}
      plain
      dimColor
      onPress={() => ctx.act.toggleIn('expanded', 'deferred')}
    />,
    isOpen ? <Text size="footnote" color="inactive">{names.join(' · ')}</Text> : null,
    live.deferred.length > shown.length && isOpen ? hint(ctx, `另有 ${live.deferred.length - shown.length} 项`) : null,
  ])
}

// ---------------------------------------------------------------------------------------------
// DNA view: every message item, newest first, then tools and the system prompt as two rows

type DnaRow = { pos: number; cat: Cat; tag: string; turn?: number; tokens: number; item?: Item }

function dnaRows(live: Composition): DnaRow[] {
  const messages = CATS.filter(c => c !== 'system' && c !== 'tools')
    .flatMap(c => live.items[c])
    .filter(item => item.pos !== undefined)
    .sort((a, b) => (b.pos ?? 0) - (a.pos ?? 0))
  const rows: DnaRow[] = messages.map(item => ({
    pos: item.pos ?? 0,
    cat: item.cat,
    tag: item.tag,
    tokens: item.tokens,
    item,
    ...(item.turn !== undefined ? { turn: item.turn } : {}),
  }))
  rows.push({ pos: 0, cat: 'tools', tag: `${live.counts.tools} 个工具`, tokens: live.parts.tools })
  rows.push({ pos: 0, cat: 'system', tag: `${live.counts.system} 段`, tokens: live.parts.system })

  return rows
}

function dnaView(ctx: Ctx, live: Composition, ui: UiState): RenderChildren {
  const rows = dnaRows(live)
  // the strip reads in model order: system, tools, then messages oldest first
  const bands = rows
    .slice()
    .reverse()
    .map(r => ({ label: dnaLabel(r), tokens: r.tokens, color: CAT_COLOR[r.cat] }))
  const page = pageOf(rows, ui.dnaPage, LIMITS.dnaPage)

  return column(ctx, [
    svgOrText(ctx, () => dnaStripSvg({ bands, width: innerWidth(ctx), maxBands: Math.floor(innerWidth(ctx) / 2) }), null, true),
    hint(ctx, `按模型读取顺序倒排：最新在上 · 共 ${rows.length} 项`),
    page.items.map(r => dnaRow(ctx, r, ui)),
    pager(ctx, 'dna', page, rows.length, p => ctx.act.patchUi({ dnaPage: p })),
  ])
}

function dnaLabel(r: DnaRow): string {
  const at = r.pos > 0 ? `#${r.pos} · ` : ''
  return `${at}${CAT_LABEL[r.cat]} · ${r.tag}${r.turn !== undefined ? ` · 第 ${r.turn} 轮` : ''}`
}

function dnaRow(ctx: Ctx, r: DnaRow, ui: UiState): RenderElement {
  const { Box, Button, Text } = ctx.els
  const item = r.item
  // the fixed rows (tools, system prompt) at the bottom: no position, nothing to open
  if (item === undefined) {
    return (
      <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1}>
        <Text color={CAT_COLOR[r.cat]}>●</Text>
        <Text>{CAT_LABEL[r.cat]}</Text>
        <Text size="footnote" color="inactive">
          {r.tag}
        </Text>
        <Box flexGrow={1} />
        <Text size="footnote" color="inactive" tabular>{`≈${fmtTokens(r.tokens)}`}</Text>
      </Box>
    )
  }
  const isOpen = ui.expanded.includes(item.id)

  return column(ctx, [
    <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1}>
      <Text color={CAT_COLOR[r.cat]}>●</Text>
      <Button key={`dna:${item.id}`} label={`${r.tag}  ${isOpen ? '⌄' : '›'}`} plain onPress={() => ctx.act.toggleIn('expanded', item.id)} />
      <Text size="footnote" color="inactive">
        {`${CAT_LABEL[r.cat]}${r.turn !== undefined ? ` · 第 ${r.turn} 轮` : ''}`}
      </Text>
      <Box flexGrow={1} />
      <Text size="footnote" color="inactive" tabular>{`#${r.pos} · ≈${fmtTokens(r.tokens)}`}</Text>
    </Box>,
    isOpen ? itemBody(ctx, item, ui) : null,
  ])
}

// ---------------------------------------------------------------------------------------------

function preview(text: string): string {
  const flat = clean(text).replace(/\s+/g, ' ').trim()
  return flat.length > LIMITS.previewChars ? `${flat.slice(0, LIMITS.previewChars - 1)}…` : flat
}
