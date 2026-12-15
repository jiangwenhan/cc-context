// Adapted from dsh-context (Copyright 2025 bowenliang123, Apache-2.0).
// Modified for Claude Code session data and the cc-context panel.
// The pure model of cc-context: the token estimator, the block classifier, anchoring of estimates
// to actual counts, the derived statistics (billed split, timing, trend), tool-call extraction
// (file ops, commands) and number formatting. No `$`, no run-time imports from 'claude-code'.

import {
  CATS,
  IDLE_MIN_MS,
  LIMITS,
  SPAN_KINDS,
  emptyParts,
} from './schema'
import type { BilledKey, Cat, Command, CommandStatus, CtxEvent, FileOp, Parts, Span, SpanKind, Step, Totals } from './schema'

// ---------------------------------------------------------------------------------------------
// Estimator (SPEC §2, calibrated on this machine's transcripts)

// The CJK rule of SPEC §2, as a regex for callers that test one character
export const CJK_RE = /[　-〿぀-ヿ㐀-䶿一-鿿가-힯＀-￯]/

const CHARS_PER_TOKEN = { system: 2.43, message: 2.31, tools: 4.28 } as const
const TOKENS_PER_CJK = 1.16
const BLOCK_OVERHEAD = 4
const IMAGE_MAX_TOKENS = 1600

function isCjkCode(c: number): boolean {
  return (
    (c >= 0x3000 && c <= 0x30ff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0xac00 && c <= 0xd7af) ||
    (c >= 0xff00 && c <= 0xffef)
  )
}

// Same rule as CJK_RE, as a loop: transcripts hold multi-megabyte strings
export function countCjk(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) if (isCjkCode(text.charCodeAt(i))) n++
  return n
}

export function estimateTokens(text: string, kind: 'system' | 'tools' | 'message' = 'message'): number {
  if (text.length === 0) return 0
  if (kind === 'tools') return Math.ceil(text.length / CHARS_PER_TOKEN.tools)
  const cjk = countCjk(text)
  return Math.ceil((text.length - cjk) / CHARS_PER_TOKEN[kind] + cjk * TOKENS_PER_CJK) + BLOCK_OVERHEAD
}

// Anthropic's rule: w*h/750 tokens, capped; unknown size counts as the cap
export function imageTokens(width?: number, height?: number): number {
  if (width === undefined || height === undefined || !(width > 0) || !(height > 0)) return IMAGE_MAX_TOKENS
  return Math.min(IMAGE_MAX_TOKENS, Math.ceil((width * height) / 750))
}

// ---------------------------------------------------------------------------------------------
// Content blocks

export type BlockLike = { type: string; [field: string]: unknown }

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function rec(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

// A tool_result's content as text (string content, or its text blocks joined)
export function toolResultText(block: BlockLike): string {
  const content = block.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    const r = rec(part)
    if (r !== null && r.type === 'text') texts.push(str(r.text))
  }
  return texts.join('\n')
}

function resultImages(block: BlockLike): number {
  if (!Array.isArray(block.content)) return 0
  let n = 0
  for (const part of block.content) if (rec(part)?.type === 'image') n++
  return n
}

// Estimated tokens of one block as the model reads it (thinking is not resent: 0)
export function blockTokens(block: BlockLike): number {
  switch (block.type) {
    case 'text':
      return estimateTokens(str(block.text))
    case 'tool_use':
      return estimateTokens(str(block.name) + JSON.stringify(block.input ?? {}))
    case 'tool_result':
      return estimateTokens(toolResultText(block)) + resultImages(block) * imageTokens()
    case 'image':
    case 'document':
      return imageTokens()
    case 'thinking':
    case 'redacted_thinking':
      return 0
    default:
      return estimateTokens(JSON.stringify(block))
  }
}

// ---------------------------------------------------------------------------------------------
// Classifier (SPEC §5): which category a block of the context belongs to

const SKILL_BODY = 'Base directory for this skill:'
const MACHINE_TAGS = new Set([
  'system-reminder',
  'task-notification',
  'command-name',
  'command-message',
  'command-args',
  'user-prompt-submit-hook',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
])
const SKILL_ATTACHMENTS = new Set(['skill_listing', 'invoked_skills'])

export function isSkillBody(text: string): boolean {
  return text.trimStart().startsWith(SKILL_BODY)
}

// The engine's wrapper tag a text opens with (`system-reminder`, `local-command-stdout`, ...), or null
export function machineTag(text: string): string | null {
  const m = /^<([a-z][a-z0-9-]*)>/.exec(text.trimStart())
  if (m === null) return null
  const tag = m[1] ?? ''
  return MACHINE_TAGS.has(tag) || tag.startsWith('local-command-') ? tag : null
}

// The command a `<command-name>` text invokes, without its slash
export function commandName(text: string): string | null {
  const m = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/.exec(text)
  return m === null ? null : (m[1] ?? null)
}

// A skill invocation: `<command-name>` naming a known skill; without a known list, the engine's
// own invocation form (no leading slash; a typed slash command keeps its `/`)
function isSkillCommand(text: string, skillNames?: ReadonlySet<string>): boolean {
  const name = commandName(text)
  if (name === null) return false
  if (skillNames !== undefined) return skillNames.has(name)
  return !/<command-name>\s*\//.test(text)
}

export type TextOpts = {
  role: 'user' | 'assistant'
  isMeta?: boolean
  isCompactSummary?: boolean
  // a user row whose source is a Skill tool call (the transcript's `sourceToolUseID`)
  fromSkill?: boolean
  skillNames?: ReadonlySet<string>
}

export function classifyText(text: string, opts: TextOpts): Cat | null {
  if (text.trim() === '') return null
  if (opts.role === 'assistant') return 'assistant'
  if (opts.isCompactSummary === true) return 'inject'
  if (opts.fromSkill === true || isSkillBody(text) || isSkillCommand(text, opts.skillNames)) return 'skill'
  if (opts.isMeta === true || machineTag(text) !== null) return 'inject'
  return 'user'
}

// The row around a block: an ApiMessage, a SessionAppendMessage or a transcript row
export type RowLike = {
  type?: string
  role?: 'user' | 'assistant'
  // attachment type or notice subtype
  name?: string
  isMeta?: boolean
  isCompactSummary?: boolean
  // attachments: whether the row reaches the model (transcript `rendered`); unset → by `role`
  rendered?: boolean
  fromSkill?: boolean
  // tool_result blocks: the name of the tool that produced it
  toolName?: string
  skillNames?: ReadonlySet<string>
}

export function classifyBlock(row: RowLike, block: BlockLike): Cat | null {
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return null
  if (row.type === 'system') return null
  if (row.type === 'attachment') {
    const sent = row.rendered ?? row.role !== undefined
    if (!sent) return null
    return SKILL_ATTACHMENTS.has(row.name ?? '') ? 'skill' : 'inject'
  }
  const role = row.role ?? (row.type === 'assistant' ? 'assistant' : row.type === 'user' ? 'user' : undefined)
  if (role === 'assistant') return 'assistant'
  if (role !== 'user') return null
  if (block.type === 'tool_result') {
    return row.toolName === 'Skill' || toolResultText(block).includes(SKILL_BODY) ? 'skill' : 'tool'
  }
  if (block.type === 'text') {
    return classifyText(str(block.text), {
      role,
      isMeta: row.isMeta,
      isCompactSummary: row.isCompactSummary,
      fromSkill: row.fromSkill,
      skillNames: row.skillNames,
    })
  }
  return row.isMeta === true ? 'inject' : 'user'
}

// ---------------------------------------------------------------------------------------------
// Parts arithmetic and anchoring

export function sumParts(parts: Parts): number {
  let n = 0
  for (const c of CATS) n += parts[c]
  return n
}

export function addParts(a: Parts, b: Parts): Parts {
  const out = emptyParts()
  for (const c of CATS) out[c] = a[c] + b[c]
  return out
}

// Integers proportional to `weights` that add up to `total` exactly (largest remainder; ties go
// to the larger weight, then the earlier index). All-zero weights give all zeros.
export function largestRemainder(weights: readonly number[], total: number): number[] {
  const clean = weights.map(w => (Number.isFinite(w) && w > 0 ? w : 0))
  const sum = clean.reduce((a, b) => a + b, 0)
  const units = Math.max(0, Math.round(total))
  if (sum <= 0 || units === 0) return clean.map(() => 0)
  const exact = clean.map(w => (w / sum) * units)
  const out = exact.map(Math.floor)
  let left = units - out.reduce((a, b) => a + b, 0)
  const order = exact
    .map((v, i) => ({ i, r: v - Math.floor(v), w: clean[i] ?? 0 }))
    .sort((a, b) => b.r - a.r || b.w - a.w || a.i - b.i)
  for (let k = 0; left > 0 && order.length > 0; k = (k + 1) % order.length) {
    const i = order[k]?.i ?? 0
    out[i] = (out[i] ?? 0) + 1
    left--
  }
  return out
}

function partsFrom(cats: readonly Cat[], values: readonly number[], base: Parts = emptyParts()): Parts {
  const out = { ...base }
  cats.forEach((c, i) => {
    out[c] = values[i] ?? 0
  })
  return out
}

// The estimate scaled to `target`. Rows in `fixed` keep their value exactly; the rest of the target
// is split across the other categories by their estimates. Sums exactly to `target` when it is > 0:
// when the fixed rows alone exceed it they are scaled down; with no estimate to split by, the rest
// lands in `user` (or the first category that is not fixed). target ≤ 0 → the estimate, rounded.
export function anchorParts(estimated: Parts, target: number, fixed: Partial<Parts> = {}): Parts {
  const fixedCats = CATS.filter(c => fixed[c] !== undefined)
  const fixedValues = fixedCats.map(c => Math.max(0, Math.round(num(fixed[c]))))
  const base = partsFrom(fixedCats, fixedValues, emptyParts())
  const freeCats = CATS.filter(c => fixed[c] === undefined)
  if (!(target > 0)) return partsFrom(freeCats, freeCats.map(c => Math.max(0, Math.round(num(estimated[c])))), base)
  const units = Math.round(target)
  const fixedSum = fixedValues.reduce((a, b) => a + b, 0)
  if (fixedSum >= units || freeCats.length === 0) {
    const weights = fixedSum > 0 ? fixedValues : fixedCats.map(() => 1)
    return partsFrom(fixedCats, largestRemainder(weights, units))
  }
  const rest = units - fixedSum
  const weights = freeCats.map(c => num(estimated[c]))
  if (weights.every(w => !(w > 0))) {
    const sink = freeCats.includes('user') ? 'user' : (freeCats[0] as Cat)
    return { ...base, [sink]: rest }
  }
  return partsFrom(freeCats, largestRemainder(weights, rest), base)
}

// ---------------------------------------------------------------------------------------------
// Live composition from the CLI's context breakdown (SPEC §2 mapping)

export const MESSAGE_CATS: readonly Cat[] = ['user', 'inject', 'skill', 'assistant', 'tool']

type BreakdownRow = { name: string; tokens: number; kind: string; isDeferred: boolean }

function breakdownRows(bd: Record<string, unknown> | null): BreakdownRow[] {
  const list = bd?.categories
  if (!Array.isArray(list)) return []
  const rows: BreakdownRow[] = []
  for (const item of list) {
    const r = rec(item)
    if (r === null) continue
    rows.push({ name: str(r.name), tokens: Math.max(0, num(r.tokens)), kind: str(r.kind), isDeferred: r.isDeferred === true })
  }
  return rows
}

// Which fixed category a breakdown row feeds; 'messages' for the Messages row, null to skip
function rowTarget(row: BreakdownRow): Cat | 'messages' | null {
  if (row.isDeferred || row.kind === 'deferred' || row.kind === 'free' || row.kind === 'buffer') return null
  const name = row.name.trim().toLowerCase()
  if (name.includes('(deferred)') || name.startsWith('free space') || name.includes('buffer')) return null
  if (name.startsWith('messages')) return 'messages'
  if (name.startsWith('system prompt') || name.startsWith('mcp server instructions')) return 'system'
  if (name.startsWith('system tools') || name.startsWith('mcp tools') || name.startsWith('custom agents')) return 'tools'
  if (name.startsWith('memory files')) return 'inject'
  if (name.startsWith('skills')) return 'skill'
  // a row this build does not name yet: context the engine adds beside the conversation
  return 'inject'
}

// The CLI's internal per-kind split of the Messages row (absent from the d.ts; read defensively)
function messageBreakdownParts(bd: Record<string, unknown> | null, estimates: Parts, listing = 0): Parts | null {
  const mb = rec(bd?.messageBreakdown)
  if (mb === null) return null
  const tool = Math.max(0, num(mb.toolResultTokens))
  const userAll = Math.max(0, num(mb.userMessageTokens))
  // skill bodies sit in tool results (Skill tool) first, then in user rows (isMeta text)
  const fromTool = Math.min(Math.max(0, estimates.skill), tool)
  const fromUser = Math.min(Math.max(0, estimates.skill) - fromTool, userAll)
  return {
    ...emptyParts(),
    user: userAll - fromUser,
    // the skill listing is an attachment, counted already as the Skills row
    inject: Math.max(0, num(mb.attachmentTokens) - listing),
    skill: fromTool + fromUser,
    assistant: Math.max(0, num(mb.assistantMessageTokens)) + Math.max(0, num(mb.toolCallTokens)),
    tool: tool - fromTool,
  }
}

function splitMessages(target: number, estimates: Parts, known: Parts | null): Parts {
  const pick = (p: Parts) => MESSAGE_CATS.map(c => p[c])
  if (known === null) return partsFrom(MESSAGE_CATS, largestRemainder(pick(estimates), target))
  const knownSum = sumParts(known)
  if (knownSum >= target) return partsFrom(MESSAGE_CATS, largestRemainder(pick(known), target))
  const extra = largestRemainder(pick(estimates), target - knownSum)
  return partsFrom(MESSAGE_CATS, pick(known).map((v, i) => Math.round(v) + (extra[i] ?? 0)))
}

export type BreakdownComposition = {
  parts: Parts
  used: number
  window: number
  compactWindow: number
  autoCompactThreshold?: number
  isAutoCompactEnabled: boolean
  // the fixed rows as the breakdown measured them; message categories 0 except the memory/skill rows
  fixed: Parts
}

// `actual` (the status line's input side) wins over the breakdown's Messages row when given;
// `modelWindow` is `usage().context.window` (the breakdown measures against the compaction window).
export function compositionFromBreakdown(
  breakdown: unknown,
  messageEstimates: Parts,
  actual?: number,
  modelWindow?: number,
): BreakdownComposition {
  const bd = rec(breakdown)
  const fixed = emptyParts()
  let messagesRow = 0
  let hasMessagesRow = false
  for (const row of breakdownRows(bd)) {
    const target = rowTarget(row)
    if (target === 'messages') {
      messagesRow += row.tokens
      hasMessagesRow = true
    } else if (target !== null) fixed[target] += Math.round(row.tokens)
  }
  // The CLI subtracts the skill listing from System tools (`builtInToolTokens − skills`), yet on this
  // build the listing travels as a reminder inside the messages, not in a tool description: the tool
  // schemas are what System tools was before that subtraction, and the listing is counted once, as
  // Skills, out of the Messages row
  fixed.tools += fixed.skill
  const fixedSum = sumParts(fixed)
  const listedInMessages = hasMessagesRow ? Math.max(0, messagesRow - fixed.skill) : 0
  const fallback = hasMessagesRow ? listedInMessages : MESSAGE_CATS.reduce((a, c) => a + messageEstimates[c], 0)
  const messages = actual !== undefined && actual > 0 ? Math.max(0, Math.round(actual) - fixedSum) : Math.round(fallback)
  const split = splitMessages(messages, messageEstimates, messageBreakdownParts(bd, messageEstimates, fixed.skill))
  const parts = addParts(fixed, split)
  const compactWindow = Math.max(0, num(bd?.rawMaxTokens) || num(bd?.maxTokens))
  const window = modelWindow !== undefined && modelWindow > 0 ? modelWindow : compactWindow
  const threshold = num(bd?.autoCompactThreshold)
  return {
    parts,
    used: sumParts(parts),
    window,
    compactWindow: compactWindow || window,
    ...(threshold > 0 ? { autoCompactThreshold: threshold } : {}),
    isAutoCompactEnabled: bd?.isAutoCompactEnabled === true,
    fixed,
  }
}

// ---------------------------------------------------------------------------------------------
// Token statistics: billed tokens by slice, cache hit

// The input total split by each step's anchored parts; the prompt's assistant share split answers :
// tool-call args by the characters the responses wrote; output = thinking (≤ output) + the rest
// split the same way; tool results + tool-call args go to 工具调用.
// Ported from dsh-context src/client/categories.ts billedParts (prior thinking is never resent here).
export function billedParts(steps: readonly Step[], totals: Totals): Record<BilledKey, number> {
  const input = Math.max(0, totals.input + totals.cacheRead + totals.cacheWrite)
  const output = Math.max(0, totals.output)
  let estimate = emptyParts()
  let answerChars = 0
  let argsChars = 0
  let stepThinking = 0
  for (const s of steps) {
    if (sumParts(s.parts) > 0) estimate = addParts(estimate, s.prompt > 0 ? anchorParts(s.parts, s.prompt) : s.parts)
    answerChars += Math.max(0, s.answerChars ?? 0)
    argsChars += Math.max(0, s.argsChars ?? 0)
    stepThinking += Math.max(0, s.thinkingTokens ?? 0)
  }
  const prompt = input > 0 && sumParts(estimate) > 0 ? anchorParts(estimate, input) : emptyParts()
  const written = answerChars + argsChars
  const promptAnswers = written > 0 ? Math.round((prompt.assistant * answerChars) / written) : 0
  const promptCalls = prompt.assistant - promptAnswers

  const thinking = Math.min(totals.thinking > 0 ? totals.thinking : stepThinking, output)
  const rest = output - thinking
  let outThinking = thinking
  let outAnswers = 0
  let outCalls = 0
  if (written > 0) {
    outAnswers = Math.round((rest * answerChars) / written)
    outCalls = rest - outAnswers
  } else if (thinking > 0) outThinking = output
  else outCalls = rest

  return {
    system: prompt.system,
    tools: prompt.tools,
    user: prompt.user,
    inject: prompt.inject,
    skill: prompt.skill,
    toolCalls: prompt.tool + promptCalls + outCalls,
    thinking: outThinking,
    answers: promptAnswers + outAnswers,
  }
}

// cacheRead / (input + cacheRead + cacheWrite), 0..1
export function cacheHit(totals: Pick<Totals, 'input' | 'cacheRead' | 'cacheWrite'>): number {
  const denom = totals.input + totals.cacheRead + totals.cacheWrite
  return denom > 0 ? Math.min(1, Math.max(0, totals.cacheRead / denom)) : 0
}

// ---------------------------------------------------------------------------------------------
// Timing

type Interval = { start: number; end: number }

function validSpan(s: Span): boolean {
  return Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start
}

// Union of intervals, sorted
function union(list: readonly Interval[]): Interval[] {
  const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end)
  const out: Interval[] = []
  for (const w of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && w.start <= last.end) last.end = Math.max(last.end, w.end)
    else out.push({ start: w.start, end: w.end })
  }
  return out
}

function lengthOf(list: readonly Interval[]): number {
  let n = 0
  for (const w of list) n += w.end - w.start
  return n
}

// Spans a step's own timing implies, for steps the span list lost (or never had)
export function spansFromSteps(steps: readonly Step[]): Span[] {
  const out: Span[] = []
  for (const s of steps) {
    if (!(s.at > 0) || s.ttftMs === undefined) continue
    let t = s.at + Math.max(0, s.ttftMs)
    out.push({ kind: 'ttft', start: s.at, end: t, step: s.step })
    const split: Array<[SpanKind, number | undefined]> = [
      ['think', s.thinkMs],
      ['text', s.textMs],
      ['args', s.argsMs],
    ]
    const hasSplit = split.some(([, ms]) => (ms ?? 0) > 0)
    const gen = Math.max(0, (s.durationMs ?? 0) - Math.max(0, s.ttftMs))
    for (const [kind, ms] of hasSplit ? split : ([['text', gen]] as Array<[SpanKind, number]>)) {
      if (!((ms ?? 0) > 0)) continue
      out.push({ kind, start: t, end: t + (ms ?? 0), step: s.step })
      t += ms ?? 0
    }
  }
  return out
}

export type TimingBucket = { ms: number; count: number }
export type Timing = {
  // wall time covered by activity, gaps ≥ IDLE_MIN_MS removed
  activeMs: number
  idleMs: number
  // ring values: they add up to activeMs
  buckets: Record<SpanKind, TimingBucket>
  // Σ output / Σ (first chunk → stop), tokens per second
  tps: number
}

// Ring maths ported from dsh-context src/client/components/statsTiming.tsx: ttft first, then the
// generation kinds in order, then tool busy time (union of tool spans), the rest is overhead.
// The spans to measure time by: the recorded ones, and for the steps before the first of them (the
// span list keeps the newest LIMITS.spans) what the steps' own timings rebuild, so a long session
// is not cut to its recent hours
export function timingSpans(steps: readonly Step[], spans: readonly Span[]): Span[] {
  if (spans.length === 0) return spansFromSteps(steps)
  let first = Infinity
  for (const s of spans) if (s.start < first) first = s.start
  const older = steps.filter(s => s.at > 0 && s.at < first)
  return older.length === 0 ? [...spans] : [...spansFromSteps(older), ...spans]
}

export function timingBuckets(steps: readonly Step[], spans: readonly Span[]): Timing {
  const list = timingSpans(steps, spans).filter(validSpan)
  const covered = union(list)
  let activeMs = lengthOf(covered)
  let idleMs = 0
  for (let i = 1; i < covered.length; i++) {
    const gap = (covered[i]?.start ?? 0) - (covered[i - 1]?.end ?? 0)
    if (gap >= IDLE_MIN_MS) idleMs += gap
    else activeMs += gap
  }
  const raw: Record<SpanKind, TimingBucket> = {
    ttft: { ms: 0, count: 0 },
    think: { ms: 0, count: 0 },
    text: { ms: 0, count: 0 },
    args: { ms: 0, count: 0 },
    tool: { ms: 0, count: 0 },
    other: { ms: 0, count: 0 },
  }
  for (const s of list) {
    raw[s.kind].ms += s.end - s.start
    raw[s.kind].count += 1
  }
  const toolBusy = lengthOf(union(list.filter(s => s.kind === 'tool')))

  const ttft = Math.min(raw.ttft.ms, activeMs)
  const genTotal = raw.think.ms + raw.text.ms + raw.args.ms
  const genRing = Math.max(0, Math.min(genTotal, activeMs - ttft))
  let genLeft = genRing
  const take = (ms: number): number => {
    const n = Math.max(0, Math.min(ms, genLeft))
    genLeft -= n
    return n
  }
  const think = take(raw.think.ms)
  const text = take(raw.text.ms)
  const args = take(raw.args.ms)
  const tool = Math.max(0, Math.min(toolBusy, activeMs - ttft - genRing))
  const other = Math.max(0, activeMs - ttft - think - text - args - tool)

  return {
    activeMs,
    idleMs,
    buckets: {
      ttft: { ms: ttft, count: raw.ttft.count },
      think: { ms: think, count: raw.think.count },
      text: { ms: text, count: raw.text.count },
      args: { ms: args, count: raw.args.count },
      tool: { ms: tool, count: raw.tool.count },
      other: { ms: other, count: raw.other.count },
    },
    tps: tokensPerSecond(steps),
  }
}

function tokensPerSecond(steps: readonly Step[]): number {
  let tokens = 0
  let ms = 0
  for (const s of steps) {
    if (s.durationMs === undefined || s.ttftMs === undefined || !(s.output > 0)) continue
    const gen = s.durationMs - s.ttftMs
    if (!(gen > 0)) continue
    tokens += s.output
    ms += gen
  }
  return ms > 0 ? tokens / (ms / 1000) : 0
}

export type StripSegment = {
  kind: SpanKind
  // where it starts on the strip (gaps removed), ms from the strip's start
  offset: number
  ms: number
  // wall-clock start of its first span
  at: number
  // spans folded into it
  count: number
}

// Spans laid end to end in time order with every gap removed (overlaps clipped), adjacent same-kind
// runs merged; past `maxBands`, runs of k neighbours fold into one band of their largest kind.
export function stripSegments(spans: readonly Span[], maxBands = 600): { segments: StripSegment[]; totalMs: number; perBand: number } {
  const sorted = spans.filter(validSpan).sort((a, b) => a.start - b.start || a.end - b.end)
  let segs: StripSegment[] = []
  let cursor = -Infinity
  let offset = 0
  for (const s of sorted) {
    const from = Math.max(cursor, s.start)
    if (s.end <= from) continue
    const ms = s.end - from
    const last = segs[segs.length - 1]
    if (last !== undefined && last.kind === s.kind) {
      last.ms += ms
      last.count += 1
    } else segs.push({ kind: s.kind, offset, ms, at: from, count: 1 })
    offset += ms
    cursor = s.end
  }
  const cap = Math.max(1, Math.floor(maxBands))
  const perBand = segs.length > cap ? Math.ceil(segs.length / cap) : 1
  if (perBand > 1) segs = foldSegments(segs, perBand)
  return { segments: segs, totalMs: offset, perBand }
}

function foldSegments(segs: readonly StripSegment[], k: number): StripSegment[] {
  const out: StripSegment[] = []
  for (let i = 0; i < segs.length; i += k) {
    const group = segs.slice(i, i + k)
    const byKind = new Map<SpanKind, number>()
    for (const g of group) byKind.set(g.kind, (byKind.get(g.kind) ?? 0) + g.ms)
    let kind: SpanKind = group[0]?.kind ?? 'other'
    for (const k2 of SPAN_KINDS) if ((byKind.get(k2) ?? 0) > (byKind.get(kind) ?? 0)) kind = k2
    const first = group[0] as StripSegment
    out.push({
      kind,
      offset: first.offset,
      ms: group.reduce((a, g) => a + g.ms, 0),
      at: first.at,
      count: group.reduce((a, g) => a + g.count, 0),
    })
  }
  return out
}

// Gap under which two same-kind spans of one step are one span
const SPAN_JOIN_MS = 50

// `incoming` appended to `spans`: a span that continues the last one (same kind and step, starting
// within SPAN_JOIN_MS of its end) extends it; the list keeps its newest `cap`
export function mergeSpans(spans: readonly Span[], incoming: readonly Span[], cap: number = LIMITS.spans): Span[] {
  const out = spans.slice()
  for (const s of incoming) {
    if (!validSpan(s)) continue
    const last = out[out.length - 1]
    if (last !== undefined && last.kind === s.kind && last.step === s.step && s.start >= last.start && s.start <= last.end + SPAN_JOIN_MS) {
      out[out.length - 1] = { ...last, end: Math.max(last.end, s.end) }
    } else out.push({ ...s })
  }
  return out.length > cap ? out.slice(out.length - cap) : out
}

// `list` with `items` appended, keeping the newest `cap`
export function appendCapped<T>(list: readonly T[], items: readonly T[], cap: number): T[] {
  const out = list.concat(items)
  const keep = Math.max(0, Math.floor(cap))
  return out.length > keep ? out.slice(out.length - keep) : out
}

// ---------------------------------------------------------------------------------------------
// Formatting

// 812, 2.7k, 73.7k, 1.1M (≈ prefix when approx)
export function fmtTokens(n: number, approx = false): string {
  if (!Number.isFinite(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  let body: string
  if (Math.round(a) < 1000) body = String(Math.round(a))
  else if (a < 999_950) body = `${(a / 1000).toFixed(1)}k`
  else if (a < 999_950_000) body = `${(a / 1e6).toFixed(1)}M`
  else body = `${(a / 1e9).toFixed(1)}B`
  return (approx ? '≈' : '') + sign + body
}

// 22ms, 26.6s, 4m29s, 1h02m
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '—'
  if (ms <= 0) return '0s'
  if (ms < 999.5) return `${Math.round(ms)}ms`
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
  const totalSec = Math.round(ms / 1000)
  const m = Math.floor(totalSec / 60)
  if (m < 60) return `${m}m${totalSec % 60}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

// A fraction as a percentage: fmtPct(0.0701) → "7.0%"; truncated (not rounded) when asked,
// as the cache hit is shown
export function fmtPct(x: number, digits = 1, truncate = false): string {
  if (!Number.isFinite(x)) return '—'
  const scale = 10 ** digits
  const pct = x * 100
  const v = truncate ? Math.trunc(pct * scale + 1e-9 * Math.sign(pct)) / scale : pct
  return `${v.toFixed(digits)}%`
}

// Chinese large numbers for KPIs: 9,876 → "9876", 776,543 → "77.7 万", 1.23e9 → "12.30 亿"
export function fmtWan(n: number): string {
  if (!Number.isFinite(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (Math.round(a) < 10_000) return sign + String(Math.round(a))
  if (a < 99_995_000) return `${sign}${(a / 1e4).toFixed(1)} 万`
  return `${sign}${(a / 1e8).toFixed(2)} 亿`
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

// HH:MM:SS, local time
export function fmtClock(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return '—'
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

// YYYY-MM-DD, local day
export function dayKey(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

// ---------------------------------------------------------------------------------------------
// Trend

export type TrendBar = {
  id: string
  turn: number
  step: number
  // the turn's step count (1 at step grain)
  steps: number
  parts: Parts
  total: number
  // per-category change vs the previous bar (signed; zero for the first bar)
  delta: Parts
  // the net change vs the previous bar (Σ delta)
  net: number
  title: string
  isCompact: boolean
  at: number
  durationMs?: number
}

// The index of the first step at or after each compaction/prune event: by time when the event
// has one, else the first step numbered past the event's step
function compactIndexes(steps: readonly Step[], events: readonly CtxEvent[]): Set<number> {
  const out = new Set<number>()
  for (const ev of events) {
    if (ev.kind !== 'compact' && ev.kind !== 'prune') continue
    const i = ev.at > 0 ? steps.findIndex(s => s.at >= ev.at) : steps.findIndex(s => s.step > ev.step)
    if (i >= 0) out.add(i)
  }
  return out
}

function deltaParts(cur: Parts, prev: Parts | null): Parts {
  const out = emptyParts()
  if (prev === null) return out
  for (const c of CATS) out[c] = cur[c] - prev[c]
  return out
}

type BarDraft = { last: Step; steps: number; output: number; durationMs?: number; isCompact: boolean }

function draftBars(steps: readonly Step[], grain: 'step' | 'turn', compact: Set<number>): BarDraft[] {
  const out: BarDraft[] = []
  steps.forEach((s, i) => {
    const prev = out[out.length - 1]
    const isCompact = compact.has(i)
    if (grain === 'turn' && prev !== undefined && prev.last.turn === s.turn) {
      prev.last = s
      prev.steps += 1
      prev.output += s.output
      if (s.durationMs !== undefined) prev.durationMs = (prev.durationMs ?? 0) + s.durationMs
      prev.isCompact = prev.isCompact || isCompact
      return
    }
    out.push({ last: s, steps: 1, output: s.output, isCompact, ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}) })
  })
  return out
}

function barTitle(d: BarDraft, grain: 'step' | 'turn', mode: 'total' | 'delta', net: number, total: number): string {
  const s = d.last
  const head = grain === 'turn' ? `第 ${s.turn} 轮（${d.steps} 步）` : `第 ${s.turn} 轮 · 第 ${s.step} 步`
  const size = s.prompt > 0 ? `实际 ${fmtTokens(s.prompt)}` : `估算 ${fmtTokens(total, true)}`
  const parts = [head, size, `输出 ${fmtTokens(d.output)}`]
  if (s.prompt > 0) parts.push(`缓存 ${fmtPct(s.cacheRead / s.prompt, 0)}`)
  if (d.durationMs !== undefined) parts.push(`时长 ${fmtDuration(d.durationMs)}`)
  if (mode === 'delta') parts.push(`变化 ${net > 0 ? '+' : ''}${fmtTokens(net)}`)
  if (d.isCompact) parts.push('✂ 已压缩')
  return parts.join(' · ')
}

// One bar per step (or per turn: the turn's last step, its output and duration summed)
export function trendBars(
  steps: readonly Step[],
  grain: 'step' | 'turn',
  mode: 'total' | 'delta',
  events: readonly CtxEvent[] = [],
): TrendBar[] {
  const drafts = draftBars(steps, grain, compactIndexes(steps, events))
  let prev: Parts | null = null
  return drafts.map(d => {
    const parts = d.last.parts
    const delta = deltaParts(parts, prev)
    prev = parts
    const total = sumParts(parts)
    const net = sumParts(delta)
    return {
      id: d.last.id,
      turn: d.last.turn,
      step: d.last.step,
      steps: d.steps,
      parts,
      total,
      delta,
      net,
      title: barTitle(d, grain, mode, net, total),
      isCompact: d.isCompact,
      at: d.last.at,
      ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
    }
  })
}

// ---------------------------------------------------------------------------------------------
// Commands: the head program of a shell line

const WRAPPERS = new Set([
  'sudo', 'doas', 'time', 'nice', 'env', 'command', 'builtin', 'nohup', 'exec', 'timeout', 'stdbuf',
  'caffeinate', 'noglob', 'nocorrect',
])
// Wrapper flags that take a value in the next word
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-p', '-C', '-D', '-h', '-r', '-t', '-U', '-R', '--user', '--group', '--prompt', '--chdir', '--host']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']),
  nice: new Set(['-n', '--adjustment']),
  time: new Set(['-f', '-o', '--format', '--output']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  stdbuf: new Set(['-i', '-o', '-e']),
  caffeinate: new Set(['-t', '-w']),
  exec: new Set(['-a']),
}
// Statements that only set the scene for the next one (`cd x && make`)
const SETUP = new Set([
  'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'source', '.', 'ulimit', 'umask', 'trap', 'shopt',
  'alias', 'local', 'declare', 'typeset', 'readonly',
])
const KEYWORDS = new Set(['[', '[[', 'for', 'if', 'while', 'until', 'case', 'do', 'then', 'else', 'elif', 'function', 'select', 'coproc', 'done', 'fi', 'esac'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/
const REDIRECTION = /^(?:&>>?|\d*(?:>>?|<<<|<<-?|<>|<|>\|)&?)/

type Word = { word: string; end: number }

// One shell word: quotes removed, backslash escapes kept literal; stops at blanks and operators
function readWord(text: string): Word | null {
  let i = 0
  let word = ''
  let any = false
  while (i < text.length) {
    const c = text[i] as string
    if (c === '"' || c === "'") {
      const close = text.indexOf(c, i + 1)
      const end = close === -1 ? text.length : close
      word += text.slice(i + 1, end)
      i = end + 1
      any = true
      continue
    }
    if (c === '\\' && i + 1 < text.length) {
      word += text[i + 1]
      i += 2
      any = true
      continue
    }
    if (/\s/.test(c) || ';&|()<>'.includes(c)) break
    word += c
    i++
    any = true
  }
  return any ? { word, end: Math.min(i, text.length) } : null
}

// Index just past the separator ending the first statement (`&&`, `||`, `;`, `&`, newline), or -1
function statementEnd(text: string): number {
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote !== null) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"') i++
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '\\') i++
    else if (c === ';' || c === '\n') return i + 1
    else if (c === '&' || c === '|') {
      const pair = text[i + 1] === c
      if (c === '|' && !pair) continue
      if (c === '&' && text[i - 1] === '>') continue
      return i + (pair ? 2 : 1)
    }
  }
  return -1
}

function basename(word: string): string {
  const cut = word.lastIndexOf('/')
  return cut >= 0 && cut < word.length - 1 ? word.slice(cut + 1) : word
}

function takesValue(wrapper: string, flag: string): boolean {
  const flags = WRAPPER_VALUE_FLAGS[wrapper]
  if (flags === undefined || flag.includes('=')) return false
  if (flags.has(flag)) return true
  // combined short flags (`sudo -Eu root`): the last letter decides
  return /^-[A-Za-z]{2,}$/.test(flag) && flags.has(`-${flag.slice(-1)}`)
}

// What follows a wrapper's own flags and operands, or null when nothing does
function skipWrapper(name: string, text: string): string | null {
  let i = 0
  let hasDuration = false
  for (let guard = 0; guard < 32; guard++) {
    const ws = /^[ \t]+/.exec(text.slice(i))
    if (ws === null) break
    i += ws[0].length
    const tail = text.slice(i)
    if (tail === '' || /^[;|&#\n]/.test(tail)) return null
    if (/^--(?:\s|$)/.test(tail)) {
      i += 2
      continue
    }
    if ((name === 'env' || name === 'sudo' || name === 'doas') && ASSIGNMENT.test(tail)) {
      i += (readWord(tail)?.end ?? tail.length)
      continue
    }
    const flag = /^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*(?:=\S*)?/.exec(tail)
    if (flag !== null) {
      i += flag[0].length
      if (takesValue(name, flag[0])) {
        const gap = /^[ \t]*/.exec(text.slice(i))?.[0].length ?? 0
        i += gap + (readWord(text.slice(i + gap))?.end ?? 0)
      }
      continue
    }
    if (name === 'timeout' && !hasDuration) {
      i += readWord(tail)?.end ?? 0
      hasDuration = true
      continue
    }
    break
  }
  const rest = text.slice(i).trimStart()
  return rest === '' || /^[;|&#]/.test(rest) ? null : rest
}

// The command string of `bash -c '…'` / `zsh -lc "…"`, or null when the shell runs a script
function shellInline(text: string): string | null {
  let rest = text
  for (let guard = 0; guard < 8; guard++) {
    rest = rest.replace(/^[ \t]+/, '')
    const flag = /^-[A-Za-z]+/.exec(rest)
    if (flag === null) return null
    rest = rest.slice(flag[0].length)
    if (flag[0].includes('c')) return readWord(rest.replace(/^[ \t]+/, ''))?.word ?? null
  }
  return null
}

function resolveVar(word: string, vars: ReadonlyMap<string, string>): string {
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word)
  return m === null ? word : (vars.get(m[1] ?? '') ?? word)
}

// The program a shell line runs: env assignments, wrappers (sudo, time, nice, env, command, …),
// setup statements (`cd x &&`, `export A=1;`), subshell parens and redirections are skipped; the
// first word of the first pipeline segment is taken, as a basename; `bash -c '…'` recurses.
// '' for an empty line; 'shell' when the line is shell syntax (a loop, a function, only setup).
export function headProgram(command: string, depth = 0): string {
  if (command.trim() === '') return ''
  const vars = new Map<string, string>()
  let rest = command
  for (let guard = 0; guard < 64; guard++) {
    rest = rest.replace(/^(?:[\s;&]|\\\r?\n)+/, '')
    if (rest === '') return 'shell'
    if (rest.startsWith('#')) {
      const nl = rest.indexOf('\n')
      if (nl === -1) return 'shell'
      rest = rest.slice(nl + 1)
      continue
    }
    if (/^(?:\(|\{\s|!\s)/.test(rest)) {
      rest = rest.slice(1)
      continue
    }
    const redirect = REDIRECTION.exec(rest)
    if (redirect !== null) {
      const after = rest.slice(redirect[0].length).replace(/^[ \t]*/, '')
      rest = after.slice(readWord(after)?.end ?? 0)
      continue
    }
    if (ASSIGNMENT.test(rest)) {
      const w = readWord(rest)
      const eq = w?.word.indexOf('=') ?? -1
      if (w !== null && eq > 0) vars.set(w.word.slice(0, eq).replace(/\+$/, ''), w.word.slice(eq + 1))
      rest = rest.slice(w?.end ?? rest.length)
      continue
    }
    const head = readWord(rest)
    if (head === null) return 'shell'
    const name = basename(resolveVar(head.word, vars))
    const after = rest.slice(head.end)
    if (SETUP.has(name)) {
      const end = statementEnd(after)
      if (end === -1 || after.slice(end).trim() === '') return name
      rest = after.slice(end)
      continue
    }
    if (WRAPPERS.has(name)) {
      if (name === 'command' && /^\s+-[A-Za-z]*[vV]/.test(after)) return name
      const inner = skipWrapper(name, after)
      if (inner === null) return name
      rest = inner
      continue
    }
    if (SHELLS.has(name) && depth < 4) {
      const inline = shellInline(after)
      if (inline !== null) return headProgram(inline, depth + 1) || name
    }
    if (KEYWORDS.has(name) || name.startsWith('$') || after.startsWith('(')) return 'shell'
    return name
  }
  return 'shell'
}

// ---------------------------------------------------------------------------------------------
// Tool calls → file ops and commands

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp)$/i
// A command and its output as kept: enough to read in the pane; heredoc writes can be huge
const OUTPUT_PREVIEW_CHARS = 1500
const COMMAND_CHARS = 2000
const DESCRIPTION_CHARS = 300

// Lines in a text: a trailing newline closes the last line, it does not open one
export function linesOf(text: string): number {
  if (text === '') return 0
  let n = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++
  return text.endsWith('\n') ? n : n + 1
}

// A path relative to `cwd` when inside it, else as given
export function relPath(path: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === '' || cwd === '/') return path
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`
  return path.startsWith(base) ? path.slice(base.length) : path
}

// Hits a Grep/Glob result reports: "Found N …", "No … found", `path:N` counts, else result lines
export function searchHits(text: string): number | undefined {
  const body = text.trim()
  if (body === '') return undefined
  const found = /^Found (\d+) /.exec(body)
  if (found !== null) return Number(found[1])
  if (/^No (?:files|matches) found/i.test(body)) return 0
  const lines = body.split('\n').filter(l => l.trim() !== '' && !l.startsWith('('))
  const counts = lines.map(l => /:(\d+)$/.exec(l))
  if (counts.length > 0 && counts.every(m => m !== null)) return counts.reduce((a, m) => a + Number(m?.[1] ?? 0), 0)
  return lines.length
}

function editDelta(edits: unknown): { added: number; removed: number } {
  let added = 0
  let removed = 0
  if (!Array.isArray(edits)) return { added, removed }
  for (const e of edits) {
    const r = rec(e)
    added += linesOf(str(r?.new_string))
    removed += linesOf(str(r?.old_string))
  }
  return { added, removed }
}

// The file operations one tool call made (Read/Write/Edit/MultiEdit/NotebookEdit/Grep/Glob)
export function fileOpsFromTool(
  toolName: string,
  input: unknown,
  resultText: string | undefined,
  isError: boolean,
  at: number,
  step: number,
  toolUseId: string,
  cwd: string,
): FileOp[] {
  const args = rec(input) ?? {}
  const base = { at, step, tool: toolName, toolUseId, ...(isError ? { isError: true } : {}) }
  const path = str(args.file_path)
  switch (toolName) {
    case 'Read':
      return path === '' ? [] : [{ ...base, path, op: IMAGE_EXT.test(path) ? 'image' : 'read' }]
    case 'Write':
      return path === '' ? [] : [{ ...base, path, op: 'write', added: linesOf(str(args.content)) }]
    case 'Edit':
      return path === ''
        ? []
        : [{ ...base, path, op: 'edit', added: linesOf(str(args.new_string)), removed: linesOf(str(args.old_string)) }]
    case 'MultiEdit':
      return path === '' ? [] : [{ ...base, path, op: 'edit', ...editDelta(args.edits) }]
    case 'NotebookEdit': {
      const nb = str(args.notebook_path) || path
      const added = args.edit_mode === 'delete' ? 0 : linesOf(str(args.new_source))
      return nb === '' ? [] : [{ ...base, path: nb, op: 'edit', added, removed: 0 }]
    }
    case 'Grep':
    case 'Glob': {
      const hits = isError || resultText === undefined ? undefined : searchHits(resultText)
      return [{ ...base, path: str(args.path) || cwd, op: 'search', ...(hits !== undefined ? { hits } : {}) }]
    }
    default:
      return []
  }
}

const DENIED = /doesn't want to proceed|was rejected|permission to use [^\n]* (?:has been|was) denied|denied by/i
// Launched in the background, or moved there when it outran its timeout
const BACKGROUND = /Command running in background|moved to the background/

// Control characters a pane refuses (ANSI sequences stripped whole), dropped from stored text
const CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

export function stripControls(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL, '')
}

function commandStatus(args: Record<string, unknown>, text: string | undefined, isError: boolean, exitCode: number | undefined): CommandStatus {
  if (text === undefined) return args.run_in_background === true ? 'background' : 'running'
  if (isError && DENIED.test(text)) return 'denied'
  if (args.run_in_background === true || BACKGROUND.test(text)) return 'background'
  if (isError || (exitCode !== undefined && exitCode !== 0)) return 'failed'
  return 'ok'
}

// A Bash call as a Command; `resultText` undefined while it runs
export function commandFromTool(
  input: unknown,
  resultText: string | undefined,
  isError: boolean,
  at: number,
  step: number,
  toolUseId: string,
  durationMs?: number,
): Command {
  const args = rec(input) ?? {}
  const command = str(args.command)
  const exit = resultText === undefined ? null : /Exit code (\d+)/.exec(resultText)
  const exitCode = exit === null ? undefined : Number(exit[1])
  const description = stripControls(str(args.description)).slice(0, DESCRIPTION_CHARS)
  const preview = stripControls(resultText ?? '').trim()
  return {
    at,
    step,
    toolUseId,
    command: stripControls(command).slice(0, COMMAND_CHARS),
    ...(description !== '' ? { description } : {}),
    program: headProgram(command),
    ...(durationMs !== undefined ? { durationMs } : {}),
    status: commandStatus(args, resultText, isError, exitCode),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(preview !== '' ? { outputPreview: preview.slice(0, OUTPUT_PREVIEW_CHARS) } : {}),
  }
}
