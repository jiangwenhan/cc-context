// The view kit: the element table and handlers every view draws with (the SPEC "View contract"),
// plus small building blocks shared by every tab. Pure: no `$`, types only from 'claude-code'.
// Built with direct constructor calls (this file is .ts); view files use JSX over the same table.

import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { CATS, CAT_COLOR } from '../schema'
import type { Composition, Parts, Section, Tab, UiState } from '../schema'
import { sumParts } from '../model'
import { stackedBarSvg } from './svg'
import type { SvgOut } from './svg'

// What an SVG builder answers (view/svg.ts), re-exported for the views
export type { SvgOut }

// The intersection every view draws with. Svg/Input/Select are optional: absent on some surfaces.
export type Els = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Code' | 'Markdown' | 'Link'> & {
  Svg?: Elements['desktop']['Svg']
  Input?: Elements['desktop']['Input']
  Select?: Elements['desktop']['Select']
}

export type ToggleKey =
  | 'open'
  | 'expanded'
  | 'fileOpen'
  | 'cmdOpen'
  | 'rawResults'
  | 'eventKinds'
  | 'fileOps'
  | 'assistantKinds'

export type Actions = {
  setTab(tab: Tab): void
  toggleSection(s: Section): void
  // generic setter for toggles/filters/paging
  patchUi(patch: Partial<UiState>): void
  toggleIn(key: ToggleKey, value: string): void
  selectStep(id: string | null): void
  refresh(): void
  backfill(): void
  importHistory(): void
  viewAgent(agentId: string): void
  openUrl?: never
}

export type Ctx = {
  els: Els
  // e.props.bodyColumns
  columns: number
  // pxWidthOf(columns)
  pxWidth: number
  now: number
  act: Actions
}

// A value, or a function that makes it only when needed (a body that is collapsed, an SVG on a
// surface without Svg, is never built)
export type Lazy<T> = T | (() => T)

const SVG_MAX_SOURCE = 131_072
const SVG_MAX_PX = 4096
// The engine refuses a Select of more than 64 options (verified with `claude plugin test`;
// the Desktop renderer's own cap of 500 is never reached)
export const SELECT_MAX = 64
const SECTIONS: readonly Section[] = ['stats', 'tokens', 'timing', 'current', 'trend', 'about']

export function pxWidthOf(columns: number): number {
  return clamp(Math.round(columns * 7.2), 240, 900)
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

export function force<T>(value: Lazy<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value
}

// Svg is the graphical surfaces' leaf: its absence marks the terminal, where borders cost rows
export function isGraphical(ctx: Ctx): boolean {
  return ctx.els.Svg !== undefined
}

// Vertical room between blocks: half a line on a graphical surface, none on the terminal
export function space(ctx: Ctx): number {
  return isGraphical(ctx) ? 1 : 0
}

// CSS px a chart may take inside a card (its border and padding off the pane's width)
export function innerWidth(ctx: Ctx): number {
  return Math.max(200, ctx.pxWidth - (isGraphical(ctx) ? 8 : 0))
}

// Cells a text bar may take inside a card
export function barColumns(ctx: Ctx): number {
  return Math.max(8, ctx.columns - (isGraphical(ctx) ? 6 : 2))
}

// Two columns when the pane is wide enough
export function isWide(ctx: Ctx, minColumns = 60): boolean {
  return ctx.columns >= minColumns
}

function isSection(id: string): id is Section {
  return (SECTIONS as readonly string[]).includes(id)
}

// A card: header (title left, controls right) over a body. Collapsible when `collapsed` is given
// and `id` is a Section; the header Button's key is `sec:<id>`.
export function section(
  ctx: Ctx,
  id: string,
  title: string,
  right: RenderChildren,
  body: Lazy<RenderChildren>,
  collapsed?: boolean,
): RenderElement {
  const { Box, Text, Button } = ctx.els
  const heading = Text({ weight: 'semibold', size: 'heading', children: title })
  const head =
    collapsed !== undefined && isSection(id)
      ? Button({
          key: `sec:${id}`,
          plain: true,
          label: `${title}  ${collapsed ? '›' : '⌄'}`,
          onPress: () => ctx.act.toggleSection(id),
        })
      : heading
  const header = Box({
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 1,
    children: [head, hasContent(right) ? row(ctx, right) : null],
  })
  // No card frame: a section is a hairline, its title, its content and the air under it
  // (DESIGN-v0.2: the frames made the pane a stack of nested outlines)
  return Box({
    flexDirection: 'column',
    rowGap: isGraphical(ctx) ? 'sm' : 0,
    children: [
      hairline(ctx),
      header,
      collapsed === true ? null : Box({ flexDirection: 'column', rowGap: isGraphical(ctx) ? 'sm' : 0, children: force(body) }),
    ],
  })
}

// A 1px rule in the theme's border colour (a Box one hundredth of a line tall, filled); nothing on
// the terminal, where a blank row separates instead
export function hairline(ctx: Ctx): RenderElement | null {
  if (!isGraphical(ctx)) return null
  return ctx.els.Box({ height: 0.06, backgroundColor: 'promptBorder', children: null })
}

// A wrapping row of children
export function row(ctx: Ctx, children: RenderChildren, gap = 1): RenderElement {
  return ctx.els.Box({ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: gap, children })
}

// A column of children
export function column(ctx: Ctx, children: RenderChildren): RenderElement {
  return ctx.els.Box({ flexDirection: 'column', rowGap: space(ctx), children })
}

// One small dim line: a note, an empty state, a unit
export function hint(ctx: Ctx, text: string): RenderElement {
  return ctx.els.Text({ color: 'inactive', size: 'footnote', children: text })
}

// The colour key beside a label: a rounded square (the mark carries the colour, never the text)
export function swatch(ctx: Ctx, color: string): RenderElement {
  return ctx.els.Text({ color, children: '●' })
}

export type ChipOpts = {
  // with onPress: the Button's key (required to be pressable)
  key?: string
  onPress?: () => void
  active?: boolean
  // a colour swatch before the label
  color?: string
}

// A pill: a Button when pressable (primary when active), else a framed label
export function chip(ctx: Ctx, label: string, opts: ChipOpts = {}): RenderElement {
  const { Box, Text, Button } = ctx.els
  const mark = opts.color === undefined ? null : Text({ color: opts.color, children: '● ' })
  const { key, onPress } = opts
  if (key !== undefined && onPress !== undefined) {
    // Desktop draws a Button's label alone, so the swatch stands outside it. An active filter is a
    // filled pill; an inactive one a quiet text button, so a row of eight does not shout
    const button = Button({ key, label, ...(opts.active === true ? { variant: 'primary' as const } : { plain: true as const }), onPress: () => onPress() })
    return mark === null ? button : Box({ flexDirection: 'row', alignItems: 'center', children: [mark, button] })
  }
  if (!isGraphical(ctx)) return Text({ children: [mark, '[', label, ']'] })

  return Text({ color: 'inactive', children: [mark, label] })
}

// A metric card: a dim label over a large value, an optional line (text or chips) under it
// A stat: the value leads (semibold, proportional figures), its label under it in secondary ink
export function tile(ctx: Ctx, label: string, value: string, sub?: RenderChildren): RenderElement {
  const { Box, Text } = ctx.els

  return Box({
    flexDirection: 'column',
    minWidth: 9,
    paddingRight: 2,
    children: [
      Text({ weight: 'semibold', size: isGraphical(ctx) ? 'title' : 'body', children: value }),
      Text({ color: 'inactive', size: 'footnote', children: label }),
      typeof sub === 'string' ? Text({ color: 'inactive', size: 'footnote', children: sub }) : sub,
    ],
  })
}

// Stats in a wrapping row
export function tiles(ctx: Ctx, items: RenderChildren[]): RenderElement {
  return ctx.els.Box({ flexDirection: 'row', flexWrap: 'wrap', rowGap: 'sm', columnGap: 1, children: items })
}

// The one number a section leads with, its unit and a secondary note beside it
export function hero(ctx: Ctx, value: string, unit?: string, note?: RenderChildren): RenderElement {
  const { Box, Text } = ctx.els

  return Box({
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    columnGap: 2,
    children: [
      Text({
        children: [
          Text({ weight: 'semibold', size: isGraphical(ctx) ? 'title' : 'body', children: value }),
          unit === undefined ? null : Text({ color: 'inactive', children: ` ${unit}` }),
        ],
      }),
      note === undefined || note === null ? null : typeof note === 'string' ? Text({ color: 'inactive', size: 'footnote', children: note }) : note,
    ],
  })
}

// One legend line: "■ 名称 ……… [extra] value share" (`extra`: a badge, a note)
export function legendRow(
  ctx: Ctx,
  color: string,
  label: string,
  value: string,
  share?: string,
  extra?: RenderChildren,
): RenderElement {
  const { Box, Text } = ctx.els

  return Box({
    flexDirection: 'row',
    justifyContent: 'space-between',
    columnGap: 1,
    children: [
      Text({ wrap: 'truncate-end', children: [Text({ color, children: '● ' }), label] }),
      Text({
        tabular: true,
        children: [
          extra ?? null,
          extra === undefined ? null : ' ',
          value,
          share === undefined ? null : Text({ color: 'inactive', children: `  ${share}` }),
        ],
      }),
    ],
  })
}

// Rows in two columns when the pane is wide (≥ 60 columns), else one
export function grid(ctx: Ctx, rows: RenderChildren[], minColumns = 60): RenderElement {
  const { Box } = ctx.els
  const width = isWide(ctx, minColumns) ? '50%' : '100%'

  return Box({
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: 0,
    children: rows.map(child => Box({ width, paddingRight: isWide(ctx, minColumns) ? 3 : 0, flexDirection: 'column', children: child })),
  })
}

// A signed change: "+2.7k" in green, "−1.2k" in red, nothing for zero. `format` gets |delta|.
export function badge(ctx: Ctx, delta: number, format: (n: number) => string = n => String(Math.round(n))): RenderElement | null {
  if (!Number.isFinite(delta) || Math.round(delta) === 0) return null
  const sign = delta > 0 ? '+' : '−'

  return ctx.els.Text({ color: delta > 0 ? 'success' : 'error', tabular: true, children: sign + format(Math.abs(delta)) })
}

export type BarPart = { value: number; color: string }

// Cells per part by largest remainder, so the cells add up to `cells` exactly
export function barCells(values: readonly number[], denom: number, cells: number): number[] {
  if (!(denom > 0)) return values.map(() => 0)
  const exact = values.map(v => (Math.max(0, v) / denom) * cells)
  const out = exact.map(Math.floor)
  let left = Math.min(cells, Math.round(exact.reduce((a, b) => a + b, 0))) - out.reduce((a, b) => a + b, 0)
  const order = exact.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((a, b) => b.r - a.r)
  for (const { i } of order) {
    if (left <= 0) break
    out[i] = (out[i] ?? 0) + 1
    left -= 1
  }

  return out
}

// A stacked bar of █ blocks for surfaces without Svg; the room past the parts (up to `total`) is ░
export function textBar(ctx: Ctx, parts: readonly BarPart[], width: number, total?: number): RenderElement {
  const { Text } = ctx.els
  const cells = Math.max(4, Math.floor(width))
  const sum = parts.reduce((a, p) => a + Math.max(0, p.value), 0)
  const denom = Math.max(total ?? sum, sum)
  const counts = barCells(parts.map(p => p.value), denom, cells)
  const used = counts.reduce((a, b) => a + b, 0)
  const segments = parts.map((p, i) => {
    const n = counts[i] ?? 0
    return n > 0 ? Text({ color: p.color, children: '█'.repeat(n) }) : null
  })
  const free = denom > 0 ? cells - used : cells

  return Text({ wrap: 'truncate-end', children: [...segments, free > 0 ? Text({ color: 'inactive', children: '░'.repeat(free) }) : null] })
}

// The SVG where the surface draws Svg (and the markup is within its limits), else the fallback
export function svgOrText(
  ctx: Ctx,
  svg: Lazy<SvgOut | null>,
  fallback: Lazy<RenderChildren>,
  interactive = false,
): RenderChildren {
  const { Svg } = ctx.els
  if (Svg !== undefined) {
    const out = force(svg)
    if (out !== null && isDrawable(out)) {
      return Svg({
        source: out.source,
        alt: out.alt,
        width: out.width,
        height: out.height,
        ...(interactive ? { isInteractive: true } : {}),
      })
    }
  }

  return force(fallback)
}

// The 7 categories as one stacked bar over `window` (free room after them), with the
// compaction buffer hatched and the auto-compact threshold marked; █ blocks without Svg
export function compositionBar(
  ctx: Ctx,
  parts: Parts,
  window: number,
  marks: { threshold?: number; buffer?: number } = {},
): RenderChildren {
  const total = Math.max(window, sumParts(parts))

  return svgOrText(
    ctx,
    () => stackedBarSvg({ parts, window: total, width: innerWidth(ctx), ...marks }),
    () => textBar(ctx, CATS.map(c => ({ value: parts[c], color: CAT_COLOR[c] })), barColumns(ctx), total),
  )
}

// The auto-compact threshold and the buffer past it (to the window's end), for compositionBar
export function compactMarks(live: Composition): { threshold?: number; buffer?: number } {
  const threshold = live.isAutoCompactEnabled ? live.autoCompactThreshold : undefined
  if (threshold === undefined) return {}

  return threshold < live.window ? { threshold, buffer: live.window - threshold } : { threshold }
}

function isDrawable(out: SvgOut): boolean {
  const sizeOk = (n: number) => n > 0 && n <= SVG_MAX_PX
  return out.source.length > 0 && out.source.length <= SVG_MAX_SOURCE && sizeOk(out.width) && sizeOk(out.height)
}

// Buttons for one choice among several; keys `<id>:<value>`, the current one primary
export function toggleGroup<T extends string>(
  ctx: Ctx,
  id: string,
  options: ReadonlyArray<{ value: T; label: string }>,
  current: T,
  pick: (value: T) => void,
): RenderElement {
  const { Button } = ctx.els
  const buttons = options.map(o =>
    Button({
      key: `${id}:${o.value}`,
      label: o.label,
      ...primary(o.value === current),
      onPress: () => pick(o.value),
    }),
  )

  return row(ctx, buttons)
}

export type Page<T> = { items: T[]; page: number; pages: number; start: number }

// One page of a list; the page clamps into range
export function pageOf<T>(list: readonly T[], page: number, size: number): Page<T> {
  const pages = Math.max(1, Math.ceil(list.length / size))
  const p = clamp(Math.floor(page), 0, pages - 1)
  const start = p * size

  return { items: list.slice(start, start + size), page: p, pages, start }
}

// "‹ 上一页 · 41–80 / 共 123 项 · 下一页 ›"; nothing when one page holds the list.
// Keys `page:<id>:prev` / `page:<id>:next` stay the same across pages, so focus survives a press.
export function pager(ctx: Ctx, id: string, page: Page<unknown>, total: number, go: (page: number) => void): RenderElement | null {
  if (page.pages <= 1) return null
  const { Button, Text } = ctx.els
  const end = page.start + page.items.length
  const prev =
    page.page > 0 ? Button({ key: `page:${id}:prev`, label: '‹ 上一页', plain: true, onPress: () => go(page.page - 1) }) : null
  const next =
    page.page < page.pages - 1
      ? Button({ key: `page:${id}:next`, label: '下一页 ›', plain: true, onPress: () => go(page.page + 1) })
      : null

  return row(ctx, [
    prev,
    Text({ color: 'inactive', size: 'footnote', tabular: true, children: `${page.start + 1}–${end} / 共 ${total} 项` }),
    next,
  ])
}

export type PickOption = { value: string; label: string }

// ◀ / ▶ over `options` (oldest first) and, where the surface has Select, a pick among the options
// around the current one and the newest (selectWindow); `index` is the current option.
// Keys `<id>:prev|next|select`. `unit` names one option on the arrows (上一步 / 上一轮).
export function picker(
  ctx: Ctx,
  id: string,
  options: readonly PickOption[],
  index: number,
  pick: (value: string) => void,
  unit = '步',
): RenderElement {
  const { Button, Select } = ctx.els
  const i = clamp(index, 0, options.length - 1)
  const prev = options[i - 1]
  const next = options[i + 1]
  const current = options[i]

  // the pick between its arrows: ‹ [第 22 轮 · 第 755 步 ▾] ›
  return row(ctx, [
    prev === undefined ? null : Button({ key: `${id}:prev`, label: `‹ 上一${unit}`, plain: true, onPress: () => pick(prev.value) }),
    Select === undefined || current === undefined
      ? null
      : Select({ key: `${id}:select`, options: selectWindow(options, i), value: current.value, onSelect: v => pick(v) }),
    next === undefined ? null : Button({ key: `${id}:next`, label: `下一${unit} ›`, plain: true, onPress: () => pick(next.value) }),
  ])
}

// At most SELECT_MAX options, newest first: a run centred on `current`, and the newest option
// always (it is the way back to the latest)
export function selectWindow<T>(options: readonly T[], current: number): T[] {
  const n = options.length
  if (n <= SELECT_MAX) return options.slice().reverse()
  // the run leaves the last slot for the newest, which lies past it
  const room = SELECT_MAX - 1
  const lo = clamp(current - Math.floor(room / 2), 0, n - 1 - room)
  const run = options.slice(lo, lo + room).reverse()

  return [options[n - 1] as T, ...run]
}

// What the CLI refuses in a tree's text: ANSI escape sequences (stripped whole so coloured output
// stays readable), C0 and C1 controls but tab and newline, U+10EEEE, and lone surrogate halves
const UNSAFE =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u{10eeee}]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu

// Text a tree may carry: tab and newline are the only control characters Text, Code and Markdown take
export function clean(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(UNSAFE, '')
}

// Every string of a drawn tree made safe, so no ledger or transcript text can make the CLI refuse
// the whole pane (a refused pane draws nothing and its state would reopen into the same refusal)
export function cleanTree<T>(node: T, isSvg = false): T {
  if (typeof node === 'string') return (isSvg ? node : clean(node)) as T
  if (Array.isArray(node)) return node.map(n => cleanTree(n)) as T
  if (node === null || typeof node !== 'object') return node
  const svg = (node as { type?: unknown }).type === 'Svg'
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    // an Svg's markup is built by view/svg.ts and escaped there (a Code's `source` is text and is
    // cleaned); functions are handlers
    out[k] = typeof v === 'function' ? v : k === 'props' && svg ? cleanSvgProps(v) : cleanTree(v)
  }
  return out as T
}

function cleanSvgProps(props: unknown): unknown {
  if (props === null || typeof props !== 'object') return props
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(props as Record<string, unknown>)) out[k] = k === 'source' ? v : cleanTree(v)
  return out
}

// Text cut to `max` characters with a note saying so
export function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`
}

// Props are plain data: a prop is left out rather than set to undefined
export function primary(isActive: boolean): { variant?: 'primary' } {
  return isActive ? { variant: 'primary' } : {}
}

function hasContent(children: RenderChildren): boolean {
  if (children === null || children === undefined || children === false || children === true) return false
  if (Array.isArray(children)) return children.some(c => hasContent(c as RenderChildren))
  return children !== ''
}
