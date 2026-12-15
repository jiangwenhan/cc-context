import { describe, expect, test } from 'claude-code/testing'

import { CATS, INSIGHTS_MAX, emptyLedger, emptyParts } from './schema'
import type { Composition, Insights, Parts, SessionSummary, Span, Step, Totals } from './schema'
import { activeByDay, aggregate, billedTokens, rangeStartDay, sortRows, summarize, upsertSummary } from './insights'
import { dayKey } from './model'

const DAY = 86_400_000
const HOUR = 3_600_000
// Noon, local time, on a fixed day: day arithmetic stays clear of midnight
const NOW = new Date(2026, 9, 30, 12, 0, 0).getTime()

function parts(p: Partial<Parts>): Parts {
  return { ...emptyParts(), ...p }
}

function totals(t: Partial<Totals>): Totals {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, ...t }
}

function step(i: number, at: number, t: Partial<Step> = {}): Step {
  return {
    id: `s${i}`,
    turn: 1,
    step: i,
    at,
    model: 'claude-opus-5',
    parts: parts({ system: 100 }),
    prompt: 1000,
    input: 10,
    cacheRead: 900,
    cacheWrite: 90,
    output: 50,
    tools: [],
    source: 'live',
    ...t,
  }
}

// One session per `daysAgo`, `tokens` billed on that day (all cache reads + output)
function summary(id: string, daysAgo: number, tokens: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  const at = NOW - daysAgo * DAY
  return {
    sessionId: id,
    title: `会话 ${id}`,
    cwd: `/Users/me/proj-${id}`,
    firstAt: at - HOUR,
    lastAt: at,
    turns: 4,
    steps: 10,
    toolCalls: 6,
    activeMs: 600_000,
    totals: totals({ input: tokens * 0.1, cacheRead: tokens * 0.6, cacheWrite: tokens * 0.1, output: tokens * 0.2 }),
    context: tokens / 2,
    window: 1_000_000,
    parts: parts({ system: 10, tools: 20, user: 30 }),
    days: { [dayKey(at)]: { tokens, steps: 10, activeMs: 600_000 } },
    ...extra,
  }
}

// 25 sessions spread over 60 days, newest first
function seeded(): Insights {
  const sessions = Array.from({ length: 25 }, (_, i) => summary(`s${i}`, Math.round((i * 60) / 25), 1000 * (i + 1)))
  return { v: 1, sessions, updatedAt: NOW }
}

describe('summarize', () => {
  test('totals, steps by day, context from the live composition', () => {
    const ledger = emptyLedger('abc12345-6789', NOW - 2 * DAY)
    ledger.steps = [step(1, NOW - DAY - HOUR), step(2, NOW - HOUR), step(3, NOW - HOUR + 60_000)]
    ledger.droppedSteps = 2
    ledger.turns = 2
    ledger.toolTally = { Bash: 3, Read: 4 }
    ledger.totals = totals({ input: 30, cacheRead: 2700, cacheWrite: 270, output: 150 + 500 })
    ledger.updatedAt = NOW
    const live = { used: 4321, window: 200_000, parts: parts({ system: 4321 }), model: 'm' } as unknown as Composition
    const s = summarize(ledger, live, { title: '', cwd: '/Users/me/demo', costUsd: 1.25 })

    expect(s.title).toBe('demo')
    expect(s.steps).toBe(5)
    expect(s.toolCalls).toBe(7)
    expect(s.context).toBe(4321)
    expect(s.window).toBe(200_000)
    expect(s.costUsd).toBe(1.25)
    expect(s.firstAt).toBe(NOW - DAY - HOUR)
    // each kept step bills prompt + output on its start day; the rest (dropped steps) on the first day
    const yesterday = s.days[dayKey(NOW - DAY)]
    const today = s.days[dayKey(NOW)]
    expect(today?.tokens).toBe(2 * 1050)
    expect(today?.steps).toBe(2)
    expect(yesterday?.tokens).toBe(billedTokens(s.totals) - 2 * 1050)
    expect(yesterday?.steps).toBe(1 + 2)
    const daySum = Object.values(s.days).reduce((a, d) => a + d.tokens, 0)
    expect(daySum).toBe(billedTokens(s.totals))
  })

  test('without a live composition the last step stands for the context', () => {
    const ledger = emptyLedger('id', NOW)
    ledger.steps = [step(1, NOW, { prompt: 777, parts: parts({ user: 777 }) })]
    const s = summarize(ledger, null, { title: '标题', cwd: '' })
    expect(s.title).toBe('标题')
    expect(s.context).toBe(777)
    expect(s.parts.user).toBe(777)
  })

  test('an imported ledger dates the session by its steps, not by the import', () => {
    const ledger = emptyLedger('old', NOW - 40 * DAY)
    ledger.steps = [step(1, NOW - 40 * DAY), step(2, NOW - 39 * DAY, { durationMs: 5000 }), step(3, 0)]
    ledger.updatedAt = NOW
    ledger.totals = totals({ cacheRead: 3000, output: 150 })
    const s = summarize(ledger, null, { title: 't', cwd: '/x' })
    expect(s.firstAt).toBe(NOW - 40 * DAY)
    expect(s.lastAt).toBe(NOW - 39 * DAY + 5000)
    expect(s.days['']).toBeUndefined()
    expect(s.days[dayKey(NOW - 40 * DAY)]?.steps).toBe(2)
  })

  test('active time joins spans closer than 2 minutes and drops idle gaps', () => {
    const t0 = NOW - HOUR
    const spans: Span[] = [
      { kind: 'ttft', start: t0, end: t0 + 1000, step: 1 },
      { kind: 'text', start: t0 + 1000, end: t0 + 5000, step: 1 },
      { kind: 'tool', start: t0 + 65_000, end: t0 + 70_000, step: 1 },
      // 10 minutes later: idle in between
      { kind: 'ttft', start: t0 + 670_000, end: t0 + 672_000, step: 2 },
    ]
    const byDay = activeByDay(spans)
    expect(byDay[dayKey(t0)]).toBe(70_000 + 2000)
  })
})

describe('upsertSummary', () => {
  test('replaces the same session and keeps newest first', () => {
    const a = summary('a', 3, 100)
    const b = summary('b', 1, 100)
    let ins = upsertSummary(undefined, a)
    ins = upsertSummary(ins, b)
    ins = upsertSummary(ins, { ...a, lastAt: NOW, turns: 9 })
    expect(ins.sessions.map(s => s.sessionId)).toEqual(['a', 'b'])
    expect(ins.sessions[0]?.turns).toBe(9)
    expect(ins.v).toBe(1)
  })

  test('caps the index at INSIGHTS_MAX by last activity', () => {
    let ins: Insights | undefined
    for (let i = 0; i < INSIGHTS_MAX + 20; i++) ins = upsertSummary(ins, summary(`x${i}`, (i % 50) / 10, 10, { lastAt: NOW - i * 1000 }))
    expect(ins?.sessions).toHaveLength(INSIGHTS_MAX)
    expect(ins?.sessions[0]?.sessionId).toBe('x0')
    expect(ins?.sessions.some(s => s.sessionId === `x${INSIGHTS_MAX + 19}`)).toBe(false)
  })

  test('drops day entries older than 120 days, keeps the totals', () => {
    const old = summary('old', 0, 500, {
      days: {
        [dayKey(NOW - 200 * DAY)]: { tokens: 300, steps: 3, activeMs: 1 },
        [dayKey(NOW)]: { tokens: 200, steps: 2, activeMs: 1 },
      },
    })
    const ins = upsertSummary(undefined, old)
    const kept = ins.sessions[0]
    expect(Object.keys(kept?.days ?? {})).toEqual([dayKey(NOW)])
    expect(kept?.totals).toEqual(old.totals)
  })

  test('a stored index stays small: 300 sessions under 1 MiB of JSON', () => {
    let ins: Insights | undefined
    for (let i = 0; i < INSIGHTS_MAX; i++) {
      const days: SessionSummary['days'] = {}
      for (let d = 0; d < 10; d++) days[dayKey(NOW - d * DAY)] = { tokens: 1e6, steps: 40, activeMs: 3e6 }
      ins = upsertSummary(ins, summary(`session-${i}-0123456789abcdef`, i / 10, 1e7, { days }))
    }
    expect(JSON.stringify(ins).length).toBeLessThan(1024 * 1024)
  })
})

describe('aggregate', () => {
  test('range start days', () => {
    expect(rangeStartDay('today', NOW)).toBe(dayKey(NOW))
    expect(rangeStartDay('7d', NOW)).toBe(dayKey(NOW - 6 * DAY))
    expect(rangeStartDay('30d', NOW)).toBe(dayKey(NOW - 29 * DAY))
    expect(rangeStartDay('all', NOW)).toBeNull()
  })

  test('sessions and tokens per range', () => {
    const ins = seeded()
    const expectRange = (range: 'today' | '7d' | '30d' | 'all', maxDaysAgo: number) => {
      const inRange = ins.sessions.filter(s => s.lastAt >= NOW - maxDaysAgo * DAY - HOUR)
      const agg = aggregate(ins, range, NOW)
      expect(agg.kpis.sessions).toBe(inRange.length)
      expect(agg.kpis.tokens).toBe(inRange.reduce((a, s) => a + billedTokens(s.totals), 0))
      expect(agg.sessions).toHaveLength(inRange.length)
    }
    expectRange('today', 0)
    expectRange('7d', 6)
    expectRange('30d', 29)
    expectRange('all', 1000)
  })

  test('a session spanning days counts only its days in range', () => {
    const s = summary('span', 0, 1000, {
      days: {
        [dayKey(NOW - 10 * DAY)]: { tokens: 750, steps: 3, activeMs: 3000 },
        [dayKey(NOW)]: { tokens: 250, steps: 1, activeMs: 1000 },
      },
    })
    const agg = aggregate({ v: 1, sessions: [s], updatedAt: NOW }, 'today', NOW)
    expect(agg.kpis.tokens).toBe(250)
    expect(agg.kpis.turns).toBe(1)
    expect(agg.kpis.activeMs).toBe(1000)
    expect(agg.sessions[0]?.rangeTokens).toBe(250)
    expect(agg.sessions[0]?.tokens).toBe(1000)
  })

  test('cache hit = cacheRead / (input + cacheRead + cacheWrite)', () => {
    const a = summary('a', 0, 0, { totals: totals({ input: 100, cacheRead: 800, cacheWrite: 100, output: 10 }), days: { [dayKey(NOW)]: { tokens: 1010, steps: 1, activeMs: 0 } } })
    const b = summary('b', 0, 0, { totals: totals({ input: 0, cacheRead: 0, cacheWrite: 1000, output: 10 }), days: { [dayKey(NOW)]: { tokens: 1010, steps: 1, activeMs: 0 } } })
    const agg = aggregate({ v: 1, sessions: [a, b], updatedAt: NOW }, 'all', NOW)
    expect(Math.round(agg.kpis.cacheHit * 1e6) / 1e6).toBe(0.4)
    expect(Math.round((agg.sessions.find(r => r.summary.sessionId === 'a')?.cacheHit ?? 0) * 1e6) / 1e6).toBe(0.8)
  })

  test('cost only when some session carries it', () => {
    const ins = seeded()
    expect(aggregate(ins, 'all', NOW).kpis.costUsd).toBeUndefined()
    const withCost = { ...ins, sessions: ins.sessions.map((s, i) => (i < 2 ? { ...s, costUsd: 1.5 } : s)) }
    expect(aggregate(withCost, 'all', NOW).kpis.costUsd).toBe(3)
  })

  test('7 day bars and the 56 day heatmap end today, oldest first', () => {
    const agg = aggregate(seeded(), '7d', NOW)
    expect(agg.days7).toHaveLength(7)
    expect(agg.heat).toHaveLength(56)
    expect(agg.days7[6]?.day).toBe(dayKey(NOW))
    expect(agg.days7[0]?.day).toBe(dayKey(NOW - 6 * DAY))
    expect(agg.heat[0]?.day).toBe(dayKey(NOW - 55 * DAY))
    // s0 is today (1000 tokens), s1 2 days ago (2000 tokens: round(60/25) = 2)
    expect(agg.days7[6]?.tokens).toBe(1000)
    expect(agg.days7[4]?.tokens).toBe(2000)
    const heatSum = agg.heat.reduce((a, d) => a + d.tokens, 0)
    const expected = seeded().sessions.filter(s => s.lastAt > NOW - 56 * DAY).reduce((a, s) => a + billedTokens(s.totals), 0)
    expect(heatSum).toBe(expected)
  })

  test('composition sums the sessions in range', () => {
    const agg = aggregate(seeded(), '7d', NOW)
    const n = agg.kpis.sessions
    expect(agg.parts.system).toBe(10 * n)
    expect(agg.parts.user).toBe(30 * n)
    expect(CATS.reduce((a, c) => a + agg.parts[c], 0)).toBe(60 * n)
  })

  test('sort and search', () => {
    const ins = seeded()
    const byTokens = aggregate(ins, 'all', NOW, { sort: 'tokens' }).sessions
    expect(byTokens[0]?.summary.sessionId).toBe('s24')
    const byContext = sortRows(byTokens, 'context')
    expect(byContext[0]?.summary.context).toBeGreaterThanOrEqual(byContext[1]?.summary.context ?? 0)
    const recent = aggregate(ins, 'all', NOW).sessions
    expect(recent[0]?.summary.sessionId).toBe('s0')
    const found = aggregate(ins, 'all', NOW, { query: 'PROJ-S1' }).sessions.map(r => r.summary.sessionId)
    expect(found.sort()).toEqual(['s1', 's10', 's11', 's12', 's13', 's14', 's15', 's16', 's17', 's18', 's19'])
  })

  test('nothing stored: zeros and empty days', () => {
    const agg = aggregate(undefined, '7d', NOW)
    expect(agg.kpis.sessions).toBe(0)
    expect(agg.kpis.cacheHit).toBe(0)
    expect(agg.days7.every(d => d.tokens === 0)).toBe(true)
    expect(agg.sessions).toEqual([])
  })
})
