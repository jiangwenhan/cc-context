// Backfill: the main session transcript (JSONL text) → Ledger, for the steps that happened before
// the mod was loaded (resume, earlier turns). Pure: no `$`, types only from 'claude-code'.
// scripts/backfill.py implements the same rules for files past $.fs.read's 4 MiB.

import { INJECT_EVENT_LABEL, LIMITS, MODE_EVENT_LABEL, emptyParts } from './schema'
import type { AgentRecord, Command, CtxEvent, EventKind, FileOp, Ledger, Parts, Span, Step, Totals } from './schema'
import {
  anchorParts,
  appendCapped,
  blockTokens,
  classifyBlock,
  commandFromTool,
  estimateTokens,
  fileOpsFromTool,
  fmtWan,
  isSkillBody,
  machineTag,
  mergeSpans,
  spansFromSteps,
  toolResultText,
} from './model'
import type { BlockLike, RowLike } from './model'

export type ParseOptions = { sessionId?: string; cwd?: string; startStep?: number }
export type ToolSchema = { name: string; description: string; tokens: number; source: 'builtin' | 'mcp' }

type Row = Record<string, unknown>

const PROMPT_CHARS = 200
const PROMPTS_MAX = 300
const INPUTS_MAX = 8
const STEP_TOOLS_MAX = 6
const DETAIL_CHARS = 200
const SKILL_PATH = /^\s*Base directory for this skill:\s*(\S+)/

const INJECT_LABEL = INJECT_EVENT_LABEL
const MODE_ATTACHMENT = MODE_EVENT_LABEL
// Short labels of what arrived between two steps (Step.inputs)
const INPUT_LABEL: Record<string, string> = {
  instructions: 'CLAUDE.md',
  nested_memory: 'CLAUDE.md',
  skill_listing: '技能列表',
  invoked_skills: '技能正文',
  deferred_tools_delta: '按需工具',
  agent_listing_delta: 'Agent 列表',
  mcp_instructions_delta: 'MCP 说明',
  hook_additional_context: 'Hook 上下文',
  date: '环境信息',
  environment: '环境信息',
  language: '环境信息',
  model: '环境信息',
  file: '文件',
  compact_file_reference: '文件',
  edited_text_file: '文件变更',
  queued_command: '排队消息',
  total_tokens_reminder: 'Token 余量',
  ultra_effort_enter: '模式提醒',
  ultra_effort_exit: '模式提醒',
  plan_mode: '模式提醒',
  plan_mode_exit: '模式提醒',
}
const MODE_LABEL: Record<string, string> = { normal: '普通', plan: '计划模式' }
const PERMISSION_LABEL: Record<string, string> = {
  default: '默认',
  plan: '计划模式',
  acceptEdits: '自动接受编辑',
  bypassPermissions: '跳过权限确认',
  auto: '自动',
  dontAsk: '不再询问',
}

// ---------------------------------------------------------------------------------------------
// Small readers

function rec(v: unknown): Row | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : null
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function isBlock(v: unknown): v is BlockLike {
  return typeof rec(v)?.type === 'string'
}

function tsOf(row: Row): number | undefined {
  if (typeof row.timestamp !== 'string') return undefined
  const ms = Date.parse(row.timestamp)
  return Number.isFinite(ms) ? ms : undefined
}

// The first `max` UTF-16 units, never ending inside a surrogate pair (scripts/backfill.py: js_slice)
function cut(text: string, max: number): string {
  const s = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(s) ? s.slice(0, -1) : s
}

function oneLine(text: string, max: number): string {
  return cut(text.replace(/\s+/g, ' ').trim(), max)
}

function tagValue(body: string, tag: string): string {
  return new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(body)?.[1]?.trim() ?? ''
}

// ---------------------------------------------------------------------------------------------
// Parser state

type ToolUse = { name: string; input: unknown; at: number; step: number; done: boolean }

type Draft = {
  step: Step
  firstTs: number
  lastBlockTs: number
  // thinkingDurationMs of block 0: the part of request → first block spent thinking
  thinkFirst: number
  blocks: Set<number>
  answer: string
}

type State = {
  sessionId: string
  cwd: string
  startStep: number
  seen: Set<string>
  requests: Map<string, number>
  // the shape hash each request was sent with, and each shape's measured system + tools
  requestShape: Map<string, string>
  shapes: Map<string, { system: number; tools: number }>
  drafts: Map<string, Draft>
  order: Draft[]
  uses: Map<string, ToolUse>
  // agent records by the Agent call's tool_use id (re-keyed to the agentId once known)
  agentKeys: Map<string, string>
  agents: Record<string, AgentRecord>
  // estimated message tokens of the context as it grows, and per row (to keep preserved rows at compaction)
  running: Parts
  byUuid: Map<string, Array<[keyof Parts, number]>>
  shape: { system: number; tools: number } | null
  listing: number
  memory: number
  skillNames: Set<string>
  // a skill invoked as a slash command: its body is the next meta row, the one whose parent this is
  skillCommand: { uuid: string; name: string } | null
  turn: number
  humanInputs: number
  firstTs: number
  lastTs: number
  maxTs: number
  inputs: Map<string, number>
  modeRow: string
  permissionMode: string
  title: string
  events: CtxEvent[]
  toolSpans: Span[]
  fileOps: FileOp[]
  commands: Command[]
  toolTally: Record<string, number>
  skillLoads: string[]
  prompts: Ledger['prompts']
}

function newState(opts: ParseOptions): State {
  return {
    sessionId: opts.sessionId ?? '',
    cwd: opts.cwd ?? '',
    startStep: opts.startStep ?? 1,
    seen: new Set(),
    requests: new Map(),
    requestShape: new Map(),
    shapes: new Map(),
    drafts: new Map(),
    order: [],
    uses: new Map(),
    agentKeys: new Map(),
    agents: {},
    running: emptyParts(),
    byUuid: new Map(),
    shape: null,
    listing: 0,
    memory: 0,
    skillNames: new Set(),
    skillCommand: null,
    turn: 0,
    humanInputs: 0,
    firstTs: 0,
    lastTs: 0,
    maxTs: 0,
    inputs: new Map(),
    modeRow: '',
    permissionMode: '',
    title: '',
    events: [],
    toolSpans: [],
    fileOps: [],
    commands: [],
    toolTally: {},
    skillLoads: [],
    prompts: [],
  }
}

function nextStep(st: State): number {
  return st.startStep + st.order.length
}

function addTokens(st: State, uuid: string, cat: keyof Parts, tokens: number): void {
  if (!(tokens > 0)) return
  st.running[cat] += tokens
  if (uuid === '') return
  const list = st.byUuid.get(uuid)
  if (list === undefined) st.byUuid.set(uuid, [[cat, tokens]])
  else list.push([cat, tokens])
}

function noteInput(st: State, label: string): void {
  st.inputs.set(label, (st.inputs.get(label) ?? 0) + 1)
}

function addSkill(st: State, name: string): void {
  if (name !== '' && !st.skillLoads.includes(name)) st.skillLoads.push(name)
}

// One event, stamped with the step that will carry it; a repeat of the last one (same kind, label
// and step) is folded into it, so the session-start burst of environment rows reads as one
function pushEvent(st: State, kind: EventKind, at: number, label: string, tokens: number, detail?: string): void {
  const step = nextStep(st)
  const turn = Math.max(1, st.turn)
  const last = st.events[st.events.length - 1]
  if (last !== undefined && last.kind === kind && last.label === label && last.step === step && last.turn === turn) {
    last.tokens += tokens
    return
  }
  const short = detail === undefined || detail === '' ? undefined : cut(detail, DETAIL_CHARS)
  st.events.push({ kind, at, turn, step, label, tokens, ...(short !== undefined ? { detail: short } : {}) })
}

// ---------------------------------------------------------------------------------------------
// Rows

export function parseTranscript(text: string, opts: ParseOptions = {}): Ledger {
  const st = newState(opts)
  let from = 0
  while (from < text.length) {
    let end = text.indexOf('\n', from)
    if (end === -1) end = text.length
    const row = parseLine(text.slice(from, end))
    from = end + 1
    if (row !== null) visit(st, row)
  }
  return finish(st)
}

function parseLine(line: string): Row | null {
  // blobs are wire fragments the parser never reads, often tens of kB
  if (line.length < 2 || line.startsWith('{"type":"api-request-blob"')) return null
  try {
    return rec(JSON.parse(line))
  } catch {
    return null
  }
}

function visit(st: State, row: Row): void {
  if (row.isSidechain === true) return
  const uuid = str(row.uuid)
  if (uuid !== '') {
    // a forked transcript repeats its parent's rows
    if (st.seen.has(uuid)) return
    st.seen.add(uuid)
  }
  const ts = tsOf(row)
  noteSession(st, row, ts)
  const at = ts ?? st.lastTs
  switch (row.type) {
    case 'api-request':
      if (ts !== undefined) st.requests.set(str(row.id), ts)
      if (str(row.shapeHash) !== '') st.requestShape.set(str(row.id), str(row.shapeHash))
      break
    case 'api-request-shape': {
      const measured = measureShape(rec(row.shape))
      st.shape = measured ?? st.shape
      if (measured !== null && str(row.shapeHash) !== '') st.shapes.set(str(row.shapeHash), measured)
      break
    }
    case 'custom-title':
    case 'agent-name':
      // both are re-appended all session long; the last one names it
      st.title = str(row.customTitle) || str(row.agentName) || st.title
      break
    case 'mode':
      onModeRow(st, str(row.mode))
      break
    case 'system':
      if (row.subtype === 'compact_boundary') onCompact(st, row, at)
      break
    case 'attachment':
      onAttachment(st, row, at)
      break
    case 'user':
      onUser(st, row, at)
      break
    case 'assistant':
      onAssistant(st, row, at)
      break
  }
  if (ts !== undefined) st.lastTs = ts
}

function noteSession(st: State, row: Row, ts: number | undefined): void {
  if (ts !== undefined) {
    if (st.firstTs === 0) st.firstTs = ts
    st.maxTs = Math.max(st.maxTs, ts)
  }
  if (st.cwd === '' && typeof row.cwd === 'string') st.cwd = row.cwd
  if (st.sessionId === '' && typeof row.sessionId === 'string') st.sessionId = row.sessionId
}

// System prompt and tool schemas of a request shape, with the calibrated ratios
function measureShape(shape: Row | null): { system: number; tools: number } | null {
  if (shape === null) return null
  let system = 0
  for (const b of arr(shape.system)) system += estimateTokens(str(rec(b)?.text), 'system')
  const tools = arr(shape.tools)
  return { system, tools: tools.length > 0 ? estimateTokens(JSON.stringify(tools), 'tools') : 0 }
}

function onModeRow(st: State, mode: string): void {
  if (mode === '') return
  if (st.modeRow !== '' && mode !== st.modeRow) pushEvent(st, 'mode', st.lastTs, `模式：${MODE_LABEL[mode] ?? mode}`, 0)
  st.modeRow = mode
}

function notePermissionMode(st: State, mode: string, at: number): void {
  if (mode === '') return
  if (st.permissionMode !== '' && mode !== st.permissionMode) {
    pushEvent(st, 'mode', at, `权限模式：${PERMISSION_LABEL[mode] ?? mode}`, 0)
  }
  st.permissionMode = mode
}

function onCompact(st: State, row: Row, at: number): void {
  const meta = rec(row.compactMetadata)
  const pre = num(meta?.preTokens)
  const post = num(meta?.postTokens)
  const label = pre > 0 ? `上下文已压缩（${fmtWan(pre)} → ${fmtWan(post)}）` : '上下文已压缩'
  const trigger = str(meta?.trigger)
  const detail = trigger === 'auto' ? '自动触发' : trigger === 'manual' ? '手动触发' : undefined
  pushEvent(st, 'compact', at, label, pre > 0 ? -Math.max(0, pre - post) : 0, detail)
  // what survives: the rows the boundary preserved; the summary and re-injected rows follow it
  const kept = rec(meta?.preservedMessages)
  st.running = emptyParts()
  for (const uuid of arr(kept?.allUuids ?? kept?.uuids)) {
    for (const [cat, tokens] of st.byUuid.get(str(uuid)) ?? []) st.running[cat] += tokens
  }
  st.listing = 0
  st.memory = 0
}

function onAttachment(st: State, row: Row, at: number): void {
  const att = rec(row.attachment)
  const rendered = arr(row.rendered)
  // attachments without `rendered` never reach the model
  if (att === null || rendered.length === 0) return
  const type = str(att.type)
  const text = rendered.map(r => str(rec(r)?.content)).join('\n')
  const tokens = estimateTokens(text)
  const cat = classifyBlock({ type: 'attachment', name: type, rendered: true }, { type: 'text', text }) ?? 'inject'
  addTokens(st, str(row.uuid), cat, tokens)
  const notice = type === 'queued_command' && str(att.prompt).includes('<task-notification>')
  noteInput(st, notice ? '任务通知' : (INPUT_LABEL[type] ?? type))

  if (type === 'skill_listing') {
    st.listing += tokens
    for (const name of arr(att.names)) if (typeof name === 'string') st.skillNames.add(name)
  }
  if (type === 'instructions' || type === 'nested_memory') st.memory += tokens

  if (type === 'invoked_skills') {
    for (const s of arr(att.skills)) {
      const skill = rec(s)
      const name = str(skill?.name)
      addSkill(st, name)
      pushEvent(st, 'inject', at, `技能：${name}`, estimateTokens(str(skill?.content)))
    }
  } else if (type === 'queued_command') {
    const prompt = str(att.prompt)
    if (notice) onTaskNotification(st, prompt, at)
    else if (rec(att.origin)?.kind === 'human') st.humanInputs += 1
  } else if (MODE_ATTACHMENT[type] !== undefined) {
    pushEvent(st, 'mode', at, MODE_ATTACHMENT[type] as string, tokens)
  } else if (INJECT_LABEL[type] !== undefined) {
    pushEvent(st, 'inject', at, INJECT_LABEL[type] as string, tokens, injectDetail(type, att))
  }
}

function countDetail(added: number, removed: number): string | undefined {
  const parts = [added > 0 ? `+${added}` : '', removed > 0 ? `−${removed}` : ''].filter(p => p !== '')
  return parts.length > 0 ? parts.join(' ') : undefined
}

function injectDetail(type: string, att: Row): string | undefined {
  switch (type) {
    case 'instructions':
    case 'nested_memory':
      return arr(att.files).map(f => str(rec(f)?.path)).filter(p => p !== '').join(', ') || str(att.path) || undefined
    case 'skill_listing': {
      const n = num(att.skillCount) || arr(att.names).length
      return n > 0 ? `${n} 个技能` : undefined
    }
    case 'deferred_tools_delta':
      return countDetail(arr(att.addedNames).length, arr(att.removedNames).length)
    case 'agent_listing_delta':
      return countDetail(arr(att.addedTypes).length, arr(att.removedTypes).length)
    case 'mcp_instructions_delta':
      return arr(att.addedNames).filter(n => typeof n === 'string').join(', ') || undefined
    case 'hook_additional_context':
      return str(att.hookName) || undefined
    case 'file':
    case 'compact_file_reference':
    case 'edited_text_file':
      return str(att.displayPath) || str(att.filename) || undefined
    default:
      return undefined
  }
}

// A prompt the person typed: not meta, not a tool result, not the compaction summary, not one of
// the engine's own tagged texts (slash commands, task notifications, reminders), not an interrupt
function isTypedPrompt(row: Row, blocks: readonly BlockLike[], text: string): boolean {
  if (row.isMeta === true || row.isCompactSummary === true) return false
  if (blocks.some(b => b.type === 'tool_result')) return false
  const body = text.trim()
  if (body === '') return blocks.some(b => b.type === 'image')
  return machineTag(body) === null && !body.startsWith('[Request interrupted')
}

function onUser(st: State, row: Row, at: number): void {
  const content = rec(row.message)?.content
  const blocks: BlockLike[] = typeof content === 'string' ? [{ type: 'text', text: content }] : arr(content).filter(isBlock)
  if (blocks.length === 0) return
  notePermissionMode(st, str(row.permissionMode), at)
  const uuid = str(row.uuid)
  const source = st.uses.get(str(row.sourceToolUseID))
  const text = blocks.map(b => (b.type === 'text' ? str(b.text) : '')).join('\n')
  const invoked = st.skillCommand !== null && row.isMeta === true && str(row.parentUuid) === st.skillCommand.uuid ? st.skillCommand.name : ''
  st.skillCommand = skillCommandOf(st, row, text, uuid)
  const typed = isTypedPrompt(row, blocks, text)
  if (typed) onTypedPrompt(st, text, at)

  const base: RowLike = {
    type: 'user',
    role: 'user',
    isMeta: row.isMeta === true,
    isCompactSummary: row.isCompactSummary === true,
    fromSkill: source?.name === 'Skill' || invoked !== '',
    ...(st.skillNames.size > 0 ? { skillNames: st.skillNames } : {}),
  }
  let textTokens = 0
  for (const block of blocks) {
    const toolName = block.type === 'tool_result' ? st.uses.get(str(block.tool_use_id))?.name : undefined
    const cat = classifyBlock(toolName === undefined ? base : { ...base, toolName }, block)
    const tokens = cat === null ? 0 : blockTokens(block)
    if (cat !== null) addTokens(st, uuid, cat, tokens)
    if (block.type === 'tool_result') {
      noteInput(st, toolName ?? '工具结果')
      onToolResult(st, row, block, at)
    } else textTokens += tokens
  }

  const skillBody = row.isMeta === true && (base.fromSkill === true || isSkillBody(text))
  if (row.isCompactSummary === true) noteInput(st, '压缩摘要')
  else if (skillBody) onSkillBody(st, text, source, textTokens, at, invoked)
  else if (!typed && text.trim() !== '') noteInput(st, '系统提醒')
  if (text.includes('<task-notification>')) onTaskNotification(st, text, at)
}

function onTypedPrompt(st: State, text: string, at: number): void {
  st.turn += 1
  st.humanInputs += 1
  st.prompts.push({ turn: st.turn, at, text: cut(text.trim(), PROMPT_CHARS) })
  noteInput(st, '用户消息')
}

// A meta row naming a skill as a slash command (`<command-name>` without a slash, or a known
// skill), whose body the next meta row carries
function skillCommandOf(st: State, row: Row, text: string, uuid: string): { uuid: string; name: string } | null {
  if (row.isMeta !== true) return null
  const m = /<command-name>\s*(\/?)([^<\s]+)\s*<\/command-name>/.exec(text)
  if (m === null) return null
  const name = (m[2] ?? '').replace(/^\//, '')
  const isSkill = st.skillNames.size > 0 ? st.skillNames.has(name) : m[1] === '' || text.includes('<skill-format>')
  return isSkill && name !== '' ? { uuid, name } : null
}

function onSkillBody(st: State, text: string, source: ToolUse | undefined, tokens: number, at: number, invoked = ''): void {
  const fromTool = str(rec(source?.input)?.skill)
  const path = SKILL_PATH.exec(text)?.[1] ?? ''
  const name = fromTool || invoked || path.replace(/\/+$/, '').split('/').pop() || '技能'
  addSkill(st, name)
  noteInput(st, `技能：${name}`)
  pushEvent(st, 'inject', at, `技能：${name}`, tokens)
}

function onToolResult(st: State, row: Row, block: BlockLike, at: number): void {
  const id = str(block.tool_use_id)
  const use = st.uses.get(id)
  if (use === undefined || use.done) return
  use.done = true
  const isError = block.is_error === true
  const text = toolResultText(block)
  if (at > use.at) st.toolSpans.push({ kind: 'tool', start: use.at, end: at, step: use.step })
  if (use.name === 'Bash') st.commands.push(commandFromTool(use.input, text, isError, use.at, use.step, id, Math.max(0, at - use.at)))
  else st.fileOps.push(...fileOpsFromTool(use.name, use.input, text, isError, use.at, use.step, id, st.cwd))
  if (use.name === 'AskUserQuestion' && !isError) st.humanInputs += 1
  if (use.name === 'Agent' || use.name === 'Task') onAgentResult(st, id, rec(row.toolUseResult), isError, at)
}

function onAgentResult(st: State, toolUseId: string, result: Row | null, isError: boolean, at: number): void {
  const key = st.agentKeys.get(toolUseId)
  const agent = key === undefined ? undefined : st.agents[key]
  if (key === undefined || agent === undefined) return
  const status = str(result?.status)
  agent.status = isError ? 'failed' : status === 'async_launched' ? 'running' : status || 'completed'
  if (agent.status !== 'running') agent.endedAt = at
  const usage = rec(result?.usage)
  if (usage !== null) {
    agent.prompt = num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens)
    agent.output = num(usage.output_tokens)
  }
  if (num(result?.totalTokens) > 0) agent.lastPrompt = num(result?.totalTokens)
  const agentId = str(result?.agentId)
  if (agentId !== '' && agentId !== key) {
    delete st.agents[key]
    agent.id = agentId
    st.agents[agentId] = agent
    st.agentKeys.set(toolUseId, agentId)
  }
}

// `<task-notification>` texts end background agents: status, and the token figure the host reports
function onTaskNotification(st: State, text: string, at: number): void {
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = m[1] ?? ''
    const key = st.agentKeys.get(tagValue(body, 'tool-use-id'))
    const agent = key === undefined ? undefined : st.agents[key]
    if (agent === undefined) continue
    agent.status = tagValue(body, 'status') || agent.status
    agent.endedAt = at
    const tokens = Number(tagValue(body, 'subagent_tokens'))
    if (tokens > 0) agent.lastPrompt = tokens
  }
}

function onAssistant(st: State, row: Row, at: number): void {
  const msg = rec(row.message)
  const usage = rec(msg?.usage)
  if (msg === null || usage === null || msg.model === '<synthetic>') return
  const id = str(msg.id) || str(row.uuid)
  const draft = st.drafts.get(id) ?? openStep(st, row, msg, usage, id, at)
  const index = row.apiBlockIndex
  if (typeof index === 'number') {
    if (draft.blocks.has(index)) return
    draft.blocks.add(index)
  }
  const reason = str(msg.stop_reason)
  if (reason !== '') draft.step.stopReason = reason
  for (const block of arr(msg.content)) if (isBlock(block)) addAssistantBlock(st, draft, block, str(row.uuid), at)
}

// System prompt + tools of a request: the latest request shape; without one (older transcripts),
// what the prompt holds beyond the estimated messages, split by the share a first request here
// shows (≈ 12.5k system : 14k tools)
const SYSTEM_SHARE = 0.47

// The shape the request itself was sent with (a one-off larger tool set must not stick to the
// requests after it), else the latest one seen
function fixedRows(st: State, prompt: number, requestRef = ''): Partial<Parts> {
  const shape = st.shapes.get(st.requestShape.get(requestRef) ?? '') ?? st.shape
  if (shape !== null) return { system: shape.system, tools: shape.tools }
  let messages = 0
  for (const v of Object.values(st.running)) messages += v
  const gap = Math.max(0, prompt - messages)
  const system = Math.round(gap * SYSTEM_SHARE)
  return { system, tools: gap - system }
}

// A response's first row: the step, its composition snapshot (the context before the reply is
// added), anchored to the actual prompt with the request shape's system + tools as fixed rows
function openStep(st: State, row: Row, msg: Row, usage: Row, id: string, at: number): Draft {
  const ref = str(row.requestRef)
  const start = st.requests.get(ref) ?? (st.lastTs > 0 ? st.lastTs : at)
  const input = num(usage.input_tokens)
  const cacheRead = num(usage.cache_read_input_tokens)
  const cacheWrite = num(usage.cache_creation_input_tokens)
  const prompt = input + cacheRead + cacheWrite
  const thinking = num(rec(usage.output_tokens_details)?.thinking_tokens)
  const model = str(msg.model)
  const effort = str(row.effort)
  const inputs = [...st.inputs].slice(0, INPUTS_MAX).map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
  const fixed = fixedRows(st, prompt, ref)

  const prev = st.order[st.order.length - 1]?.step
  if (prev !== undefined && prev.model !== model && model !== '') {
    pushEvent(st, 'switch', start, `模型切换 ${prev.model} → ${model}`, 0)
  }
  if (prev?.effort !== undefined && effort !== '' && prev.effort !== effort) {
    pushEvent(st, 'mode', start, `推理强度 ${prev.effort} → ${effort}`, 0)
  }

  const step: Step = {
    id: ref || id,
    turn: Math.max(1, st.turn),
    step: nextStep(st),
    at: start,
    model,
    ...(effort !== '' ? { effort } : {}),
    parts: anchorParts(st.running, prompt, fixed),
    prompt,
    input,
    cacheRead,
    cacheWrite,
    output: num(usage.output_tokens),
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
    tools: [],
    ...(inputs.length > 0 ? { inputs } : {}),
    source: 'backfill',
  }
  st.inputs = new Map()
  const draft: Draft = {
    step,
    firstTs: at,
    lastBlockTs: at,
    thinkFirst: num(row.thinkingDurationMs),
    blocks: new Set(),
    answer: '',
  }
  st.drafts.set(id, draft)
  st.order.push(draft)
  return draft
}

function addAssistantBlock(st: State, d: Draft, block: BlockLike, uuid: string, at: number): void {
  d.lastBlockTs = Math.max(d.lastBlockTs, at)
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return
  addTokens(st, uuid, 'assistant', blockTokens(block))
  if (block.type === 'text') {
    const text = str(block.text)
    d.step.answerChars = (d.step.answerChars ?? 0) + text.length
    if (d.answer.length < LIMITS.previewChars && text.trim() !== '') d.answer += ` ${cut(text, LIMITS.previewChars)}`
  } else if (block.type === 'tool_use') {
    onToolUse(st, d, block, at)
  }
}

function onToolUse(st: State, d: Draft, block: BlockLike, at: number): void {
  const name = str(block.name)
  const id = str(block.id)
  const args = rec(block.input)
  if (d.step.tools.length < STEP_TOOLS_MAX) d.step.tools.push(name)
  d.step.argsChars = (d.step.argsChars ?? 0) + name.length + JSON.stringify(block.input ?? {}).length
  st.toolTally[name] = (st.toolTally[name] ?? 0) + 1
  st.uses.set(id, { name, input: block.input, at, step: d.step.step, done: false })
  if (name === 'Skill') addSkill(st, str(args?.skill))
  if (name === 'Agent' || name === 'Task') {
    st.agentKeys.set(id, id)
    st.agents[id] = {
      id,
      type: str(args?.subagent_type) || 'general-purpose',
      description: str(args?.description),
      status: 'running',
      steps: 0,
      prompt: 0,
      output: 0,
      lastPrompt: 0,
      startedAt: at,
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Ledger

function closeStep(d: Draft): Step {
  const s = d.step
  const toFirst = Math.max(0, d.firstTs - s.at)
  // block 0's thinkingDurationMs is spent inside request → first block (it streams once thought)
  const think = d.thinkFirst > 0 && d.thinkFirst <= toFirst ? d.thinkFirst : 0
  const gen = Math.max(0, d.lastBlockTs - d.firstTs)
  const answer = oneLine(d.answer, LIMITS.previewChars)
  return {
    ...s,
    ttftMs: toFirst - think,
    ...(think > 0 ? { thinkMs: think } : {}),
    ...(gen > 0 ? { textMs: gen } : {}),
    durationMs: Math.max(0, d.lastBlockTs - s.at),
    ...(answer !== '' ? { answerPreview: answer } : {}),
  }
}

function sumTotals(steps: readonly Step[]): Totals {
  const t: Totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 }
  for (const s of steps) {
    t.input += s.input
    t.cacheRead += s.cacheRead
    t.cacheWrite += s.cacheWrite
    t.output += s.output
    t.thinking += s.thinkingTokens ?? 0
  }
  return t
}

function byAt<T extends { at: number }>(list: readonly T[]): T[] {
  return list.slice().sort((a, b) => a.at - b.at)
}

// Calls that never got a result: commands still running (or cut off), file ops as attempted
function pendingCalls(st: State): void {
  for (const [id, use] of st.uses) {
    if (use.done) continue
    if (use.name === 'Bash') st.commands.push(commandFromTool(use.input, undefined, false, use.at, use.step, id))
    else st.fileOps.push(...fileOpsFromTool(use.name, use.input, undefined, false, use.at, use.step, id, st.cwd))
  }
}

function finish(st: State): Ledger {
  pendingCalls(st)
  const all = st.order.map(closeStep)
  const steps = all.length > LIMITS.steps ? all.slice(all.length - LIMITS.steps) : all
  const spans = mergeSpans(
    [],
    [...spansFromSteps(all), ...st.toolSpans].sort((a, b) => a.start - b.start || a.end - b.end),
  )
  const last = all[all.length - 1]
  return {
    v: 1,
    sessionId: st.sessionId,
    startedAt: st.firstTs,
    turns: Math.max(st.turn, all.length > 0 ? 1 : 0),
    steps,
    droppedSteps: all.length - steps.length,
    events: appendCapped([], st.events, LIMITS.events),
    spans,
    toolTally: st.toolTally,
    skillLoads: st.skillLoads,
    humanInputs: st.humanInputs,
    answers: all.filter(s => s.answerPreview !== undefined).length,
    fileOps: appendCapped([], byAt(st.fileOps), LIMITS.fileOps),
    commands: appendCapped([], byAt(st.commands), LIMITS.commands),
    agents: st.agents,
    totals: sumTotals(all),
    ...(st.shape !== null
      ? { fixed: { ...emptyParts(), system: st.shape.system, tools: st.shape.tools, skill: st.listing, inject: st.memory } }
      : {}),
    prompts: appendCapped([], st.prompts, PROMPTS_MAX),
    ...(st.title !== '' ? { title: st.title } : {}),
    ...(st.cwd !== '' ? { cwd: st.cwd } : {}),
    ...(last !== undefined ? { backfilledThrough: last.id } : {}),
    updatedAt: st.maxTs,
  }
}

// ---------------------------------------------------------------------------------------------
// Merge: live records win; the backfill fills in what happened before the mod was loaded

// A live step and a backfilled one are the same request when ids match or, since live ids are
// `${turnId}:${index}`, when they report the same usage and started together
const SAME_STEP_MS = 120_000
const SAME_PROMPT_MS = 10_000
const SAME_EVENT_MS = 5_000

function isTwin(live: Step, back: Step): boolean {
  if (live.id === back.id) return true
  return live.prompt === back.prompt && live.output === back.output && live.cacheRead === back.cacheRead && Math.abs(live.at - back.at) <= SAME_STEP_MS
}

function addTotals(a: Totals, b: Totals): Totals {
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    thinking: a.thinking + b.thinking,
  }
}

// When the transcript was last written to, as far as its records show
function lastBackAt(back: Ledger): number {
  let at = 0
  for (const s of back.steps) at = Math.max(at, s.at + Math.max(0, s.durationMs ?? 0))
  for (const e of back.events) at = Math.max(at, e.at)
  return at
}

// The transcript holds every request of the session, the steps past the cap included: when the two
// overlap its totals are the base and only live steps it has not seen yet are added. Without an
// overlap the two cover different periods and add up. (A sum of residuals would count the dropped
// steps again at every re-merge.)
function mergedTotals(live: Ledger, back: Ledger, all: readonly Entry[], overlap: boolean): Totals {
  if (!overlap) return addTotals(live.totals, back.totals)
  const unseen = all.filter(e => e.live && e.backTurn === undefined).map(e => e.s)
  return addTotals(back.totals, sumTotals(unseen))
}

// One merged step: the record kept, and the backfilled turn when the transcript knows it
type Entry = { s: Step; live: boolean; backTurn?: number; backStep?: number }

function entriesOf(live: Ledger, back: Ledger): { entries: Entry[]; overlap: boolean } {
  const entries: Entry[] = live.steps.map(s => ({ s, live: true }))
  let overlap = false
  for (const b of back.steps) {
    const twin = entries.find(e => e.backTurn === undefined && isTwin(e.s, b))
    if (twin === undefined) entries.push({ s: b, live: false, backTurn: b.turn, backStep: b.step })
    else {
      twin.backTurn = b.turn
      twin.backStep = b.step
      // the transcript sees every row; live recording misses rows a managed plugin above hides from
      // session.append, so the replayed split is the better one for a step both recorded
      twin.s = { ...twin.s, parts: b.parts }
      overlap = true
      // the same request recorded again (a live step flushed after a backfill had added it): one stays
      for (let i = entries.length - 1; i >= 0; i--) {
        const o = entries[i]
        if (o !== undefined && o !== twin && o.backTurn === undefined && isTwin(o.s, b)) entries.splice(i, 1)
      }
    }
  }
  // past the step cap the transcript's kept steps start later than the ledger's: what lies before
  // them is in the transcript's dropped prefix and totals already
  const first = back.droppedSteps > 0 ? back.steps[0]?.at : undefined
  const kept = overlap && first !== undefined ? entries.filter(e => e.backTurn !== undefined || e.s.at >= first) : entries
  kept.sort((a, b) => a.s.at - b.s.at)
  return { entries: kept, overlap }
}

// Turns follow the transcript's numbering; a live step it does not have continues its live turn
// (the merged number that turn already got) or opens the next one
function numberTurns(entries: readonly Entry[]): { turns: number[]; liveTurn: Map<number, number> } {
  const liveTurn = new Map<number, number>()
  let current = 0
  const turns = entries.map(e => {
    const t = e.backTurn !== undefined ? Math.max(current, e.backTurn) : (liveTurn.get(e.s.turn) ?? current + 1)
    if (e.live && !liveTurn.has(e.s.turn)) liveTurn.set(e.s.turn, t)
    current = t
    return Math.max(1, t)
  })
  return { turns, liveTurn }
}

function mergePrompts(live: Ledger['prompts'], back: Ledger['prompts'], liveTurn: Map<number, number>): Ledger['prompts'] {
  const extra = live
    .filter(l => !back.some(b => b.text === l.text && Math.abs(l.at - b.at) <= SAME_PROMPT_MS))
    .map(l => ({ ...l, turn: liveTurn.get(l.turn) ?? l.turn }))
  return appendCapped([], byAt([...back, ...extra]), PROMPTS_MAX)
}

// The step that was running at `at` (calls), or the next one to start (events)
function stepAt(steps: readonly Step[], at: number, next: boolean): Step | undefined {
  let lo = 0
  let hi = steps.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((steps[mid]?.at ?? 0) <= at) lo = mid + 1
    else hi = mid
  }
  return next ? steps[lo] : steps[lo - 1]
}

// With an overlap the transcript's events stand for the period it covers (live ones carry flush times
// and may name an event differently); live events after it are added. Without one, same-label pairs
// close in time are one event.
function mergeEvents(live: readonly CtxEvent[], back: readonly CtxEvent[], steps: readonly Step[], until?: number): CtxEvent[] {
  if (until !== undefined) {
    const newer = live.filter(l => l.at > until)
    return stampEvents([...back, ...newer], steps)
  }
  const extra = back.filter(b => !live.some(l => l.kind === b.kind && l.label === b.label && Math.abs(l.at - b.at) <= SAME_EVENT_MS))
  return stampEvents([...live, ...extra], steps)
}

function stampEvents(events: readonly CtxEvent[], steps: readonly Step[]): CtxEvent[] {
  const last = steps[steps.length - 1]
  const stamped = byAt([...events]).map(e => {
    const s = stepAt(steps, e.at, true)
    return s !== undefined ? { ...e, step: s.step, turn: s.turn } : { ...e, step: (last?.step ?? 0) + 1, turn: Math.max(1, last?.turn ?? 1) }
  })
  return appendCapped([], stamped, LIMITS.events)
}

function mergeCalls<T extends { toolUseId: string; at: number; step: number }>(
  live: readonly T[],
  back: readonly T[],
  steps: readonly Step[],
  cap: number,
): T[] {
  const ids = new Set(live.map(x => x.toolUseId))
  const merged = byAt([...live, ...back.filter(x => !ids.has(x.toolUseId))]).map(x => {
    const s = stepAt(steps, x.at, false)
    return s === undefined ? x : { ...x, step: s.step }
  })
  return appendCapped([], merged, cap)
}

// Spans of the kept records, renumbered; a backfilled request the live recorder also timed keeps
// only the live spans
function mergeTimings(live: Ledger, back: Ledger, entries: readonly Entry[], firstStep: number): Span[] {
  const liveMap = new Map<number, number>()
  const backMap = new Map<number, number>()
  entries.forEach((e, i) => {
    if (e.live) liveMap.set(e.s.step, firstStep + i)
    else if (e.backStep !== undefined) backMap.set(e.backStep, firstStep + i)
  })
  const remap = (spans: readonly Span[], map: Map<number, number>): Span[] =>
    spans.flatMap(sp => {
      const n = map.get(sp.step)
      return n === undefined ? [] : [{ ...sp, step: n }]
    })
  const all = [...remap(live.spans, liveMap), ...remap(back.spans, backMap)]
  return mergeSpans([], all.sort((a, b) => a.start - b.start || a.end - b.end))
}

// Counters: with an overlap the backfill saw the live period too, so the larger count stands;
// without one the two periods add up
function mergeCount(live: number, back: number, overlap: boolean): number {
  return overlap ? Math.max(live, back) : live + back
}

function mergeTally(live: Record<string, number>, back: Record<string, number>, overlap: boolean): Record<string, number> {
  const out: Record<string, number> = {}
  for (const k of new Set([...Object.keys(live), ...Object.keys(back)])) out[k] = mergeCount(live[k] ?? 0, back[k] ?? 0, overlap)
  return out
}

export function mergeLedgers(live: Ledger, backfilled: Ledger): Ledger {
  const back = backfilled
  const { entries: all, overlap } = entriesOf(live, back)
  const cut = Math.max(0, all.length - LIMITS.steps)
  const entries = all.slice(cut)
  const dropped = (overlap ? back.droppedSteps : Math.max(live.droppedSteps, back.droppedSteps)) + cut
  const { turns, liveTurn } = numberTurns(entries)
  const steps = entries.map((e, i) => ({ ...e.s, step: dropped + i + 1, turn: turns[i] ?? 1 }))
  const prompts = mergePrompts(live.prompts, back.prompts, liveTurn)
  const fixed = live.fixed ?? back.fixed
  const title = live.title ?? back.title
  const cwd = live.cwd ?? back.cwd
  const starts = [live.startedAt, back.startedAt].filter(t => t > 0)

  return {
    v: 1,
    sessionId: live.sessionId || back.sessionId,
    startedAt: starts.length > 0 ? Math.min(...starts) : 0,
    turns: Math.max(steps[steps.length - 1]?.turn ?? 0, prompts[prompts.length - 1]?.turn ?? 0, overlap ? 0 : live.turns),
    steps,
    droppedSteps: dropped,
    events: mergeEvents(live.events, back.events, steps, overlap ? lastBackAt(back) : undefined),
    spans: mergeTimings(live, back, entries, dropped + 1),
    toolTally: mergeTally(live.toolTally, back.toolTally, overlap),
    skillLoads: [...new Set([...back.skillLoads, ...live.skillLoads])],
    humanInputs: mergeCount(live.humanInputs, back.humanInputs, overlap),
    answers: mergeCount(live.answers, back.answers, overlap),
    fileOps: mergeCalls(live.fileOps, back.fileOps, steps, LIMITS.fileOps),
    commands: mergeCalls(live.commands, back.commands, steps, LIMITS.commands),
    agents: { ...back.agents, ...live.agents },
    totals: mergedTotals(live, back, all, overlap),
    ...(fixed !== undefined ? { fixed } : {}),
    prompts,
    ...(title !== undefined ? { title } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(back.backfilledThrough !== undefined ? { backfilledThrough: back.backfilledThrough } : {}),
    updatedAt: Math.max(live.updatedAt, back.updatedAt),
  }
}

// ---------------------------------------------------------------------------------------------
// Request shape: the system prompt and the full tool schemas the last request was sent with

function latestShape(text: string): Row | null {
  let end = text.length
  for (;;) {
    const hit = text.lastIndexOf('"api-request-shape"', end)
    if (hit === -1) return null
    const from = text.lastIndexOf('\n', hit) + 1
    const nl = text.indexOf('\n', hit)
    const row = parseLine(text.slice(from, nl === -1 ? text.length : nl))
    if (row?.type === 'api-request-shape') return rec(row.shape)
    end = from - 1
    if (end < 0) return null
  }
}

export function toolSchemasFromTranscript(text: string): ToolSchema[] {
  const out: ToolSchema[] = []
  for (const t of arr(latestShape(text)?.tools)) {
    const tool = rec(t)
    const name = str(tool?.name)
    if (tool === null || name === '') continue
    out.push({
      name,
      description: str(tool.description),
      tokens: estimateTokens(JSON.stringify(tool), 'tools'),
      source: name.startsWith('mcp__') ? 'mcp' : 'builtin',
    })
  }
  return out
}

export function systemBlocksFromTranscript(text: string): string[] {
  return arr(latestShape(text)?.system)
    .map(b => str(rec(b)?.text))
    .filter(t => t !== '')
}
