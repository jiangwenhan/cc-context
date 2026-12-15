// Live recording (SPEC §6): what the session's own hooks see, folded into the ledger.
// The hooks module wires these helpers; none of them is a hook itself. Hot paths (a step's chunks,
// every appended row) only touch module memory; the ledger is written by `flush`, in one update.

import { atom, read, update } from 'claude-code'
import type {
  Args,
  EngineInterface,
  EventResult,
  Frozen,
  Next,
  StreamNext,
  ToolCallResult,
  TurnStepChunk,
  TurnStepResult,
  TurnUsage,
} from 'claude-code'

import { INJECT_EVENT_LABEL, LIMITS, MODE_EVENT_LABEL, emptyLedger, emptyParts, fitLedger } from './schema'
import type { AgentRecord, Cat, CtxEvent, Ledger, Parts, Span, SpanKind, Step } from './schema'
import type { CcLedger } from '../types'
import {
  anchorParts,
  appendCapped,
  blockTokens,
  classifyBlock,
  commandFromTool,
  fileOpsFromTool,
  fmtWan,
  mergeSpans,
  searchHits,
  sumParts,
} from './model'
import type { BlockLike, RowLike } from './model'

const ledgerAtom = atom({ plugin: 'cc-context', key: 'ledger' } as const, emptyLedger('', 0) as CcLedger, {
  shape: 'ledger-1',
})

// ---------------------------------------------------------------------------------------------
// Module memory: lost on a hot reload, which only costs what was not flushed yet

// A change to the ledger, applied to a private copy at flush time, so turn and step numbers are
// read from the ledger as it stands then
type Op = (draft: Ledger, now: number) => void

const MAX_OPS = 5000
const MAX_INPUT_LABELS = 12
const MAX_STEP_TOOLS = 6
const PROMPT_CHARS = 200
const MAX_PROMPTS = 300
const MESSAGE_CATS: readonly Cat[] = ['user', 'inject', 'skill', 'assistant', 'tool']

const mem = {
  ops: [] as Op[],
  // estimated tokens per message category of the main conversation, from appended rows
  running: emptyParts(),
  // what came into the main context since the last main step (short labels)
  inputs: [] as string[],
  session: undefined as string | undefined,
  // a compact_boundary row arrived and its session.compact result has not
  isCompacting: false,
}

function queue(op: Op): void {
  mem.ops.push(op)
  if (mem.ops.length > MAX_OPS) mem.ops.splice(0, mem.ops.length - MAX_OPS)
}

function noteInput(label: string): void {
  if (label === '' || mem.inputs.includes(label)) return
  if (mem.inputs.length < MAX_INPUT_LABELS) mem.inputs.push(label)
}

function resetRunning(): void {
  mem.running = emptyParts()
}

// Forgets everything not flushed: for a /clear (after a flush), and for tests
export function resetRecorder(): void {
  mem.ops = []
  mem.inputs = []
  mem.session = undefined
  mem.isCompacting = false
  resetRunning()
}

// Whether changes wait for a flush (the debounce timer can skip an empty one)
export function hasPending(): boolean {
  return mem.ops.length > 0
}

// Replaces the running estimate with a measured one (the live composition's message estimates),
// and keeps the breakdown's fixed rows for anchoring later steps
export function seedFromComposition(estimated: Parts, fixed: Parts | null): void {
  const next = emptyParts()
  for (const c of MESSAGE_CATS) next[c] = Math.max(0, Math.round(estimated[c]))
  mem.running = next
  if (fixed !== null) queue(d => void (d.fixed = { ...fixed }))
}

// Keeps the breakdown's fixed rows (system prompt, tools) for anchoring, the running sums untouched
export function setFixedRows(fixed: Parts): void {
  queue(d => void (d.fixed = { ...fixed }))
}

// ---------------------------------------------------------------------------------------------
// Ledger access

function log($: EngineInterface, what: string, err: unknown): void {
  const text = err instanceof Error ? err.message : String(err)
  try {
    $.ui.log(`cc-context: ${what}: ${text.slice(0, 300)}`, { to: 'debug' })
  } catch {
    // logging is best effort
  }
}

// The ledger of this session: created (empty) when absent or kept for another session id
export async function ensureLedger($: EngineInterface): Promise<Ledger> {
  const id = await $.session.id()
  const current = await read($, ledgerAtom)
  if (current.sessionId === id) {
    mem.session = id
    return current
  }
  const startedAt = (await $.session.usage()).startedAt
  const cwd = await $.session.cwd()
  const written = await update($, ledgerAtom, l => (l.sessionId === id ? l : { ...emptyLedger(id, startedAt), cwd }))
  if (mem.session !== undefined && mem.session !== id) resetRunning()
  mem.session = id
  return written
}

function applyOps(stored: Ledger, ops: readonly Op[], id: string, now: number): Ledger {
  const draft: Ledger = structuredClone(stored.sessionId === id ? stored : emptyLedger(id, now))
  for (const op of ops) {
    try {
      op(draft, now)
    } catch {
      // one bad change must not hold back the others
    }
  }
  draft.updatedAt = now
  return fitLedger(draft)
}

// Writes the buffered changes to the ledger, in one update; never throws (a failed write keeps
// the changes queued for the next flush)
export async function flush($: EngineInterface): Promise<void> {
  if (mem.ops.length === 0) return
  const batch = mem.ops
  mem.ops = []
  try {
    const id = await $.session.id()
    if (id !== mem.session) await ensureLedger($)
    const now = await $.clock.now()
    await update($, ledgerAtom, l => applyOps(l, batch, id, now))
  } catch (err) {
    // kept for the next flush, but never without bound: a write that keeps failing drops the oldest
    mem.ops = batch.concat(mem.ops).slice(-MAX_OPS)
    log($, 'flush failed', err)
  }
}

// The last step's number in the session (0 before the first)
function lastStepNo(d: Ledger): number {
  return d.steps.length + d.droppedSteps
}

function pushEvent(d: Ledger, ev: Omit<CtxEvent, 'turn' | 'step'>): void {
  d.events = appendCapped(d.events, [{ ...ev, turn: d.turns, step: lastStepNo(d) + 1 }], LIMITS.events)
}

// ---------------------------------------------------------------------------------------------
// turn.start

// Main loop: a new turn and its prompt
export function onTurnStart($: EngineInterface, e: Frozen<Args<'turn.start'>>): void {
  if (e.agentId !== undefined) return
  try {
    const text = e.text.trim().slice(0, PROMPT_CHARS)
    queue((d, now) => {
      d.turns += 1
      if (text !== '') d.prompts = appendCapped(d.prompts, [{ turn: d.turns, at: now, text }], MAX_PROMPTS)
    })
  } catch (err) {
    log($, 'turn.start', err)
  }
}

// ---------------------------------------------------------------------------------------------
// session.append

// Attachments whose arrival is a context event: the table the transcript replay uses too, so a
// merge recognises an event both recorded
const INJECT_LABEL = INJECT_EVENT_LABEL
const MODE_LABEL = MODE_EVENT_LABEL
const SKIP_LABEL = new Set(['hook_success', 'async_hook_response', 'prompt_snapshot', 'session_context'])

type AppendRow = Frozen<Args<'session.append'>>

function blocksOf(row: AppendRow): readonly BlockLike[] {
  const content = row.message.content as unknown
  return Array.isArray(content) ? (content as BlockLike[]) : []
}

function rowLike(row: AppendRow): RowLike {
  const m = row.message
  return {
    type: m.type,
    ...(m.role !== undefined ? { role: m.role } : {}),
    ...(m.name !== undefined ? { name: m.name } : {}),
    ...(m.isMeta === true ? { isMeta: true } : {}),
    ...(row.door === 'compaction' && m.type === 'user' ? { isCompactSummary: true } : {}),
    ...(row.origin.kind === 'tool' ? { toolName: row.origin.tool } : {}),
  }
}

// The paths or names an instructions-like attachment carries, for the event's detail
function attachmentDetail(blocks: readonly BlockLike[]): string | undefined {
  for (const b of blocks) {
    if (b.type !== 'text' || typeof b.text !== 'string') continue
    const path = /(?:Contents of|path[:=]\s*)\s*([^\s:()]+\.md)/.exec(b.text)
    if (path !== null) return path[1]
    const line = b.text.replace(/<[^>]+>/g, ' ').trim().split('\n')[0]?.trim()
    if (line !== undefined && line !== '') return line.slice(0, LIMITS.previewChars)
  }
  return undefined
}

function compactLabel(before?: number, after?: number): string {
  if (before !== undefined && after !== undefined && before > 0) return `上下文已压缩（${fmtWan(before)} → ${fmtWan(after)}）`
  return '上下文已压缩'
}

function toolResultLabel(row: AppendRow, block: BlockLike): string {
  const tool = row.origin.kind === 'tool' ? row.origin.tool : '工具'
  return block.is_error === true ? `${tool}（错误）` : tool
}

// One row's estimated tokens per category (main loop), and the labels of what it brought in
function tallyRow(row: AppendRow): { parts: Parts; labels: string[] } {
  const parts = emptyParts()
  const labels: string[] = []
  const like = rowLike(row)
  for (const block of blocksOf(row)) {
    const cat = classifyBlock(like, block)
    if (cat === null) continue
    parts[cat] += blockTokens(block)
    if (block.type === 'tool_result') labels.push(toolResultLabel(row, block))
  }
  const name = row.message.name
  if (row.message.type === 'attachment' && name !== undefined && sumParts(parts) > 0) labels.push((INJECT_LABEL[name] ?? name).replace(/^注入：/, ''))
  return { parts, labels }
}

// A prompt the person sent: typed at the terminal, through the bridge, or by the desktop host
const PERSON_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

function isTypedPrompt(row: AppendRow): boolean {
  return row.door === 'prompt' && PERSON_ORIGINS.has(row.origin.kind) && row.message.isMeta !== true
}

// session.append observer: cheap, never awaits; the caller returns next(e) itself
export function onAppend($: EngineInterface, e: AppendRow): void {
  if (e.agentId !== undefined || e.door === 'queue') return
  try {
    const m = e.message
    if (m.type === 'system') {
      if (m.name === 'compact_boundary') onBoundary()
      return
    }
    const { parts, labels } = tallyRow(e)
    for (const c of MESSAGE_CATS) mem.running[c] += parts[c]
    for (const label of labels) noteInput(label)
    if (isTypedPrompt(e)) queue(d => void (d.humanInputs += 1))
    if (m.type === 'attachment' && m.name !== undefined) attachmentEvent(m.name, blocksOf(e), sumParts(parts))
  } catch (err) {
    log($, 'session.append', err)
  }
}

// Events carry when their row arrived (Date.now() in the hooks worker is the wall clock), not when
// the batch is flushed, so they line up with the transcript's own times
function attachmentEvent(name: string, blocks: readonly BlockLike[], tokens: number): void {
  const at = Date.now()
  if (SKIP_LABEL.has(name)) return
  const mode = MODE_LABEL[name]
  if (mode !== undefined) {
    queue(d => pushEvent(d, { kind: 'mode', at, label: mode, tokens }))
    return
  }
  const label = INJECT_LABEL[name]
  if (label === undefined || tokens <= 0) return
  const detail = attachmentDetail(blocks)
  queue(d => pushEvent(d, { kind: 'inject', at, label, ...(detail !== undefined ? { detail } : {}), tokens }))
}

// A compaction boundary: the running sums restart from what the summary and re-injected rows add
function onBoundary(): void {
  resetRunning()
  mem.inputs = []
  mem.isCompacting = true
  const at = Date.now()
  queue(d => pushEvent(d, { kind: 'compact', at, label: compactLabel(), tokens: 0 }))
}

// ---------------------------------------------------------------------------------------------
// session.compact

// The compaction's counts: fills the boundary's event when one was recorded, else adds the event
export function onCompact(
  $: EngineInterface,
  e: Frozen<Args<'session.compact'>>,
  result: EventResult<'session.compact'>,
): void {
  if (e.trigger === 'precompute' || e.agentId !== undefined || result.skip !== undefined) return
  try {
    const before = result.tokensBefore
    const after = result.tokensAfter
    const tokens = before !== undefined && after !== undefined ? -Math.max(0, before - after) : 0
    const label = compactLabel(before, after)
    const detail = `触发：${e.trigger === 'manual' ? '手动' : e.trigger === 'auto' ? '自动' : '插件'}`
    const hasBoundary = mem.isCompacting
    mem.isCompacting = false
    if (!hasBoundary) resetRunning()
    queue((d, now) => {
      const last = d.events[d.events.length - 1]
      if (hasBoundary && last !== undefined && last.kind === 'compact' && last.tokens === 0) {
        d.events[d.events.length - 1] = { ...last, label, detail, tokens }
      } else pushEvent(d, { kind: 'compact', at: now, label, detail, tokens })
    })
  } catch (err) {
    log($, 'session.compact', err)
  }
}

// ---------------------------------------------------------------------------------------------
// turn.step

type GenKind = 'think' | 'text' | 'args'
type Seg = { kind: GenKind; start: number; end: number }
const MAX_SEGS = 120
const KIND_OF: Partial<Record<TurnStepChunk['kind'], GenKind>> = { thinking: 'think', text: 'text', tool: 'args', input: 'args' }

// What one response's chunks said, in performance.now() milliseconds
type StepTally = {
  t0: number
  first: number | null
  last: number
  ms: Record<GenKind, number>
  segs: Seg[]
  tools: string[]
  answerChars: number
  argsChars: number
  answerHead: string
}

function newTally(t0: number): StepTally {
  return { t0, first: null, last: t0, ms: { think: 0, text: 0, args: 0 }, segs: [], tools: [], answerChars: 0, argsChars: 0, answerHead: '' }
}

function countChunk(t: StepTally, c: TurnStepChunk): void {
  if (c.kind === 'text') {
    t.answerChars += c.text.length
    if (t.answerHead.length < LIMITS.previewChars) t.answerHead += c.text.slice(0, LIMITS.previewChars - t.answerHead.length)
  } else if (c.kind === 'input') t.argsChars += c.json.length
  else if (c.kind === 'tool' && t.tools.length < MAX_STEP_TOOLS) t.tools.push(c.name)
}

// O(1) per chunk: the time since the previous chunk is the generation time of this chunk's kind
function observe(t: StepTally, c: TurnStepChunk, now: number): void {
  countChunk(t, c)
  const kind = KIND_OF[c.kind]
  if (kind === undefined) return
  if (t.first === null) {
    t.first = now
    t.segs.push({ kind, start: now, end: now })
  } else {
    t.ms[kind] += now - t.last
    const seg = t.segs[t.segs.length - 1]
    // past the cap the last segment absorbs the rest (the per-kind ms stay exact)
    if (seg !== undefined && (seg.kind === kind || t.segs.length >= MAX_SEGS)) seg.end = now
    else t.segs.push({ kind, start: t.last, end: now })
  }
  t.last = now
}

function tallySpans(t: StepTally, at: number, endPerf: number): Array<Omit<Span, 'step'>> {
  const toWall = (p: number) => at + (p - t.t0)
  const spans: Array<Omit<Span, 'step'>> = [{ kind: 'ttft', start: at, end: toWall(t.first ?? endPerf) }]
  for (const s of t.segs) if (s.end > s.start) spans.push({ kind: s.kind as SpanKind, start: toWall(s.start), end: toWall(s.end) })
  return spans
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0
}

function thinkingTokensOf(usage: TurnUsage | null, t: StepTally): number | undefined {
  if (usage === null) return undefined
  const details = (usage as { output_tokens_details?: { thinking_tokens?: unknown } }).output_tokens_details
  if (typeof details?.thinking_tokens === 'number') return count(details.thinking_tokens)
  const gen = t.ms.think + t.ms.text + t.ms.args
  if (!(t.ms.think > 0) || !(gen > 0)) return undefined
  // no count reported live: tokens stream at a roughly even rate, so output splits by generation time
  return Math.round((count(usage.output_tokens) * t.ms.think) / gen)
}

// The fixed rows to anchor a step with: the ledger's, else the latest step that measured them
function fixedRows(d: Ledger): Parts | undefined {
  if (d.fixed !== undefined) return d.fixed
  const last = d.steps.findLast(s => s.parts.system > 0)
  return last === undefined ? undefined : { ...emptyParts(), system: last.parts.system, tools: last.parts.tools }
}

// Only the system prompt and tool rows are taken from `fixed`: the memory files and the skill
// listing arrive as appended rows too, so the running sums already hold them
function stepParts(snapshot: Parts, fixed: Parts | undefined, prompt: number): Parts {
  if (fixed === undefined) return anchorParts(snapshot, prompt)
  const estimated = { ...snapshot, system: fixed.system, tools: fixed.tools }
  return anchorParts(estimated, prompt, { system: fixed.system, tools: fixed.tools })
}

type StepFacts = {
  e: Frozen<Args<'turn.step'>>
  at: number
  snapshot: Parts
  inputs: string[]
  tally: StepTally
  endPerf: number
  result: TurnStepResult
}

function usageOf(u: TurnUsage | null): { input: number; cacheRead: number; cacheWrite: number; output: number } {
  return {
    input: count(u?.input_tokens),
    cacheRead: count(u?.cache_read_input_tokens),
    cacheWrite: count(u?.cache_creation_input_tokens),
    output: count(u?.output_tokens),
  }
}

function buildStep(f: StepFacts, d: Ledger, no: number): Step {
  const { e, tally, result } = f
  const u = usageOf(result.usage)
  const prompt = u.input + u.cacheRead + u.cacheWrite
  const thinking = thinkingTokensOf(result.usage, tally)
  const tools = tally.tools.length > 0 ? tally.tools : result.toolUses.slice(0, MAX_STEP_TOOLS).map(t => t.name)
  const answer = (tally.answerHead || result.answer).trim().slice(0, LIMITS.previewChars)
  return {
    id: `${e.turnId}:${e.index}`,
    turn: d.turns,
    step: no,
    at: f.at,
    model: result.usage?.model || e.model,
    ...(e.effort !== undefined ? { effort: String(e.effort) } : {}),
    parts: stepParts(f.snapshot, fixedRows(d), prompt),
    prompt,
    ...u,
    ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
    ...(tally.first !== null ? { ttftMs: Math.round(tally.first - tally.t0) } : {}),
    thinkMs: Math.round(tally.ms.think),
    textMs: Math.round(tally.ms.text),
    argsMs: Math.round(tally.ms.args),
    durationMs: Math.round(f.endPerf - tally.t0),
    tools,
    ...(answer !== '' ? { answerPreview: answer } : {}),
    ...(result.stopReason !== null ? { stopReason: result.stopReason } : {}),
    answerChars: tally.answerChars || result.answer.length,
    argsChars: tally.argsChars,
    ...(f.inputs.length > 0 ? { inputs: f.inputs } : {}),
    source: 'live',
  }
}

function addMainStep(d: Ledger, f: StepFacts): void {
  const no = lastStepNo(d) + 1
  const step = buildStep(f, d, no)
  const prev = d.steps[d.steps.length - 1]
  if (prev !== undefined && prev.model !== '' && prev.model !== step.model) {
    pushEvent(d, { kind: 'switch', at: step.at, label: `模型切换 ${prev.model} → ${step.model}`, tokens: 0 })
  }
  d.steps.push(step)
  if (d.steps.length > LIMITS.steps) {
    const drop = d.steps.length - LIMITS.steps
    d.steps.splice(0, drop)
    d.droppedSteps += drop
  }
  d.totals.input += step.input
  d.totals.cacheRead += step.cacheRead
  d.totals.cacheWrite += step.cacheWrite
  d.totals.output += step.output
  d.totals.thinking += step.thinkingTokens ?? 0
  if (f.result.answer.trim() !== '') d.answers += 1
  d.spans = mergeSpans(d.spans, tallySpans(f.tally, f.at, f.endPerf).map(s => ({ ...s, step: no })))
}

function newAgent(id: string, now: number): AgentRecord {
  return { id, type: '', description: '', status: 'running', steps: 0, prompt: 0, output: 0, lastPrompt: 0, startedAt: now }
}

// A subagent's request: counted on its agent record, never in the main trend or totals
function addAgentStep(d: Ledger, agentId: string, f: StepFacts, now: number): void {
  const u = usageOf(f.result.usage)
  const prompt = u.input + u.cacheRead + u.cacheWrite
  const a = d.agents[agentId] ?? newAgent(agentId, f.at || now)
  d.agents[agentId] = {
    ...a,
    steps: a.steps + 1,
    prompt: a.prompt + prompt,
    output: a.output + u.output,
    lastPrompt: prompt > 0 ? prompt : a.lastPrompt,
  }
}

function queueStep(f: StepFacts): void {
  const agentId = f.e.agentId
  if (agentId === undefined) queue(d => addMainStep(d, f))
  else queue((d, now) => addAgentStep(d, agentId, f, now))
}

// A request that failed or was cut off before any response is no step
function hasResponse(r: TurnStepResult): boolean {
  return r.usage !== null || r.stopReason !== null || r.answer !== '' || r.toolUses.length > 0
}

async function wallNow($: EngineInterface): Promise<number> {
  try {
    return await $.clock.now()
  } catch {
    return Date.now()
  }
}

// The whole turn.step hook body: every chunk passes unchanged, the response is recorded once it is
// whole, and nothing the recording does can break the stream or its result
export async function* recordStep(
  $: EngineInterface,
  e: Frozen<Args<'turn.step'>>,
  next: StreamNext<'turn.step'>,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  const at = await wallNow($)
  const tally = newTally(performance.now())
  let snapshot = emptyParts()
  let inputs: string[] = []
  if (e.agentId === undefined) {
    snapshot = { ...mem.running }
    inputs = mem.inputs
    mem.inputs = []
  }
  const stream = next(e)
  let isCounting = true
  let item = await stream.next()
  try {
    while (item.done !== true) {
      if (isCounting) {
        try {
          observe(tally, item.value, performance.now())
        } catch {
          isCounting = false
        }
      }
      yield item.value
      item = await stream.next()
    }
  } finally {
    // the consumer stopped early (an interrupt): close the request beneath too
    if (item.done !== true) await stream.return(undefined as never).catch(() => undefined)
  }
  // the stream's return value is the result; `.result` is the same promise where it exists
  const result = item.value ?? (await stream.result)
  try {
    if (hasResponse(result)) queueStep({ e, at, snapshot, inputs, tally, endPerf: performance.now(), result })
    else if (e.agentId === undefined) mem.inputs = inputs.concat(mem.inputs).slice(0, MAX_INPUT_LABELS)
  } catch (err) {
    log($, 'turn.step', err)
  }
  return result
}

// ---------------------------------------------------------------------------------------------
// tool.call

type CallFacts = {
  tool: string
  id: string
  agentId?: string
  input: Record<string, unknown>
  at: number
  durationMs: number
  text: string
  isError: boolean
  isDenied: boolean
  result: unknown
}

const RESERVED = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])
const AGENT_TOOLS = new Set(['Agent', 'Task'])

function argsOf(e: Frozen<Args<'tool.call'>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(e)) if (!RESERVED.has(k)) out[k] = v
  return out
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function recOf(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function upsertCommand(d: Ledger, f: CallFacts, isDone: boolean): void {
  const step = lastStepNo(d)
  const cmd = commandFromTool(f.input, isDone ? f.text : undefined, f.isError, f.at, step, f.id, isDone ? f.durationMs : undefined)
  const done = f.isDenied ? { ...cmd, status: 'denied' as const } : cmd
  const i = d.commands.findLastIndex(c => c.toolUseId === f.id)
  if (i >= 0) d.commands[i] = { ...done, step: d.commands[i]?.step ?? step }
  else d.commands = appendCapped(d.commands, [done], LIMITS.commands)
}

function addMainCall(d: Ledger, f: CallFacts): void {
  const step = lastStepNo(d)
  d.toolTally[f.tool] = (d.toolTally[f.tool] ?? 0) + 1
  if (f.durationMs > 0) d.spans = mergeSpans(d.spans, [{ kind: 'tool', start: f.at, end: f.at + f.durationMs, step }])
  if (f.isDenied) return
  const ops = fileOpsFromTool(f.tool, f.input, f.text, f.isError, f.at, step, f.id, d.cwd ?? '')
  if (ops.length > 0) d.fileOps = appendCapped(d.fileOps, ops, LIMITS.fileOps)
  if (f.tool === 'AskUserQuestion' && !f.isError) d.humanInputs += 1
  if (f.tool === 'Skill' && !f.isError) {
    const name = (str(f.input.skill) || str(f.input.command)).replace(/^\//, '').trim()
    if (name !== '' && !d.skillLoads.includes(name)) d.skillLoads.push(name)
  }
}

// The subagent an Agent call started: its id from the result, its status from how the call ended
function addAgentCall(d: Ledger, f: CallFacts): void {
  if (f.isDenied) return
  const r = recOf(f.result)
  const id = str(r?.agentId) || f.id
  const launched = str(r?.status)
  const isRunning = !f.isError && (launched === 'async_launched' || launched === 'remote_launched')
  const status = f.isError ? 'failed' : isRunning ? 'running' : 'completed'
  const a = d.agents[id] ?? newAgent(id, f.at)
  d.agents[id] = {
    ...a,
    type: str(f.input.subagent_type) || str(r?.agentType) || a.type || 'general-purpose',
    description: str(f.input.description) || a.description,
    status,
    ...(f.agentId !== undefined ? { parentId: f.agentId } : {}),
    startedAt: Math.min(a.startedAt ?? f.at, f.at),
    ...(isRunning ? {} : { endedAt: f.at + f.durationMs }),
  }
}

// What a queued change keeps of a call: the result text cut to what the ledger shows (a command's
// preview, an exit code, a line count), so thousands of queued calls never hold whole outputs
const KEPT_TEXT = 4000

function keptText(tool: string, text: string): string {
  if (text.length <= KEPT_TEXT) return text
  // a search counts its hits from every line: summarise it first, in the form searchHits reads
  if (tool === 'Grep' || tool === 'Glob') return `Found ${searchHits(text) ?? 0} matches`
  const exit = /Exit code \d+/.exec(text)?.[0]
  return `${text.slice(0, KEPT_TEXT)}${exit !== undefined && !text.slice(0, KEPT_TEXT).includes(exit) ? `\n${exit}` : ''}`
}

// Only the fields the ledger reads of an Agent call's result
function keptResult(tool: string, result: unknown): unknown {
  if (!AGENT_TOOLS.has(tool)) return undefined
  const r = recOf(result)
  return r === null ? undefined : { agentId: r.agentId, status: r.status, agentType: r.agentType }
}

function factsOf(e: Frozen<Args<'tool.call'>>, input: Record<string, unknown>, at: number, ms: number, r: ToolCallResult): CallFacts {
  const isDenied = r.deny !== undefined
  const tool = String(e.tool)
  return {
    tool,
    id: e.tool_use_id,
    ...(e.agentId !== undefined ? { agentId: e.agentId } : {}),
    input: keptInput(input),
    at,
    durationMs: Math.max(0, Math.round(ms)),
    text: keptText(tool, isDenied ? r.deny : str(r.text)),
    isError: isDenied || r.isError === true,
    isDenied,
    result: keptResult(tool, r.result),
  }
}

// Long input strings (a Write's content, an Edit's strings) are kept as their line count's worth
const KEPT_INPUT = 20_000

function keptInput(input: Record<string, unknown>): Record<string, unknown> {
  let isLong = false
  for (const v of Object.values(input)) if (typeof v === 'string' && v.length > KEPT_INPUT) isLong = true
  if (!isLong) return input
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    // newlines alone keep linesOf's count; the text itself is never shown
    out[k] = typeof v === 'string' && v.length > KEPT_INPUT ? '\n'.repeat(v.split('\n').length - 1) + 'x' : v
  }
  return out
}

// The whole tool.call hook body: next(e) once, its result returned unchanged
export async function recordToolCall(
  $: EngineInterface,
  e: Frozen<Args<'tool.call'>>,
  next: Next<'tool.call'>,
): Promise<ToolCallResult> {
  let started: { at: number; t0: number; input: Record<string, unknown> } | null = null
  try {
    const input = argsOf(e)
    started = { at: await wallNow($), t0: performance.now(), input }
    if (e.agentId === undefined && e.tool === 'Bash') {
      const pending = factsOf(e, input, started.at, 0, { result: undefined })
      queue(d => upsertCommand(d, pending, false))
    }
  } catch (err) {
    log($, 'tool.call', err)
  }
  const result = await next(e)
  try {
    if (started !== null) recordCallEnd(e, factsOf(e, started.input, started.at, performance.now() - started.t0, result))
  } catch (err) {
    log($, 'tool.call', err)
  }
  return result
}

function recordCallEnd(e: Frozen<Args<'tool.call'>>, f: CallFacts): void {
  if (AGENT_TOOLS.has(f.tool)) queue(d => addAgentCall(d, f))
  if (e.agentId !== undefined) return
  queue(d => addMainCall(d, f))
  if (f.tool === 'Bash') queue(d => upsertCommand(d, f, true))
}

// ---------------------------------------------------------------------------------------------
// turn.complete

// A subagent's run ended (a background agent's end arrives only here); the main loop's ends flush
export function onTurnComplete($: EngineInterface, e: Frozen<Args<'turn.complete'>>): void {
  const agentId = e.agentId
  if (agentId === undefined) return
  try {
    const status = e.reason === 'aborted' ? 'killed' : e.reason === 'error' ? 'failed' : 'completed'
    queue((d, now) => {
      const a = d.agents[agentId] ?? newAgent(agentId, now - e.durationMs)
      d.agents[agentId] = { ...a, status, endedAt: now }
    })
  } catch (err) {
    log($, 'turn.complete', err)
  }
}
