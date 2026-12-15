// Cross-session insights: one compact summary per session ($.store key INSIGHTS_KEY), and the
// figures the 洞察 tab draws from them. Pure: no `$`, types only from 'claude-code'.

import { CATS, IDLE_MIN_MS, INSIGHTS_MAX, emptyParts } from './schema'
import type { Composition, DayUsage, Insights, Ledger, Parts, SessionSummary, Span, Totals } from './schema'
import { cacheHit, dayKey, timingSpans } from './model'

const DAY_MS = 86_400_000
// Day entries older than this (before the newest session's last activity) are dropped
const KEEP_DAYS = 120
const HEAT_DAYS = 56

export type Range = 'today' | '7d' | '30d' | 'all'
export type InsightSort = 'recent' | 'tokens' | 'context'

export type SummaryMeta = { title: string; cwd: string; entrypoint?: string; costUsd?: number }

export type Kpis = {
  sessions: number
  tokens: number
  costUsd?: number
  // 0..1
  cacheHit: number
  turns: number
  toolCalls: number
  activeMs: number
}

export type DayTokens = { day: string; tokens: number }

export type SessionRow = {
  summary: SessionSummary
  // billed tokens over the session's life
  tokens: number
  // billed tokens on the range's days (= tokens for 'all')
  rangeTokens: number
  cacheHit: number
}

export type Aggregate = {
  kpis: Kpis
  // the last 7 local days, oldest first (whatever the range)
  days7: DayTokens[]
  // the last 56 local days, oldest first (whatever the range)
  heat: DayTokens[]
  // the sessions' latest context compositions, summed over the range's sessions
  parts: Parts
  sessions: SessionRow[]
}

// ---------------------------------------------------------------------------------------------
// Summary of one session

export function billedTokens(t: Totals): number {
  return t.input + t.cacheRead + t.cacheWrite + t.output
}

export function summarize(ledger: Ledger, live: Composition | null, meta: SummaryMeta): SessionSummary {
  const steps = ledger.steps
  const last = steps[steps.length - 1]
  const days = daysOf(ledger)
  const costUsd = meta.costUsd ?? live?.costUsd
  const cwd = meta.cwd || ledger.cwd || ''

  return {
    sessionId: ledger.sessionId,
    title: meta.title || ledger.title || baseName(cwd) || ledger.sessionId.slice(0, 8),
    cwd,
    ...(meta.entrypoint !== undefined ? { entrypoint: meta.entrypoint } : {}),
    ...activityBounds(ledger),
    turns: ledger.turns,
    steps: steps.length + ledger.droppedSteps,
    toolCalls: Object.values(ledger.toolTally).reduce((a, n) => a + n, 0),
    activeMs: Object.values(days).reduce((a, d) => a + d.activeMs, 0),
    totals: { ...ledger.totals },
    ...(costUsd !== undefined ? { costUsd } : {}),
    context: live?.used ?? last?.prompt ?? 0,
    window: live?.window ?? 0,
    parts: { ...(live?.parts ?? last?.parts ?? emptyParts()) },
    days,
  }
}

// First and last activity from the steps' own times (a backfilled ledger's updatedAt is the import
// time, not the session's); a ledger with no timed step falls back to its own stamps
function activityBounds(ledger: Ledger): { firstAt: number; lastAt: number } {
  let firstAt = Infinity
  let lastAt = 0
  for (const s of ledger.steps) {
    if (!(s.at > 0)) continue
    firstAt = Math.min(firstAt, s.at)
    lastAt = Math.max(lastAt, s.at + Math.max(0, s.durationMs ?? 0))
  }
  if (lastAt === 0) return { firstAt: ledger.startedAt, lastAt: Math.max(ledger.startedAt, ledger.updatedAt) }
  return { firstAt, lastAt }
}

// Tokens and steps by the local day each step started; what the kept steps do not account for
// (dropped steps, usage recorded without a step, steps with no time) goes to the first day
function daysOf(ledger: Ledger): Record<string, DayUsage> {
  const days: Record<string, DayUsage> = {}
  let counted = 0
  for (const s of ledger.steps) {
    if (!(s.at > 0)) continue
    const tokens = s.prompt + s.output
    addDay(days, dayKey(s.at), { tokens, steps: 1, activeMs: 0 })
    counted += tokens
  }
  const firstAt = activityBounds(ledger).firstAt
  const untimed = ledger.steps.filter(s => !(s.at > 0)).length
  const rest = billedTokens(ledger.totals) - counted
  if (rest > 0 || ledger.droppedSteps + untimed > 0) {
    addDay(days, dayKey(firstAt), { tokens: Math.max(0, rest), steps: ledger.droppedSteps + untimed, activeMs: 0 })
  }
  const spans = timingSpans(ledger.steps, ledger.spans)
  for (const [day, ms] of Object.entries(activeByDay(spans))) addDay(days, day, { tokens: 0, steps: 0, activeMs: ms })
  delete days['']

  return days
}

function addDay(days: Record<string, DayUsage>, day: string, add: DayUsage): void {
  const d = days[day] ?? { tokens: 0, steps: 0, activeMs: 0 }
  days[day] = { tokens: d.tokens + add.tokens, steps: d.steps + add.steps, activeMs: d.activeMs + add.activeMs }
}

// Active time by local day: the union of the spans, plus the gaps between them shorter than
// IDLE_MIN_MS (the Timing card's rule), each piece credited to the day it starts on
export function activeByDay(spans: readonly Span[]): Record<string, number> {
  const sorted = spans.filter(s => s.end > s.start).sort((a, b) => a.start - b.start)
  const out: Record<string, number> = {}
  let cur: { start: number; end: number } | null = null
  const credit = (start: number, ms: number) => {
    const day = dayKey(start)
    out[day] = (out[day] ?? 0) + ms
  }
  for (const s of sorted) {
    if (cur !== null && s.start <= cur.end) {
      cur.end = Math.max(cur.end, s.end)
      continue
    }
    if (cur !== null) {
      credit(cur.start, cur.end - cur.start)
      if (s.start - cur.end < IDLE_MIN_MS) credit(cur.end, s.start - cur.end)
    }
    cur = { start: s.start, end: s.end }
  }
  if (cur !== null) credit(cur.start, cur.end - cur.start)

  return out
}

function baseName(path: string): string {
  const parts = path.split('/').filter(p => p !== '')
  return parts[parts.length - 1] ?? ''
}

// ---------------------------------------------------------------------------------------------
// The stored index

// `s` in place of the session's earlier summary; newest first, at most INSIGHTS_MAX, day entries
// older than KEEP_DAYS before the newest activity dropped (no view looks further back than 56 days;
// a session's totals still count in 全部)
export function upsertSummary(insights: Insights | undefined, s: SessionSummary): Insights {
  const others = (insights?.sessions ?? []).filter(o => o.sessionId !== s.sessionId)
  const sessions = [s, ...others].sort((a, b) => b.lastAt - a.lastAt).slice(0, INSIGHTS_MAX)
  const newest = sessions[0]?.lastAt ?? s.lastAt
  const cutoff = dayKey(newest - KEEP_DAYS * DAY_MS)

  return {
    v: 1,
    sessions: sessions.map(o => pruneDays(o, cutoff)),
    updatedAt: Math.max(insights?.updatedAt ?? 0, s.lastAt),
  }
}

function pruneDays(s: SessionSummary, cutoff: string): SessionSummary {
  const keys = Object.keys(s.days)
  if (keys.every(k => k >= cutoff)) return s
  const days: Record<string, DayUsage> = {}
  for (const k of keys) {
    const d = s.days[k]
    if (k >= cutoff && d !== undefined) days[k] = d
  }

  return { ...s, days }
}

// ---------------------------------------------------------------------------------------------
// Aggregation for the 洞察 tab

// The first local day a range covers: 今天 = today, 近 7 天 = today and the 6 before (the 7 bars),
// 近 30 天 = today and the 29 before; null for 全部
export function rangeStartDay(range: Range, now: number): string | null {
  if (range === 'all') return null
  const back = range === 'today' ? 0 : range === '7d' ? 6 : 29
  return shiftDay(now, -back)
}

// The local day `delta` days from `now`'s (calendar days, so DST changes do not skip one)
function shiftDay(now: number, delta: number): string {
  const d = new Date(now)
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() + delta)
  return dayKey(d.getTime())
}

type InRange = { s: SessionSummary; rangeTokens: number; share: number; rangeActive: number }

// Each session with activity on the range's days (or last active within it), and the share of its
// life that falls there: by tokens, else by steps (a session's totals are not split per day)
function inRange(sessions: readonly SessionSummary[], start: string | null, now: number): InRange[] {
  const out: InRange[] = []
  const startMs = start === null ? null : dayStartOf(start, now)
  for (const s of sessions) {
    const tokens = billedTokens(s.totals)
    if (start === null) {
      out.push({ s, rangeTokens: tokens, share: 1, rangeActive: s.activeMs })
      continue
    }
    let rangeTokens = 0
    let rangeSteps = 0
    let rangeActive = 0
    let allSteps = 0
    for (const [day, d] of Object.entries(s.days)) {
      allSteps += d.steps
      if (day < start) continue
      rangeTokens += d.tokens
      rangeSteps += d.steps
      rangeActive += d.activeMs
    }
    const touched = rangeTokens > 0 || rangeSteps > 0 || rangeActive > 0
    if (!touched && !(startMs !== null && s.lastAt >= startMs)) continue
    const share = tokens > 0 ? rangeTokens / tokens : allSteps > 0 ? rangeSteps / allSteps : touched ? 1 : 0
    out.push({ s, rangeTokens, share: Math.min(1, share), rangeActive })
  }

  return out
}

// Local midnight of a day key, found from `now` (keys are local days)
function dayStartOf(day: string, now: number): number {
  const [y, m, d] = day.split('-').map(Number)
  const date = new Date(now)
  date.setFullYear(y ?? 1970, (m ?? 1) - 1, d ?? 1)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function kpisOf(rows: readonly InRange[]): Kpis {
  const sums = { tokens: 0, turns: 0, toolCalls: 0, activeMs: 0, cost: 0, read: 0, input: 0 }
  let hasCost = false
  for (const { s, rangeTokens, share, rangeActive } of rows) {
    sums.tokens += rangeTokens
    sums.turns += s.turns * share
    sums.toolCalls += s.toolCalls * share
    sums.activeMs += rangeActive
    sums.read += s.totals.cacheRead * share
    sums.input += (s.totals.input + s.totals.cacheRead + s.totals.cacheWrite) * share
    if (s.costUsd !== undefined) {
      hasCost = true
      sums.cost += s.costUsd * share
    }
  }

  return {
    sessions: rows.length,
    tokens: Math.round(sums.tokens),
    ...(hasCost ? { costUsd: sums.cost } : {}),
    cacheHit: sums.input > 0 ? Math.min(1, sums.read / sums.input) : 0,
    turns: Math.round(sums.turns),
    toolCalls: Math.round(sums.toolCalls),
    activeMs: Math.round(sums.activeMs),
  }
}

// Billed tokens per day over the `count` days ending today, oldest first, all sessions
export function dayTokens(sessions: readonly SessionSummary[], now: number, count: number): DayTokens[] {
  const byDay = new Map<string, number>()
  for (const s of sessions) {
    for (const [day, d] of Object.entries(s.days)) byDay.set(day, (byDay.get(day) ?? 0) + d.tokens)
  }
  const out: DayTokens[] = []
  for (let i = count - 1; i >= 0; i--) {
    const day = shiftDay(now, -i)
    out.push({ day, tokens: byDay.get(day) ?? 0 })
  }

  return out
}

function sumParts(rows: readonly InRange[]): Parts {
  const out = emptyParts()
  for (const { s } of rows) for (const c of CATS) out[c] += s.parts[c] ?? 0
  return out
}

export function sortRows(rows: readonly SessionRow[], sort: InsightSort): SessionRow[] {
  const recent = (a: SessionRow, b: SessionRow) => b.summary.lastAt - a.summary.lastAt
  const by: Record<InsightSort, (a: SessionRow, b: SessionRow) => number> = {
    recent,
    tokens: (a, b) => b.tokens - a.tokens || recent(a, b),
    context: (a, b) => b.summary.context - a.summary.context || recent(a, b),
  }
  return [...rows].sort(by[sort])
}

// Title, folder and id, case-insensitive
export function matchesQuery(s: SessionSummary, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return [s.title, s.cwd, s.sessionId].some(v => v.toLowerCase().includes(q))
}

export function aggregate(
  insights: Insights | undefined | null,
  range: Range,
  now: number,
  opts: { sort?: InsightSort; query?: string } = {},
): Aggregate {
  const all = insights?.sessions ?? []
  const rows = inRange(all, rangeStartDay(range, now), now)
  const list = rows
    .filter(r => matchesQuery(r.s, opts.query ?? ''))
    .map(r => ({ summary: r.s, tokens: billedTokens(r.s.totals), rangeTokens: r.rangeTokens, cacheHit: cacheHit(r.s.totals) }))

  return {
    kpis: kpisOf(rows),
    days7: dayTokens(all, now, 7),
    heat: dayTokens(all, now, HEAT_DAYS),
    parts: sumParts(rows),
    sessions: sortRows(list, opts.sort ?? 'recent'),
  }
}
