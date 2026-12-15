import { describe, expect, test } from 'claude-code/testing'

import { CAT_COLOR, SVG_TEXT, emptyParts } from './schema'
import type { Parts, Span } from './schema'
import {
  TREND_MAX_SOURCE,
  barsSvg,
  dnaStripSvg,
  rankedBarsSvg,
  segmentedBarSvg,
  donutSvg,
  escapeXml,
  heatmapSvg,
  overviewRibbonSvg,
  stackedBarSvg,
  timingStripSvg,
  trendSvg,
} from './view/svg'
import type { SvgOut, TrendBarIn } from './view/svg'

function parts(p: Partial<Parts>): Parts {
  return { ...emptyParts(), ...p }
}

function count(source: string, needle: string): number {
  return source.split(needle).length - 1
}

// One root svg, a size within the renderer's limits, every text in the neutral fill
function wellFormed(out: SvgOut): void {
  expect(out.source.startsWith('<svg ')).toBe(true)
  expect(out.source.endsWith('</svg>')).toBe(true)
  expect(count(out.source, '<svg')).toBe(1)
  expect(out.source).toContain(`width="${out.width}"`)
  expect(out.width).toBeGreaterThan(0)
  expect(out.width).toBeLessThanOrEqual(4096)
  expect(out.height).toBeGreaterThan(0)
  expect(out.height).toBeLessThanOrEqual(4096)
  expect(out.source.length).toBeLessThanOrEqual(131_072)
  expect(out.alt.length).toBeGreaterThan(0)
  // text wears the neutral ink; a share printed inside a coloured block wears white or near-black
  for (const tag of out.source.match(/<text[^>]*>/g) ?? []) {
    expect([`fill="${SVG_TEXT}"`, 'fill="#ffffff"', 'fill="#0b0b0b"'].some(f => tag.includes(f))).toBe(true)
  }
  expect(out.source).not.toContain('NaN')
  expect(out.source).not.toContain('Infinity')
  expect(out.source).not.toMatch(/<script|foreignObject|<image|data-/)
}

function bars(n: number, p: Partial<TrendBarIn> = {}): TrendBarIn[] {
  return Array.from({ length: n }, (_, i) => ({
    parts: parts({ system: 9000, tools: 20000, user: 100 * i, tool: 300 * i }),
    title: `第 1 轮 · 第 ${i + 1} 步`,
    isCompact: false,
    step: i + 1,
    ...p,
  }))
}

describe('escaping', () => {
  test('XML special characters', () => {
    expect(escapeXml(`<a href="x">&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;')
  })
})

describe('donut', () => {
  const slices = [
    { label: '系统提示词', value: 300, color: '#6366F1' },
    { label: '工具 <定义>', value: 100, color: '#F59E0B' },
    { label: '空', value: 0, color: '#000000' },
  ]

  test('one path with a title per non-empty slice, centre lines, hover style', () => {
    const out = donutSvg({ slices, centreTop: '400', centreBottom: '总用量', size: 120 })
    wellFormed(out)
    expect(count(out.source, '<path')).toBe(2)
    expect(count(out.source, '<title>')).toBe(2)
    expect(out.source).toContain('<title>系统提示词 · 300 · 75.0%</title>')
    expect(out.source).toContain('工具 &lt;定义&gt;')
    expect(out.source).toContain(':hover')
    expect(out.source).toContain('font-weight="600"')
    expect(out.source).toContain('>总用量</text>')
    expect(out.width).toBe(120)
    expect(out.alt).toContain('系统提示词 75.0%')
  })

  test('deterministic', () => {
    expect(donutSvg({ slices, centreTop: 'x' }).source).toBe(donutSvg({ slices, centreTop: 'x' }).source)
  })

  test('a single slice draws a full ring', () => {
    const out = donutSvg({ slices: [{ label: 'a', value: 5, color: '#111111' }], centreTop: '5' })
    wellFormed(out)
    expect(count(out.source, '<path')).toBe(1)
    expect(count(out.source, 'A')).toBeGreaterThanOrEqual(4)
  })

  test('empty: a grey ring and no slices', () => {
    const out = donutSvg({ slices: [], centreTop: '—', format: n => `${n} ms` })
    wellFormed(out)
    expect(count(out.source, '<path')).toBe(0)
    expect(out.source).toContain('<circle')
    expect(out.alt).toContain('暂无数据')
  })
})

describe('stacked bar', () => {
  test('a thin segmented bar: a rounded block per non-empty category over the track, a threshold tick', () => {
    const out = stackedBarSvg({
      parts: parts({ system: 10, tools: 20, tool: 70 }),
      window: 1000,
      buffer: 100,
      threshold: 800,
      width: 300,
    })
    wellFormed(out)
    // track + 3 categories + the threshold tick
    expect(count(out.source, '<rect')).toBe(5)
    expect(count(out.source, '<title>')).toBe(3)
    // the track follows the theme (the text colour), faintly
    expect(out.source).toContain('fill="currentColor" fill-opacity="0.10"')
    expect(out.source).toContain('rx="4"')
    expect(out.alt).toContain('100 / 1.0k')
  })

  test('over the window: scaled to what is used, the block fills the track', () => {
    const out = stackedBarSvg({ parts: parts({ user: 2000 }), window: 1000, width: 100 })
    wellFormed(out)
    expect(out.source).toContain(`width="100" height="8" rx="4" fill="${CAT_COLOR.user}"`)
  })

  test('empty and zero window', () => {
    wellFormed(stackedBarSvg({ parts: emptyParts(), window: 0, width: 10 }))
  })
})

describe('trend', () => {
  test('one group with a title per bar, y ticks, flags every 5', () => {
    const out = trendSvg({ bars: bars(12), width: 400, mode: 'total' })
    wellFormed(out)
    expect(count(out.source, '<g class="b">')).toBe(12)
    expect(count(out.source, '<title>')).toBe(12)
    expect(out.perBar).toBe(1)
    expect(out.yMax).toBe(9000 + 20000 + 1100 + 3300)
    expect(out.source).toContain('>33.4k</text>')
    expect(out.source).toContain('>0</text>')
    expect(out.source).toContain('>5</text>')
    expect(out.source).toContain('>10</text>')
    expect(out.source).not.toContain('>15</text>')
  })

  test('selection dims the rest, compaction glyph, durations on their own strip', () => {
    const b = bars(6)
    b[2] = { ...(b[2] as TrendBarIn), isCompact: true }
    b[4] = { ...(b[4] as TrendBarIn), isSelected: true }
    const out = trendSvg({ bars: b, width: 300, mode: 'total', curve: [1000, 2000, 60_000, 500, 0, 3000] })
    wellFormed(out)
    // the selected bar stays at full strength while the others dim
    expect(count(out.source, 'class="b on"')).toBe(1)
    expect(out.source).toContain('<g class="dim">')
    expect(count(out.source, 'class="cut"')).toBe(1)
    // durations: a strip of small columns under the plot, on its own scale (no second axis)
    expect(count(out.source, 'class="cv"')).toBe(5)
    expect(out.source).toContain('>1m0s</text>')
    expect(out.source).toContain('>耗时</text>')
    expect(out.source).not.toContain('polyline')
  })

  test('a curve of the wrong length is ignored', () => {
    expect(trendSvg({ bars: bars(3), width: 300, mode: 'total', curve: [1] }).source).not.toContain('class="cv"')
  })

  test('yMax extends the scale', () => {
    expect(trendSvg({ bars: bars(2), width: 300, mode: 'total', yMax: 1_000_000 }).yMax).toBe(1_000_000)
  })

  test('delta mode: gains up, losses down from a middle baseline', () => {
    const b: TrendBarIn[] = [
      { parts: parts({ user: 10 }), delta: parts({}), title: 'a', isCompact: false },
      { parts: parts({ user: 10, tool: 40 }), delta: parts({ tool: 40, user: -20 }), title: 'b', isCompact: false },
    ]
    const out = trendSvg({ bars: b, width: 300, height: 140, mode: 'delta' })
    wellFormed(out)
    expect(out.yMax).toBe(40)
    expect(out.source).toContain('>+40</text>')
    expect(out.source).toContain('>-40</text>')
    expect(out.source).toContain('class="s c6"')
    expect(out.source).toContain('class="s c2"')
  })

  test('titles are escaped', () => {
    const out = trendSvg({ bars: bars(1, { title: '<b>&' }), width: 300, mode: 'total' })
    expect(out.source).toContain('<title>&lt;b&gt;&amp;</title>')
  })

  test('empty', () => {
    const out = trendSvg({ bars: [], width: 300, mode: 'total' })
    wellFormed(out)
    expect(count(out.source, '<g class="b">')).toBe(0)
  })

  test('1500 steps fold into buckets under the source budget, quickly', () => {
    const many = bars(1500)
    many[700] = { ...(many[700] as TrendBarIn), isCompact: true }
    const t0 = performance.now()
    const out = trendSvg({ bars: many, width: 900, mode: 'total', curve: many.map((_, i) => i * 10) })
    expect(performance.now() - t0).toBeLessThan(200)
    wellFormed(out)
    expect(out.source.length).toBeLessThanOrEqual(TREND_MAX_SOURCE)
    expect(out.perBar).toBeGreaterThan(1)
    expect(count(out.source, '<g class="b">')).toBe(Math.ceil(1500 / out.perBar))
    expect(out.source).toContain(`每柱 = ${out.perBar} 步`)
    expect(out.alt).toContain(`每柱 = ${out.perBar} 步`)
    expect(count(out.source, 'class="cut"')).toBe(1)
  })

  test('600 bars at full width still fit the budget', () => {
    const out = trendSvg({ bars: bars(600), width: 4000, mode: 'delta' })
    wellFormed(out)
    expect(out.source.length).toBeLessThanOrEqual(TREND_MAX_SOURCE)
  })
})

describe('timing strip', () => {
  const span = (kind: Span['kind'], start: number, end: number): Span => ({ kind, start, end, step: 1 })

  test('a band with a title per merged segment, five ticks', () => {
    const out = timingStripSvg({ spans: [span('ttft', 0, 1000), span('tool', 1000, 3000), span('text', 500_000, 501_000)], width: 400 })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBe(3)
    expect(out.source).toContain('<title>工具执行 2.0s')
    // ticks at the start, the middle and the end
    expect(count(out.source, '<text')).toBe(3)
    expect(out.source).toContain('>4.0s</text>')
    expect(out.source).toContain('clip-path="url(#t)"')
    expect(out.alt).toContain('4.0s')
  })

  test('empty', () => {
    const out = timingStripSvg({ spans: [], width: 300 })
    wellFormed(out)
    expect(out.alt).toContain('暂无数据')
  })

  test('thousands of spans stay under the cap', () => {
    const spans: Span[] = []
    for (let i = 0; i < 3000; i++) spans.push(span(i % 2 === 0 ? 'think' : 'tool', i * 100, i * 100 + 90))
    const out = timingStripSvg({ spans, width: 600 })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBeLessThanOrEqual(600)
  })
})

describe('overview ribbon', () => {
  test('columns, window highlight, compaction marks', () => {
    const out = overviewRibbonSvg({ values: [1, 2, 3, 4, 5, 6, 7, 8], from: 4, to: 8, width: 160, marks: [2] })
    wellFormed(out)
    // the window: a soft band, its columns in the accent; the rest follow the theme; a compaction mark
    expect(out.source).toContain(`fill="${CAT_COLOR.assistant}" fill-opacity="0.14"`)
    expect(out.source).toContain('fill="currentColor" fill-opacity="0.32"')
    expect(out.source).toContain('<path d="M')
    expect(out.alt).toContain('共 8 步，当前显示第 5–8 步')
  })

  test('more steps than pixels', () => {
    const out = overviewRibbonSvg({ values: Array.from({ length: 1500 }, (_, i) => i), from: 1400, to: 1500, width: 300 })
    wellFormed(out)
    expect(count(out.source, '<rect')).toBeLessThanOrEqual(302)
  })

  test('empty', () => {
    wellFormed(overviewRibbonSvg({ values: [], from: 0, to: 0, width: 200 }))
  })
})

describe('DNA strip', () => {
  test('a band per item in read order with titles', () => {
    const out = dnaStripSvg({
      bands: [
        { label: '系统提示词', tokens: 3000, color: '#6366F1' },
        { label: 'Read 结果', tokens: 1000, color: '#14B8A6' },
        { label: '空', tokens: 0, color: '#000000' },
      ],
      width: 400,
    })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBe(2)
    expect(out.source).toContain('<title>系统提示词 · ≈3.0k · 75.0%</title>')
    expect(out.source.indexOf('系统提示词')).toBeLessThan(out.source.indexOf('Read 结果'))
    expect(out.perBand).toBe(1)
  })

  test('folds past maxBands', () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ label: `#${i}`, tokens: 10 + (i % 7), color: '#3B82F6' }))
    const out = dnaStripSvg({ bands: many, width: 600, maxBands: 300 })
    wellFormed(out)
    expect(out.perBand).toBe(7)
    expect(count(out.source, '<title>')).toBe(Math.ceil(2000 / 7))
  })
})

describe('insights charts', () => {
  test('daily bars: a title per day, value labels on non-empty days', () => {
    const days = [
      { key: '2026-10-24', label: '24', value: 0 },
      { key: '2026-10-25', label: '25', value: 1_200_000 },
      { key: '2026-10-26', label: '26', value: 300_000 },
    ]
    const out = barsSvg({ days, width: 300 })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBe(3)
    expect(out.source).toContain('<title>2026-10-25 · 1.2M</title>')
    expect(out.source).toContain('>300.0k</text>')
    wellFormed(barsSvg({ days: [], width: 300 }))
  })

  test('heatmap: 8 weeks × 7 days up to the end day, levels by value', () => {
    const end = new Date(2026, 9, 30, 12).getTime()
    const out = heatmapSvg({ values: { '2026-10-30': 100, '2026-10-29': 10, '2026-09-08': 50 }, end, width: 300 })
    wellFormed(out)
    // 2026-10-30 is a Friday: the last week shows Monday to Friday
    expect(count(out.source, 'class="d"')).toBe(7 * 7 + 5)
    expect(out.source).toContain('<title>2026-10-30 · 100</title>')
    expect(out.source).toContain('fill-opacity="1"')
    expect(out.source).not.toContain('2026-10-31')
    expect(out.alt).toContain('3 天有用量')
    expect(out.source).toContain('月</text>')
  })

  test('heatmap with no data', () => {
    const out = heatmapSvg({ values: {}, end: new Date(2026, 9, 26).getTime(), width: 200, weeks: 2 })
    wellFormed(out)
    expect(count(out.source, 'class="d"')).toBe(7 + 1)
  })
})

describe('ranked bars', () => {
  const items = [
    { label: '工具调用', value: 860, color: '#199e70' },
    { label: '技能注入', value: 31, color: '#c98500' },
    { label: '工具定义', value: 28, color: '#9085e9' },
    { label: '空', value: 0, color: '#000000' },
    { label: '注入 <内容>', value: 26, color: '#d55181' },
  ]

  test('largest first, one rounded bar and one title per part, value and share at the end', () => {
    const out = rankedBarsSvg({ items, width: 360 })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBe(4)
    expect(out.source.indexOf('工具调用')).toBeLessThan(out.source.indexOf('技能注入'))
    expect(out.source).toContain('注入 &lt;内容&gt;')
    expect(out.source).toContain('>91.0%</tspan>')
    expect(out.height).toBe(4 * 22)
  })

  test('the tail folds into one neutral row', () => {
    const out = rankedBarsSvg({ items, width: 360, top: 2 })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBe(3)
    expect(out.source).toContain('其他 2 项')
  })

  test('empty', () => {
    const out = rankedBarsSvg({ items: [], width: 300 })
    wellFormed(out)
    expect(out.alt).toBe('暂无数据')
  })
})

describe('segmented bar', () => {
  const parts = [
    { label: '模型等待', value: 25, color: '#3987e5' },
    { label: '模型回复', value: 2, color: '#d55181' },
    { label: '工具执行', value: 73, color: '#199e70' },
  ]

  test('tall: blocks with 2px gaps; a share printed only where it fits, in white or near-black', () => {
    const out = segmentedBarSvg({ parts, width: 300, size: 'tall' })
    wellFormed(out)
    expect(count(out.source, '<title>')).toBe(3)
    expect(out.source).toContain('>25%</text>')
    expect(out.source).toContain('>73%</text>')
    expect(out.source.includes('>2%</text>')).toBe(false)
    expect(out.height).toBe(26)
  })

  test('thin: 8px, no text, a mark tick when given', () => {
    const out = segmentedBarSvg({ parts, width: 300, mark: 50 })
    wellFormed(out)
    expect(count(out.source, '<text')).toBe(0)
    expect(out.height).toBe(18)
  })
})
