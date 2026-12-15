// SVG string builders (SPEC §7): pure and deterministic (same input → same string); titles are
// XML-escaped; sources stay within the renderer's limits. Each answers { source, width, height, alt }.
// Look (DESIGN-v0.2.md, after the dataviz method): thin marks with 2px surface gaps instead of
// outlines, rounded data ends, hairline grids, one axis, text in the muted ink (an interactive SVG
// is a sandboxed frame that inherits no theme colour; an <img> one gets the text colour as
// `currentColor`, which tracks and neutral marks use so they follow light and dark).

import { CATS, CAT_COLOR, CAT_LABEL, FREE_COLOR, SPAN_COLOR, SPAN_LABEL, SVG_GRID, SVG_TEXT } from '../schema'
import type { Parts, Span } from '../schema'
import { dayKey, fmtClock, fmtDuration, fmtPct, fmtTokens, stripSegments } from '../model'

export type SvgOut = { source: string; width: number; height: number; alt: string }

const MAX_PX = 4096
// The trend's own budget, below the renderer's 131072-character cap
export const TREND_MAX_SOURCE = 120_000
const MAX_SOURCE = 128_000
const FONT = 'font-family="-apple-system,system-ui,sans-serif"'

// ---------------------------------------------------------------------------------------------
// Shared bits

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, c =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&apos;',
  )
}

// One decimal at most, no trailing zeros, no "-0": stable across runs
function f(n: number): string {
  const v = Math.round(n * 10) / 10
  return String(Object.is(v, -0) ? 0 : v)
}

function px(n: number, min = 1): number {
  return Math.max(min, Math.min(MAX_PX, Math.round(Number.isFinite(n) ? n : min)))
}

// The root sets its own `color`: an interactive SVG is a sandboxed frame that inherits nothing, so
// `currentColor` there would be the frame's default ink; the muted ink reads on both themes
function svgRoot(width: number, height: number, body: string, style = ''): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${FONT}>` +
    `<style>svg{background:transparent}${style}</style>` +
    body +
    '</svg>'
  )
}

function rect(x: number, y: number, w: number, h: number, fill: string, extra = ''): string {
  return `<rect x="${f(x)}" y="${f(y)}" width="${f(Math.max(0, w))}" height="${f(Math.max(0, h))}" fill="${fill}"${extra}/>`
}

// A rect with every corner rounded (r clamped to fit), for bar ends and segment blocks
function rrect(x: number, y: number, w: number, h: number, r: number, fill: string, extra = ''): string {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  return `<rect x="${f(x)}" y="${f(y)}" width="${f(Math.max(0, w))}" height="${f(Math.max(0, h))}" rx="${f(rr)}" fill="${fill}"${extra}/>`
}

// A column whose top (the data end) is rounded and whose base, on the baseline, is square
function columnPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.max(0, Math.min(r, w / 2, h))
  if (rr <= 0.2) return `M${f(x)} ${f(y)}h${f(w)}v${f(h)}h${f(-w)}Z`
  return (
    `M${f(x)} ${f(y + h)}V${f(y + rr)}Q${f(x)} ${f(y)} ${f(x + rr)} ${f(y)}` +
    `H${f(x + w - rr)}Q${f(x + w)} ${f(y)} ${f(x + w)} ${f(y + rr)}V${f(y + h)}Z`
  )
}

// White or near-black on a fill, by the fill's luminance (the label inside a segment)
export function inkOn(hex: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (m === null) return '#ffffff'
  const n = parseInt(m[1] ?? '0', 16)
  const lin = (c: number) => {
    const v = c / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const lum = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
  return lum > 0.32 ? '#0b0b0b' : '#ffffff'
}

function text(x: number, y: number, body: string, size: number, anchor: 'start' | 'middle' | 'end' = 'start', extra = ''): string {
  return `<text x="${f(x)}" y="${f(y)}" font-size="${size}" fill="${SVG_TEXT}" text-anchor="${anchor}"${extra}>${escapeXml(body)}</text>`
}

function title(body: string): string {
  return `<title>${escapeXml(body)}</title>`
}

function finite(n: number): number {
  return Number.isFinite(n) ? n : 0
}

// A source past the cap is replaced by a plain note, so the caller never hands the renderer more
function capped(out: SvgOut, cap = MAX_SOURCE): SvgOut {
  if (out.source.length <= cap) return out
  const body = text(out.width / 2, out.height / 2, '图表过大，已省略', 11, 'middle')
  return { ...out, source: svgRoot(out.width, out.height, body) }
}

// ---------------------------------------------------------------------------------------------
// Donut (interactive)

export type DonutSlice = { label: string; value: number; color: string }
export type DonutOpts = {
  slices: readonly DonutSlice[]
  centreTop: string
  centreBottom?: string
  size?: number
  // how a slice's value reads in its tooltip (tokens by default)
  format?: (n: number) => string
  alt?: string
}

function polar(cx: number, cy: number, r: number, angle: number): [number, number] {
  return [cx + r * Math.sin(angle), cy - r * Math.cos(angle)]
}

// One ring segment from angle a0 to a1 (radians, clockwise from 12 o'clock)
function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const large = a1 - a0 > Math.PI ? 1 : 0
  const [x0, y0] = polar(cx, cy, r1, a0)
  const [x1, y1] = polar(cx, cy, r1, a1)
  const [x2, y2] = polar(cx, cy, r0, a1)
  const [x3, y3] = polar(cx, cy, r0, a0)
  return (
    `M${f(x0)} ${f(y0)}A${f(r1)} ${f(r1)} 0 ${large} 1 ${f(x1)} ${f(y1)}` +
    `L${f(x2)} ${f(y2)}A${f(r0)} ${f(r0)} 0 ${large} 0 ${f(x3)} ${f(y3)}Z`
  )
}

export function donutSvg(opts: DonutOpts): SvgOut {
  const size = px(opts.size ?? 120, 48)
  const format = opts.format ?? ((n: number) => fmtTokens(n))
  const cx = size / 2
  const r1 = size / 2 - 2
  const r0 = r1 * 0.68
  const slices = opts.slices.filter(s => finite(s.value) > 0)
  const total = slices.reduce((a, s) => a + s.value, 0)
  const parts: string[] = []
  if (total <= 0) {
    parts.push(`<circle cx="${f(cx)}" cy="${f(cx)}" r="${f((r0 + r1) / 2)}" fill="none" stroke="${FREE_COLOR}" stroke-opacity="0.35" stroke-width="${f(r1 - r0)}"/>`)
  }
  let angle = 0
  for (const s of slices) {
    const share = s.value / total
    const sweep = share * Math.PI * 2
    const tip = title(`${s.label} · ${format(s.value)} · ${fmtPct(share)}`)
    // a full ring cannot be one arc: draw it as two halves of one path
    const d =
      share >= 0.9999
        ? arcPath(cx, cx, r0, r1, 0, Math.PI) + arcPath(cx, cx, r0, r1, Math.PI, Math.PI * 2)
        : arcPath(cx, cx, r0, r1, angle, angle + sweep)
    parts.push(`<path class="s" d="${d}" fill="${s.color}">${tip}</path>`)
    angle += sweep
  }
  const hasBottom = opts.centreBottom !== undefined && opts.centreBottom !== ''
  const topSize = Math.max(11, Math.round(size / 8))
  parts.push(text(cx, hasBottom ? cx : cx + topSize / 3, opts.centreTop, topSize, 'middle', ' font-weight="600"'))
  if (hasBottom) parts.push(text(cx, cx + topSize * 0.95, opts.centreBottom ?? '', Math.max(9, Math.round(size / 13)), 'middle'))
  const alt =
    opts.alt ??
    `${opts.centreTop}${hasBottom ? ` ${opts.centreBottom}` : ''}：` +
      (slices.map(s => `${s.label} ${fmtPct(s.value / total)}`).join('，') || '暂无数据')
  return capped({
    source: svgRoot(size, size, parts.join(''), '.s{transition:opacity .15s}.s:hover{opacity:.8}'),
    width: size,
    height: size,
    alt,
  })
}

// ---------------------------------------------------------------------------------------------
// Ranked bars (interactive): one whole's parts compared, largest first, value and share at the end

export type RankItem = { label: string; value: number; color: string }
export type RankOpts = {
  items: readonly RankItem[]
  width: number
  format?: (n: number) => string
  // the denominator for the share; the items' sum when absent
  total?: number
  // rows shown; the rest fold into one "其他" row in the neutral ink
  top?: number
  alt?: string
}

const RANK_ROW = 22
const RANK_BAR = 8

export function rankedBarsSvg(opts: RankOpts): SvgOut {
  const width = px(opts.width, 160)
  const format = opts.format ?? ((n: number) => fmtTokens(n))
  const ranked = opts.items.filter(i => finite(i.value) > 0).slice().sort((a, b) => b.value - a.value)
  const top = Math.max(1, opts.top ?? ranked.length)
  const tail = ranked.slice(top)
  const items =
    tail.length <= 1
      ? ranked
      : [...ranked.slice(0, top), { label: `其他 ${tail.length} 项`, value: tail.reduce((a, i) => a + i.value, 0), color: SVG_GRID }]
  const total = Math.max(1, finite(opts.total ?? ranked.reduce((a, i) => a + i.value, 0)))
  const max = Math.max(1, ...items.map(i => i.value))
  const labelW = Math.round(Math.min(92, Math.max(64, width * 0.22)))
  const valueW = 104
  const barX = labelW + 8
  const barMax = Math.max(24, width - barX - valueW - 8)
  const height = Math.max(RANK_ROW, items.length * RANK_ROW)
  const body: string[] = []
  items.forEach((it, i) => {
    const y = i * RANK_ROW
    const mid = y + RANK_ROW / 2
    const w = Math.max(3, (it.value / max) * barMax)
    const share = fmtPct(it.value / total)
    body.push(
      `<g class="b">${title(`${it.label} · ${format(it.value)} · ${share}`)}` +
        rect(0, y, width, RANK_ROW, 'transparent') +
        text(labelW, mid + 4, it.label, 11.5, 'end') +
        rrect(barX, mid - RANK_BAR / 2, w, RANK_BAR, RANK_BAR / 2, it.color) +
        `<text x="${f(barX + w + 6)}" y="${f(mid + 4)}" font-size="11.5" fill="${SVG_TEXT}"><tspan font-weight="600">${escapeXml(format(it.value))}</tspan><tspan dx="5" opacity="0.8">${escapeXml(share)}</tspan></text>` +
        '</g>',
    )
  })
  if (items.length === 0) body.push(text(width / 2, RANK_ROW / 2 + 4, '暂无数据', 11, 'middle'))
  const alt = opts.alt ?? (items.map(i => `${i.label} ${format(i.value)}（${fmtPct(i.value / total)}）`).join('，') || '暂无数据')
  return capped({
    source: svgRoot(width, height, body.join(''), '.b rect{transition:opacity .12s}.b:hover>rect:nth-of-type(2){opacity:.8}.b:hover{opacity:1}'),
    width,
    height,
    alt,
  })
}

// ---------------------------------------------------------------------------------------------
// Segmented bars: one whole split into parts, end to end (no baseline: every end is rounded)

export type Segment = { label: string; value: number; color: string }
export type SegmentOpts = {
  parts: readonly Segment[]
  width: number
  // 'thin': 8px, no text, beside its own legend; 'tall': 26px, shares printed where they fit
  size?: 'thin' | 'tall'
  // a total larger than the parts' sum leaves a track (free room) after them
  total?: number
  // a tick at this value (the auto-compact threshold)
  mark?: number
  format?: (n: number) => string
  alt?: string
}

const SEG_GAP = 2

export function segmentedBarSvg(opts: SegmentOpts): SvgOut {
  const width = px(opts.width, 60)
  const isTall = opts.size === 'tall'
  const barH = isTall ? 26 : 8
  const markH = opts.mark !== undefined && opts.mark > 0 ? 5 : 0
  const height = barH + markH * 2
  const top = markH
  const format = opts.format ?? ((n: number) => fmtTokens(n))
  const parts = opts.parts.filter(p => finite(p.value) > 0)
  const sum = parts.reduce((a, p) => a + p.value, 0)
  const total = Math.max(sum, finite(opts.total ?? 0), 1)
  const room = width - SEG_GAP * Math.max(0, parts.length - (total > sum ? 0 : 1))
  const k = Math.max(0, room) / total
  const radius = isTall ? 5 : barH / 2
  const body: string[] = []
  // the track (free room) follows the theme as the text colour, faintly
  body.push(rrect(0, top, width, barH, radius, 'currentColor', ' fill-opacity="0.10"'))
  let x = 0
  for (const p of parts) {
    const w = Math.max(1.5, p.value * k)
    const share = p.value / total
    const tip = title(`${p.label} · ${format(p.value)} · ${fmtPct(share)}`)
    let label = ''
    if (isTall) {
      const t = fmtPct(share, 0)
      if (w >= t.length * 7 + 10) label = `<text x="${f(x + 6)}" y="${f(top + barH / 2 + 4)}" font-size="11" font-weight="600" fill="${inkOn(p.color)}">${escapeXml(t)}</text>`
    }
    body.push(`<g class="b">${tip}${rrect(x, top, w, barH, isTall ? 4 : radius, p.color)}${label}</g>`)
    x += w + SEG_GAP
  }
  if (markH > 0 && opts.mark !== undefined) {
    const mx = Math.min(width - 1, Math.max(1, opts.mark * (width / total)))
    body.push(`<rect x="${f(mx - 1)}" y="0" width="2" height="${height}" rx="1" fill="currentColor" fill-opacity="0.55"/>`)
  }
  const alt =
    opts.alt ??
    (parts.map(p => `${p.label} ${format(p.value)}（${fmtPct(p.value / total)}）`).join('，') || '空')
  return capped({ source: svgRoot(width, height, body.join(''), '.b:hover rect{opacity:.85}'), width, height, alt })
}

// ---------------------------------------------------------------------------------------------
// Stacked bar of the current context (non-interactive)

export type StackedBarOpts = {
  parts: Parts
  window: number
  // the compaction buffer, hatched at the end of the window
  buffer?: number
  // the auto-compact threshold, as a marker line
  threshold?: number
  width: number
  height?: number
}

// The current context as one thin segmented bar over the window: the categories, the free room as a
// faint track, the auto-compact threshold as a tick (the buffer past it is the track's own end)
export function stackedBarSvg(opts: StackedBarOpts): SvgOut {
  const used = CATS.reduce((a, c) => a + Math.max(0, finite(opts.parts[c])), 0)
  const total = Math.max(finite(opts.window), used, 1)
  const out = segmentedBarSvg({
    parts: CATS.map(c => ({ label: CAT_LABEL[c], value: Math.max(0, finite(opts.parts[c])), color: CAT_COLOR[c] })),
    width: opts.width,
    size: 'thin',
    total,
    ...(opts.threshold !== undefined && opts.threshold > 0 ? { mark: opts.threshold } : {}),
  })
  const shares = CATS.filter(c => opts.parts[c] > 0).map(c => `${CAT_LABEL[c]} ${fmtTokens(opts.parts[c])}`)
  return { ...out, alt: `当前上下文 ${fmtTokens(used)} / ${fmtTokens(finite(opts.window))}：${shares.join('，') || '空'}` }
}

// ---------------------------------------------------------------------------------------------
// Trend (interactive): one stacked bar per step or turn

export type TrendBarIn = {
  parts: Parts
  // signed per-category change, for delta mode
  delta?: Parts
  title: string
  isCompact: boolean
  isSelected?: boolean
  // the step number, for the flags every 5
  step?: number
}

export type TrendOpts = {
  bars: readonly TrendBarIn[]
  width: number
  height?: number
  mode: 'total' | 'delta'
  // one value per bar (ms), drawn as a strip of small columns under the plot, on its own scale
  curve?: readonly number[]
  // the y scale's top (total mode); the bars' largest total when absent
  yMax?: number
  alt?: string
}

export type TrendOut = SvgOut & {
  // bars folded into each drawn bar (1 = one per step); the caller says "每柱 = k 步" when > 1
  perBar: number
  // the scale actually used
  yMax: number
}

const TREND_BAR_CAP = 600
// Column width cap (a chart of few steps keeps slim columns and air between them) and the round top
const TREND_BAR_MAX = 14
const TREND_RADIUS = 3
// The duration strip under the plot: its own scale, never a second axis on the token plot
const CURVE_H = 30
const CURVE_GAP = 14
const CAT_CLASS = Object.fromEntries(CATS.map((c, i) => [c, `c${i}`])) as Record<keyof Parts, string>
const TREND_STYLE =
  CATS.map((c, i) => `.c${i}{fill:${CAT_COLOR[c]}}`).join('') +
  `.hit{fill:transparent}.b:hover .hit{fill:${SVG_GRID};fill-opacity:.10}` +
  `.dim .s{opacity:.38}.dim .b.on .s,.b:hover .s{opacity:1}` +
  `.g{stroke:${SVG_GRID};stroke-opacity:.22;stroke-width:1}.base{stroke:${SVG_GRID};stroke-opacity:.45;stroke-width:1}` +
  `.cut{fill:${SVG_TEXT}}.cv{fill:${CAT_COLOR.assistant};fill-opacity:.55}.b:hover .cv,.b.on .cv{fill-opacity:1}`

function sumOf(p: Parts): number {
  return CATS.reduce((a, c) => a + finite(p[c]), 0)
}

// Bars folded by k: the bar with the largest total (total mode) or churn (delta mode) stands for
// its bucket; a compaction or selection anywhere in it shows on the bucket
function foldBars(bars: readonly TrendBarIn[], curve: readonly number[] | undefined, k: number, mode: 'total' | 'delta') {
  const outBars: TrendBarIn[] = []
  const outCurve: number[] = []
  for (let i = 0; i < bars.length; i += k) {
    const group = bars.slice(i, i + k)
    const weight = (b: TrendBarIn) => (mode === 'delta' && b.delta !== undefined ? CATS.reduce((a, c) => a + Math.abs(finite(b.delta?.[c] ?? 0)), 0) : sumOf(b.parts))
    let best = group[0] as TrendBarIn
    for (const b of group) if (weight(b) > weight(best)) best = b
    const first = group[0]?.step
    const last = group[group.length - 1]?.step
    const span = first !== undefined && last !== undefined ? `第 ${first}–${last} 步` : `${group.length} 步`
    outBars.push({
      ...best,
      title: `${span}（每柱 = ${k} 步，显示峰值）\n${best.title}`,
      isCompact: group.some(b => b.isCompact),
      isSelected: group.some(b => b.isSelected === true),
    })
    if (curve !== undefined) outCurve.push(Math.max(0, ...curve.slice(i, i + k).map(finite)))
  }
  return { bars: outBars, curve: curve === undefined ? undefined : outCurve }
}

type TrendGeom = { left: number; right: number; top: number; plotW: number; plotH: number; slot: number; barW: number; curveTop: number }

function trendGeom(width: number, height: number, n: number, hasCurve: boolean): TrendGeom {
  const left = 40
  const right = 4
  const top = 12
  // the x labels under the plot, and the duration strip under them when shown
  const below = 16 + (hasCurve ? CURVE_GAP + CURVE_H : 0)
  const plotW = Math.max(10, width - left - right)
  const plotH = Math.max(10, height - top - below)
  const slot = plotW / Math.max(1, n)
  // a 2px surface gap between neighbouring columns once they are wide enough to show one
  const barW = Math.max(0.6, Math.min(TREND_BAR_MAX, slot >= 4 ? slot - 2 : slot))
  return { left, right, top, plotW, plotH, slot, barW, curveTop: top + plotH + 16 + CURVE_GAP }
}

// Three gridlines (0, half, top) with clean labels; the baseline a touch stronger
function trendAxis(g: TrendGeom, width: number, mode: 'total' | 'delta', yMax: number): string {
  const out: string[] = []
  const fracs = mode === 'delta' ? [0, 0.5, 1] : [0, 0.5, 1]
  for (const fr of fracs) {
    const y = g.top + g.plotH * (1 - fr)
    const value = mode === 'delta' ? (fr - 0.5) * 2 * yMax : fr * yMax
    const label = mode === 'delta' && value > 0 ? `+${fmtTokens(value)}` : fmtTokens(value)
    const isBase = mode === 'delta' ? fr === 0.5 : fr === 0
    out.push(`<line class="${isBase ? 'base' : 'g'}" x1="${g.left}" y1="${f(y)}" x2="${f(width - g.right)}" y2="${f(y)}"/>`)
    out.push(text(g.left - 6, y + 3.5, label, 10, 'end'))
  }
  return out.join('')
}

// One direction of a column's stack: segments touch (the gap is between columns), only the outermost
// gets the round data end
function stackPaths(parts: Parts, baseY: number, k: number, x: number, w: number, dir: 1 | -1, sign: 1 | -1): string {
  const segs: Array<{ c: keyof Parts; h: number }> = []
  for (const c of CATS) {
    const v = finite(parts[c]) * sign
    if (v > 0) segs.push({ c, h: v * k })
  }
  let y = baseY
  let out = ''
  segs.forEach((sg, i) => {
    const isEnd = i === segs.length - 1
    if (dir === 1) {
      const yTop = y - sg.h
      out += isEnd
        ? `<path class="s ${CAT_CLASS[sg.c]}" d="${columnPath(x, yTop, w, sg.h, TREND_RADIUS)}"/>`
        : `<rect class="s ${CAT_CLASS[sg.c]}" x="${f(x)}" y="${f(yTop)}" width="${f(w)}" height="${f(sg.h)}"/>`
      y = yTop
    } else {
      out += isEnd
        ? `<path class="s ${CAT_CLASS[sg.c]}" d="${columnPath(x, -(y + sg.h), w, sg.h, TREND_RADIUS)}" transform="scale(1,-1)"/>`
        : `<rect class="s ${CAT_CLASS[sg.c]}" x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(sg.h)}"/>`
      y += sg.h
    }
  })
  return out
}

function trendBar(b: TrendBarIn, i: number, g: TrendGeom, mode: 'total' | 'delta', yMax: number, curve?: { v: number; max: number }): string {
  const slotX = g.left + i * g.slot
  const x = slotX + (g.slot - g.barW) / 2
  const w = g.barW
  let marks: string
  if (mode === 'delta') {
    const k = g.plotH / 2 / yMax
    const mid = g.top + g.plotH / 2
    const d = b.delta ?? b.parts
    marks = stackPaths(d, mid, k, x, w, 1, 1) + stackPaths(d, mid, k, x, w, -1, -1)
  } else {
    marks = stackPaths(b.parts, g.top + g.plotH, g.plotH / yMax, x, w, 1, 1)
  }
  const hitH = g.plotH + (curve !== undefined ? 16 + CURVE_GAP + CURVE_H : 0)
  const hit = `<rect class="hit" x="${f(slotX)}" y="${g.top}" width="${f(g.slot)}" height="${f(hitH)}" rx="2"/>`
  // a compaction: a small triangle hanging under the baseline
  const base = g.top + g.plotH
  const cut = b.isCompact ? `<path class="cut" d="M${f(x + w / 2)} ${f(base + 2)}l3.5 5h-7Z"/>` : ''
  let dur = ''
  if (curve !== undefined && curve.max > 0 && curve.v > 0) {
    const h = Math.max(1.5, (curve.v / curve.max) * CURVE_H)
    dur = `<path class="cv" d="${columnPath(x, g.curveTop + CURVE_H - h, w, h, 2)}"/>`
  }
  return `<g class="b${b.isSelected === true ? ' on' : ''}">${title(b.title)}${hit}${marks}${cut}${dur}</g>`
}

function trendFlags(bars: readonly TrendBarIn[], g: TrendGeom): string {
  let out = ''
  let lastX = -Infinity
  const y = g.top + g.plotH + 13
  bars.forEach((b, i) => {
    const n = b.step ?? i + 1
    if (n % 5 !== 0) return
    const x = g.left + (i + 0.5) * g.slot
    if (x - lastX < 26) return
    lastX = x
    out += text(x, y, String(n), 10, 'middle')
  })
  return out
}

function curveLabels(curve: readonly number[], g: TrendGeom): string {
  const max = Math.max(0, ...curve.map(finite))
  return (
    text(g.left - 6, g.curveTop + 9, fmtDuration(max), 10, 'end') +
    text(g.left - 6, g.curveTop + CURVE_H, '耗时', 10, 'end') +
    `<line class="g" x1="${g.left}" y1="${f(g.curveTop + CURVE_H + 0.5)}" x2="${f(g.left + g.plotW)}" y2="${f(g.curveTop + CURVE_H + 0.5)}"/>`
  )
}

function trendSource(bars: readonly TrendBarIn[], curve: readonly number[] | undefined, width: number, height: number, mode: 'total' | 'delta', yMax: number): string {
  const hasCurve = curve !== undefined && curve.length > 0
  const g = trendGeom(width, height, bars.length, hasCurve)
  const cmax = hasCurve ? Math.max(1, ...(curve ?? []).map(finite)) : 0
  const anySelected = bars.some(b => b.isSelected === true)
  const body =
    trendAxis(g, width, mode, yMax) +
    (hasCurve ? curveLabels(curve ?? [], g) : '') +
    `<g${anySelected ? ' class="dim"' : ''}>` +
    bars.map((b, i) => trendBar(b, i, g, mode, yMax, hasCurve ? { v: finite(curve?.[i] ?? 0), max: cmax } : undefined)).join('') +
    '</g>' +
    trendFlags(bars, g)
  return svgRoot(width, height, body, TREND_STYLE)
}

function trendScale(bars: readonly TrendBarIn[], mode: 'total' | 'delta', yMax?: number): number {
  if (mode === 'total') return Math.max(1, finite(yMax ?? 0), ...bars.map(b => sumOf(b.parts)))
  let m = 1
  for (const b of bars) {
    const d = b.delta ?? b.parts
    let up = 0
    let down = 0
    for (const c of CATS) {
      const v = finite(d[c])
      if (v > 0) up += v
      else down -= v
    }
    m = Math.max(m, up, down)
  }
  return m
}

export function trendSvg(opts: TrendOpts): TrendOut {
  const width = px(opts.width, 120)
  const curveIn = opts.curve !== undefined && opts.curve.length === opts.bars.length ? opts.curve : undefined
  // the duration strip is added under the plot, not taken from it
  const height = px((opts.height ?? 140) + (curveIn !== undefined ? CURVE_GAP + CURVE_H : 0), 60)
  const fit = Math.max(1, Math.floor(trendGeom(width, height, 1, curveIn !== undefined).plotW))
  let k = Math.max(1, Math.ceil(opts.bars.length / Math.min(TREND_BAR_CAP, fit)))
  for (;;) {
    const folded = k > 1 ? foldBars(opts.bars, curveIn, k, opts.mode) : { bars: opts.bars, curve: curveIn }
    const yMax = trendScale(folded.bars, opts.mode, opts.yMax)
    const source = trendSource(folded.bars, folded.curve, width, height, opts.mode, yMax)
    if (source.length <= TREND_MAX_SOURCE || folded.bars.length <= 1) {
      const alt =
        opts.alt ??
        `上下文趋势：${opts.bars.length} ${opts.mode === 'delta' ? '步的增量' : '步'}，峰值 ${fmtTokens(yMax)}` +
          (k > 1 ? `（每柱 = ${k} 步）` : '')
      return { ...capped({ source, width, height, alt }, TREND_MAX_SOURCE), perBar: k, yMax }
    }
    k = Math.max(k + 1, Math.ceil((k * source.length) / TREND_MAX_SOURCE))
  }
}

// ---------------------------------------------------------------------------------------------
// Timing strip (interactive): spans end to end, gaps removed, ticks at 0/25/50/75/100 %

export type TimingStripOpts = { spans: readonly Span[]; width: number; height?: number; maxBands?: number }

// The session's activity end to end (idle gaps removed), one thin rounded strip clipped to its track
export function timingStripSvg(opts: TimingStripOpts): SvgOut {
  const width = px(opts.width, 60)
  const barH = px(opts.height ?? 10, 4)
  const height = barH + 16
  const strip = stripSegments(opts.spans, opts.maxBands ?? 600)
  const k = strip.totalMs > 0 ? width / strip.totalMs : 0
  const r = barH / 2
  const body: string[] = [
    `<defs><clipPath id="t"><rect x="0" y="0" width="${width}" height="${barH}" rx="${f(r)}"/></clipPath></defs>`,
    rect(0, 0, width, barH, SVG_GRID, ` fill-opacity="0.16" rx="${f(r)}"`),
    '<g clip-path="url(#t)">',
  ]
  for (const s of strip.segments) {
    const tip = `${SPAN_LABEL[s.kind]} ${fmtDuration(s.ms)} · ${fmtClock(s.at)}${s.count > 1 ? ` · ${s.count} 段` : ''}`
    body.push(`<g class="b">${title(tip)}${rect(s.offset * k, 0, Math.max(0.5, s.ms * k), barH, SPAN_COLOR[s.kind])}</g>`)
  }
  body.push('</g>')
  for (const fr of [0, 0.5, 1]) {
    const x = fr * width
    const anchor = fr === 0 ? 'start' : fr === 1 ? 'end' : 'middle'
    body.push(text(x, height - 2, fr === 0 ? '0' : fmtDuration(strip.totalMs * fr), 10, anchor))
  }
  const alt = strip.segments.length === 0 ? '耗时条：暂无数据' : `耗时条：活跃 ${fmtDuration(strip.totalMs)}，${strip.segments.length} 段`
  return capped({ source: svgRoot(width, height, body.join(''), '.b:hover rect{opacity:.7}'), width, height, alt })
}

// ---------------------------------------------------------------------------------------------
// Overview ribbon (non-interactive): every step's total as a thin bar, the visible window outlined

export type RibbonOpts = {
  values: readonly number[]
  // the visible window: bar indexes [from, to)
  from: number
  to: number
  width: number
  height?: number
  // bar indexes with a compaction
  marks?: readonly number[]
}

const RIBBON_ACCENT = CAT_COLOR.assistant

export function overviewRibbonSvg(opts: RibbonOpts): SvgOut {
  const width = px(opts.width, 40)
  const height = px(opts.height ?? 22, 8)
  const n = opts.values.length
  const columns = Math.max(1, Math.min(n, width))
  const per = n / columns
  const peaks: number[] = []
  for (let c = 0; c < columns; c++) {
    const a = Math.floor(c * per)
    const b = Math.max(a + 1, Math.floor((c + 1) * per))
    peaks.push(Math.max(0, ...opts.values.slice(a, b).map(finite)))
  }
  const max = Math.max(1, ...peaks)
  const colW = width / columns
  const body: string[] = []
  if (n > 0) {
    const from = Math.max(0, Math.min(n, opts.from))
    const to = Math.max(from, Math.min(n, opts.to))
    const x0 = (from / n) * width
    const x1 = (to / n) * width
    body.push(rrect(x0, 0, Math.max(3, x1 - x0), height, 3, RIBBON_ACCENT, ' fill-opacity="0.14"'))
  }
  peaks.forEach((v, c) => {
    const h = (v / max) * (height - 3)
    const inWindow = c * colW >= ((opts.from / Math.max(1, n)) * width) - 0.5 && c * colW < (opts.to / Math.max(1, n)) * width
    if (h > 0) body.push(rect(c * colW, height - h, Math.max(0.5, colW - (colW >= 3 ? 1 : 0)), h, inWindow ? RIBBON_ACCENT : 'currentColor', inWindow ? ' fill-opacity="0.85"' : ' fill-opacity="0.32"'))
  })
  for (const m of opts.marks ?? []) {
    if (m < 0 || m >= n) continue
    const mx = (m / Math.max(1, n)) * width
    body.push(`<path d="M${f(mx)} 0l3 4h-6Z" fill="currentColor" fill-opacity="0.7"/>`)
  }
  const alt = n === 0 ? '总览：暂无步骤' : `总览：共 ${n} 步，当前显示第 ${Math.min(n, opts.from + 1)}–${Math.min(n, opts.to)} 步`
  return capped({ source: svgRoot(width, height, body.join('')), width, height, alt })
}

// ---------------------------------------------------------------------------------------------
// DNA strip (interactive): one band per context item in the order the model reads them

export type DnaBand = { label: string; tokens: number; color: string }
export type DnaOpts = { bands: readonly DnaBand[]; width: number; height?: number; maxBands?: number }

function foldDna(bands: readonly DnaBand[], cap: number): { bands: DnaBand[]; perBand: number } {
  if (bands.length <= cap) return { bands: bands.slice(), perBand: 1 }
  const k = Math.ceil(bands.length / cap)
  const out: DnaBand[] = []
  for (let i = 0; i < bands.length; i += k) {
    const group = bands.slice(i, i + k)
    let lead = group[0] as DnaBand
    for (const b of group) if (b.tokens > lead.tokens) lead = b
    const tokens = group.reduce((a, b) => a + Math.max(0, finite(b.tokens)), 0)
    out.push({ label: `第 ${i + 1}–${i + group.length} 项（最大：${lead.label}）`, tokens, color: lead.color })
  }
  return { bands: out, perBand: k }
}

export function dnaStripSvg(opts: DnaOpts): SvgOut & { perBand: number } {
  const width = px(opts.width, 40)
  const height = px(opts.height ?? 12, 4)
  const folded = foldDna(opts.bands.filter(b => finite(b.tokens) > 0), Math.max(1, opts.maxBands ?? 600))
  const total = folded.bands.reduce((a, b) => a + b.tokens, 0)
  const k = total > 0 ? width / total : 0
  // a rounded strip: the bands are clipped to it, the empty track faint under them
  const body: string[] = [
    `<clipPath id="d"><rect width="${width}" height="${height}" rx="4"/></clipPath>`,
    `<g clip-path="url(#d)">`,
    rect(0, 0, width, height, FREE_COLOR, ' fill-opacity="0.2"'),
  ]
  let x = 0
  for (const b of folded.bands) {
    const w = b.tokens * k
    body.push(`<g class="b">${title(`${b.label} · ≈${fmtTokens(b.tokens)} · ${fmtPct(b.tokens / total)}`)}${rect(x, 0, Math.max(0.4, w), height, b.color)}</g>`)
    x += w
  }
  body.push('</g>')
  const alt = `上下文 DNA：${opts.bands.length} 项，≈${fmtTokens(total)}`
  const out = capped({ source: svgRoot(width, height, body.join(''), '.b:hover rect{opacity:.7}'), width, height, alt })
  return { ...out, perBand: folded.perBand }
}

// ---------------------------------------------------------------------------------------------
// Insights: daily bars and the 8-week heatmap (interactive)

export type DayBar = { key: string; label: string; value: number }
export type BarsOpts = {
  days: readonly DayBar[]
  width: number
  height?: number
  color?: string
  format?: (n: number) => string
}

export function barsSvg(opts: BarsOpts): SvgOut {
  const width = px(opts.width, 80)
  const height = px(opts.height ?? 120, 50)
  const format = opts.format ?? ((n: number) => fmtTokens(n))
  const color = opts.color ?? CAT_COLOR.assistant
  const top = 14
  const bottom = 16
  const plotH = height - top - bottom
  const n = Math.max(1, opts.days.length)
  const slot = width / n
  const barW = Math.max(2, Math.min(24, slot * 0.55))
  const max = Math.max(1, ...opts.days.map(d => finite(d.value)))
  const body: string[] = [`<line x1="0" y1="${top + plotH + 0.5}" x2="${width}" y2="${top + plotH + 0.5}" stroke="${SVG_GRID}" stroke-opacity="0.45"/>`]
  const peakAt = opts.days.reduce((best, d, i) => (finite(d.value) > finite(opts.days[best]?.value ?? 0) ? i : best), 0)
  opts.days.forEach((d, i) => {
    const v = Math.max(0, finite(d.value))
    const h = Math.max(v > 0 ? 2 : 0, (v / max) * plotH)
    const cx = (i + 0.5) * slot
    body.push(
      `<g class="b">${title(`${d.key} · ${format(v)}`)}` +
        rect(i * slot, top, slot, plotH, 'transparent') +
        (h > 0 ? `<path d="${columnPath(cx - barW / 2, top + plotH - h, barW, h, 4)}" fill="${color}"/>` : '') +
        '</g>',
    )
    // label the peak and today, not every bar
    if (v > 0 && (i === peakAt || i === opts.days.length - 1)) body.push(text(cx, top + plotH - h - 4, format(v), 10, 'middle', ' font-weight="600"'))
    body.push(text(cx, height - 3, d.label, 10, 'middle'))
  })
  const alt = `每日用量：${opts.days.map(d => `${d.label} ${format(finite(d.value))}`).join('，') || '暂无数据'}`
  return capped({ source: svgRoot(width, height, body.join(''), '.b:hover rect{opacity:.8}'), width, height, alt })
}

export type HeatmapOpts = {
  // value per local day, `YYYY-MM-DD`
  values: Readonly<Record<string, number>>
  // a moment of the last day shown (its week is the last column)
  end: number
  weeks?: number
  width: number
  format?: (n: number) => string
  color?: string
}

const WEEKDAY_LABELS = ['一', '', '三', '', '五', '', '日']

// The Monday that starts the week of `ms`, local time
function mondayOf(ms: number): Date {
  const d = new Date(ms)
  const back = (d.getDay() + 6) % 7
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back)
}

function heatLevel(v: number, max: number): number {
  if (!(v > 0) || !(max > 0)) return 0
  return Math.min(4, Math.max(1, Math.ceil((v / max) * 4)))
}

export function heatmapSvg(opts: HeatmapOpts): SvgOut {
  const weeks = Math.max(1, Math.min(53, Math.round(opts.weeks ?? 8)))
  const format = opts.format ?? ((n: number) => fmtTokens(n))
  const color = opts.color ?? CAT_COLOR.assistant
  const left = 16
  const top = 14
  const width = px(opts.width, 80)
  const cell = Math.max(6, Math.min(22, Math.floor((width - left) / weeks) - 2))
  const pitch = cell + 2
  const height = top + pitch * 7
  const first = mondayOf(opts.end)
  first.setDate(first.getDate() - (weeks - 1) * 7)
  const endKey = dayKey(opts.end)
  let max = 0
  for (const v of Object.values(opts.values)) max = Math.max(max, finite(v))
  const body: string[] = []
  WEEKDAY_LABELS.forEach((label, r) => {
    if (label !== '') body.push(text(0, top + r * pitch + cell - 1, label, 9))
  })
  let lastMonth = -1
  let active = 0
  for (let w = 0; w < weeks; w++) {
    const monday = new Date(first.getFullYear(), first.getMonth(), first.getDate() + w * 7)
    if (monday.getMonth() !== lastMonth) {
      lastMonth = monday.getMonth()
      if (w < weeks - 1 || weeks === 1) body.push(text(left + w * pitch, 10, `${lastMonth + 1}月`, 9))
    }
    for (let r = 0; r < 7; r++) {
      const day = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + r)
      const key = dayKey(day.getTime())
      if (key > endKey) continue
      const v = Math.max(0, finite(opts.values[key] ?? 0))
      if (v > 0) active++
      const level = heatLevel(v, max)
      const fill = level === 0 ? `fill="${SVG_GRID}" fill-opacity="0.14"` : `fill="${color}" fill-opacity="${[0, 0.3, 0.5, 0.75, 1][level]}"`
      body.push(`<rect class="d" x="${left + w * pitch}" y="${top + r * pitch}" width="${cell}" height="${cell}" rx="2" ${fill}>${title(`${key} · ${format(v)}`)}</rect>`)
    }
  }
  const alt = `近 ${weeks} 周热力图：${active} 天有用量，单日最高 ${format(max)}`
  return capped({ source: svgRoot(width, height, body.join(''), `.d:hover{stroke:${SVG_TEXT};stroke-width:1}`), width, height, alt })
}
