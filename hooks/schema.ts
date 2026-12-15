// The shared contract of cc-context: every data shape, the category table, the palette and the
// limits. Pure: no `$`, no imports from 'claude-code' at run time. Builders import from here and
// never redefine these names. Additive edits only (by the integrator).

export const PLUGIN = 'cc-context'
export const PANE_ID = 'cc-context'
export const PANE_TITLE = '上下文'
export const COMMAND = 'ctx'
export const VERSION = '0.2.0'
export const REPO_URL = 'https://github.com/bowenliang123/dsh-context'

// ---------------------------------------------------------------------------------------------
// Categories

export type Cat = 'system' | 'tools' | 'user' | 'inject' | 'skill' | 'assistant' | 'tool'
export type Parts = Record<Cat, number>

// The order the model reads them in, and the order every chart stacks them in (bottom first)
export const CATS: readonly Cat[] = ['system', 'tools', 'user', 'inject', 'skill', 'assistant', 'tool']

export const CAT_LABEL: Record<Cat, string> = {
  system: '系统提示词',
  tools: '工具定义',
  user: '用户消息',
  inject: '注入内容',
  skill: '技能注入',
  assistant: '助手消息',
  tool: '工具结果',
}

// One hex per category for both themes (a Text colour or an <img> SVG cannot follow the theme), so
// each sits inside both modes' lightness bands. The assignment came out of enumerating the dataviz
// reference palette's hues in this stack order and keeping only orders that pass every gate of
// its validator in light and dark (adjacent CVD ΔE 13.0, normal-vision 19.3); red is left out,
// it means an error here. See DESIGN-v0.2.md.
export const CAT_COLOR: Record<Cat, string> = {
  system: '#d95926',
  tools: '#9085e9',
  user: '#008300',
  inject: '#d55181',
  skill: '#c98500',
  assistant: '#3987e5',
  tool: '#199e70',
}

// The Token Stats donut's slices (billed tokens), in ring order
export type BilledKey = 'system' | 'tools' | 'user' | 'inject' | 'skill' | 'toolCalls' | 'thinking' | 'answers'
export const BILLED_KEYS: readonly BilledKey[] = [
  'system',
  'tools',
  'user',
  'inject',
  'skill',
  'toolCalls',
  'thinking',
  'answers',
]
export const BILLED_LABEL: Record<BilledKey, string> = {
  system: '系统提示词',
  tools: '工具定义',
  user: '用户消息',
  inject: '注入内容',
  skill: '技能注入',
  toolCalls: '工具调用',
  thinking: '模型思考',
  answers: '模型回复',
}
// Billed slices are drawn as ranked bars with their names beside them, so the two parts of the
// assistant's output take the assistant's hue: the label, not a ninth colour, tells them apart
export const BILLED_COLOR: Record<BilledKey, string> = {
  system: CAT_COLOR.system,
  tools: CAT_COLOR.tools,
  user: CAT_COLOR.user,
  inject: CAT_COLOR.inject,
  skill: CAT_COLOR.skill,
  toolCalls: CAT_COLOR.tool,
  thinking: CAT_COLOR.assistant,
  answers: CAT_COLOR.assistant,
}

// Neutrals: the muted ink (≥ 3.5:1 on both themes' surfaces) for text and marks that carry no
// identity; an interactive SVG (a sandboxed frame) inherits no theme colour, so it uses these
export const FREE_COLOR = '#898781'
export const BUFFER_COLOR = '#898781'
export const SVG_TEXT = '#898781'
export const SVG_GRID = '#898781'

// ---------------------------------------------------------------------------------------------
// Timing

export type SpanKind = 'ttft' | 'think' | 'text' | 'args' | 'tool' | 'other'
// Drawing order: adjacent kinds stay far apart in colour (validated as a five-hue run, CVD ΔE 13.2)
export const SPAN_KINDS: readonly SpanKind[] = ['ttft', 'text', 'args', 'think', 'tool', 'other']
export const SPAN_LABEL: Record<SpanKind, string> = {
  ttft: '模型等待',
  think: '模型思考',
  text: '模型回复',
  args: '工具参数',
  tool: '工具执行',
  other: '其他开销',
}
export const SPAN_COLOR: Record<SpanKind, string> = {
  ttft: '#3987e5',
  text: '#d55181',
  args: '#c98500',
  think: '#9085e9',
  tool: '#199e70',
  other: '#898781',
}
// A gap this long between events is idle time, not activity
export const IDLE_MIN_MS = 120_000

// ---------------------------------------------------------------------------------------------
// Ledger: what the recorder and the backfill build, per session

export type Step = {
  // live: `${turnId}:${index}`; backfill: requestRef or message.id
  id: string
  // 1-based main-loop turn number
  turn: number
  // 1-based step number within the session
  step: number
  // request start, epoch ms
  at: number
  model: string
  effort?: string
  // estimated composition of the prompt that was sent, anchored to `prompt` when it is known
  parts: Parts
  // actual: input + cacheRead + cacheWrite (0 when unknown)
  prompt: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinkingTokens?: number
  // request start → first chunk
  ttftMs?: number
  // generation time by block kind (live only)
  thinkMs?: number
  textMs?: number
  argsMs?: number
  // request start → stop
  durationMs?: number
  // tool names the response called (≤ 6)
  tools: string[]
  answerPreview?: string
  stopReason?: string
  // estimated characters the response wrote, for the billed split of output
  answerChars?: number
  argsChars?: number
  // what came into the context since the previous step: short labels (tool results, attachments)
  inputs?: string[]
  source: 'live' | 'backfill'
}

export type EventKind = 'inject' | 'compact' | 'prune' | 'switch' | 'mode'
export const EVENT_LABEL: Record<EventKind, string> = {
  inject: '注入',
  compact: '压缩',
  prune: '剪枝',
  switch: '切换',
  mode: '模式',
}
export const EVENT_ICON: Record<EventKind, string> = {
  inject: '⊕',
  compact: '✂',
  prune: '✄',
  switch: '⇄',
  mode: '◐',
}

// Attachment types (rendered, so sent) that make an inject event, with its label: the one table both
// the live recorder and the transcript replay use (scripts/backfill.py mirrors it), so the merge
// recognises an event both saw
const ENV_LABEL = '注入：环境信息'
const INSTRUCTIONS_LABEL = '注入：CLAUDE.md 等指令文件'
export const INJECT_EVENT_LABEL: Readonly<Record<string, string>> = {
  instructions: INSTRUCTIONS_LABEL,
  nested_memory: INSTRUCTIONS_LABEL,
  skill_listing: '注入：技能列表',
  deferred_tools_delta: '注入：按需工具列表',
  agent_listing_delta: '注入：Agent 列表',
  mcp_instructions_delta: '注入：MCP 服务器说明',
  hook_additional_context: '注入：Hook 上下文',
  date: ENV_LABEL,
  environment: ENV_LABEL,
  language: ENV_LABEL,
  model: ENV_LABEL,
  file: '注入：文件内容',
  compact_file_reference: '注入：文件内容',
  edited_text_file: '注入：文件变更提醒',
}
export const MODE_EVENT_LABEL: Readonly<Record<string, string>> = {
  ultra_effort_enter: '模式：进入超强推理（ultra effort）',
  ultra_effort_exit: '模式：退出超强推理（ultra effort）',
  plan_mode: '模式：进入计划模式',
  plan_mode_exit: '模式：退出计划模式',
}

export type CtxEvent = {
  kind: EventKind
  at: number
  turn: number
  step: number
  // 中文, e.g. "注入：CLAUDE.md", "上下文已压缩（96.8 万 → 2.1 万）", "模型切换 a → b"
  label: string
  detail?: string
  // + for inject, − reclaimed for compact/prune
  tokens: number
}

export type Span = { kind: SpanKind; start: number; end: number; step: number }

export type FileOpKind = 'read' | 'write' | 'edit' | 'search' | 'image'
export const FILE_OP_LABEL: Record<FileOpKind, string> = {
  read: '读取',
  write: '写入',
  edit: '编辑',
  search: '搜索',
  image: '图片',
}

export type FileOp = {
  at: number
  step: number
  path: string
  op: FileOpKind
  added?: number
  removed?: number
  hits?: number
  tool: string
  toolUseId: string
  isError?: boolean
}

export type CommandStatus = 'running' | 'ok' | 'failed' | 'background' | 'denied'
export const COMMAND_STATUS_LABEL: Record<CommandStatus, string> = {
  running: '运行中',
  ok: '成功',
  failed: '失败',
  background: '后台',
  denied: '被拒绝',
}

export type Command = {
  at: number
  step: number
  toolUseId: string
  command: string
  description?: string
  program: string
  durationMs?: number
  status: CommandStatus
  exitCode?: number
  outputPreview?: string
}

export type AgentRecord = {
  id: string
  type: string
  description: string
  status: string
  parentId?: string
  steps: number
  prompt: number
  output: number
  // the last request's prompt: the agent's live context size
  lastPrompt: number
  startedAt?: number
  endedAt?: number
}

export type Totals = { input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number }

export type Ledger = {
  v: 1
  sessionId: string
  startedAt: number
  turns: number
  // main loop only, ≤ LIMITS.steps (oldest dropped, counted in droppedSteps)
  steps: Step[]
  droppedSteps: number
  events: CtxEvent[]
  spans: Span[]
  // tool name → calls (main loop)
  toolTally: Record<string, number>
  // distinct skill names loaded
  skillLoads: string[]
  // typed prompts + AskUserQuestion answers
  humanInputs: number
  // responses with visible text
  answers: number
  fileOps: FileOp[]
  commands: Command[]
  agents: Record<string, AgentRecord>
  totals: Totals
  // the fixed rows (system prompt, tools, skill listing, memory files) as the last breakdown or the
  // transcript's request shape measured them; message categories stay 0 here
  fixed?: Parts
  // each main-loop turn's prompt, first 200 characters (≤ 300 kept)
  prompts: Array<{ turn: number; at: number; text: string }>
  title?: string
  cwd?: string
  // transcript rows already merged by the backfill (last request id), so a re-run adds only new ones
  backfilledThrough?: string
  updatedAt: number
}

export const LIMITS = {
  steps: 1500,
  events: 400,
  spans: 3000,
  fileOps: 600,
  commands: 400,
  // items a browser category shows per page
  page: 40,
  dnaPage: 60,
  // text shown when an item is expanded
  expandChars: 8000,
  // previews
  previewChars: 120,
} as const

// $.state refuses a value over 4,194,304 characters of JSON; a ledger is kept well under it
export const LEDGER_MAX_CHARS = 3_200_000
const TRIM_ORDER = ['commands', 'fileOps', 'spans', 'events', 'steps'] as const

// The ledger cut to fit LEDGER_MAX_CHARS: the oldest commands, file ops, spans and events go first,
// steps last (each counted in droppedSteps); totals are kept whole
export function fitLedger(ledger: Ledger, max: number = LEDGER_MAX_CHARS): Ledger {
  let size = JSON.stringify(ledger).length
  if (size <= max) return ledger
  const out: Ledger = { ...ledger }
  while (size > max) {
    const key = TRIM_ORDER.find(k => out[k].length > 0)
    if (key === undefined) break
    const list = out[key] as unknown[]
    const cut = Math.max(1, Math.floor(list.length / 4))
    out[key] = list.slice(cut) as never
    if (key === 'steps') out.droppedSteps += cut
    size = JSON.stringify(out).length
  }
  return out
}

export function emptyParts(): Parts {
  return { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0 }
}

export function emptyLedger(sessionId: string, startedAt: number): Ledger {
  return {
    v: 1,
    sessionId,
    startedAt,
    turns: 0,
    steps: [],
    droppedSteps: 0,
    events: [],
    spans: [],
    toolTally: {},
    skillLoads: [],
    humanInputs: 0,
    answers: 0,
    fileOps: [],
    commands: [],
    agents: {},
    totals: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 },
    prompts: [],
    updatedAt: startedAt,
  }
}

// ---------------------------------------------------------------------------------------------
// Live composition: what the next request is made of, recomputed at turn end and on demand

export type ItemSource = 'builtin' | 'mcp' | 'plugin' | 'deferred'

export type Item = {
  // stable within one snapshot: `${cat}:${n}`
  id: string
  cat: Cat
  // short tag: section id, tool name, `system-reminder`, `CLAUDE.md`, attachment type, ...
  tag: string
  // one line
  preview: string
  tokens: number
  // full text for expansion, already cut to LIMITS.expandChars (with a note when cut)
  body?: string
  // how to draw the body: Markdown, Code with a language, or plain
  bodyKind?: 'markdown' | 'code' | 'text'
  bodyLang?: string
  // assistant items: what the message holds
  kinds?: Array<'thinking' | 'tool' | 'answer'>
  // tool results
  isError?: boolean
  lines?: number
  // tools
  source?: ItemSource
  server?: string
  // where in the message list it sits (DNA order), 1-based; absent for system/tools
  pos?: number
  // the main-loop turn it arrived in, when known
  turn?: number
}

export type Composition = {
  at: number
  model: string
  // the model's window and the compaction window the breakdown measures against
  window: number
  compactWindow: number
  autoCompactThreshold?: number
  isAutoCompactEnabled: boolean
  // the actual input side of the last response (status line), when known
  actual?: number
  // anchored category totals: they add up to `used`
  parts: Parts
  used: number
  // estimated, before anchoring
  estimated: Parts
  // per category, in display order; long lists are cut to their largest/newest entries
  items: Record<Cat, Item[]>
  // counts before any cut
  counts: Record<Cat, number>
  // deferred tools (not counted), names only
  deferred: Array<{ name: string; tokens: number; source: ItemSource; server?: string }>
  // how it was counted
  detail: 'summary' | 'full'
  costUsd?: number
}

// ---------------------------------------------------------------------------------------------
// UI state

export type Tab = 'overview' | 'browser' | 'events' | 'files' | 'commands' | 'fleet' | 'insights'
export const TABS: readonly Tab[] = ['overview', 'browser', 'events', 'files', 'commands', 'fleet', 'insights']
export const TAB_LABEL: Record<Tab, string> = {
  overview: '概览',
  browser: '浏览器',
  events: '事件',
  files: '文件',
  commands: '命令',
  fleet: '编队',
  insights: '洞察',
}

export type Section = 'stats' | 'tokens' | 'timing' | 'current' | 'trend' | 'about'

export type UiState = {
  tab: Tab
  collapsed: Section[]
  // trend
  grain: 'step' | 'turn'
  mode: 'total' | 'delta'
  curve: boolean
  // the step the trend and the browser look at; null = live (next request)
  selected: string | null
  // trend page: how many bars back from the newest the window ends (0 = newest)
  trendOffset: number
  // browser
  baseline: 'step' | 'turn'
  view: 'cats' | 'dna'
  open: Cat[]
  expanded: string[]
  pages: Partial<Record<Cat, number>>
  dnaPage: number
  toolSort: 'size' | 'name'
  query: Partial<Record<Cat, string>>
  assistantKinds: Array<'thinking' | 'tool' | 'answer'>
  rawResults: string[]
  // events
  eventKinds: EventKind[]
  // files
  fileOps: FileOpKind[]
  fileQuery: string
  fileSort: 'count' | 'lines' | 'latest' | 'path'
  fileOpen: string[]
  // commands
  cmdFilter: 'all' | 'failed' | 'slow' | 'background'
  cmdSort: 'latest' | 'slowest'
  cmdQuery: string
  cmdOpen: string[]
  cmdProgram: string
  // insights
  range: 'today' | '7d' | '30d' | 'all'
  insightSort: 'recent' | 'tokens' | 'context'
  insightQuery: string
  // whether the pane was opened this session (live composition is kept fresh only then)
  opened: boolean
}

export function defaultUi(grain: 'step' | 'turn' = 'step'): UiState {
  return {
    tab: 'overview',
    collapsed: [],
    grain,
    mode: 'total',
    curve: false,
    selected: null,
    trendOffset: 0,
    baseline: 'step',
    view: 'cats',
    open: [],
    expanded: [],
    pages: {},
    dnaPage: 0,
    toolSort: 'size',
    query: {},
    assistantKinds: [],
    rawResults: [],
    eventKinds: [],
    fileOps: [],
    fileQuery: '',
    fileSort: 'latest',
    fileOpen: [],
    cmdFilter: 'all',
    cmdSort: 'latest',
    cmdQuery: '',
    cmdOpen: [],
    cmdProgram: '',
    range: '7d',
    insightSort: 'recent',
    insightQuery: '',
    opened: false,
  }
}

// ---------------------------------------------------------------------------------------------
// Cross-session insights ($.store key INSIGHTS_KEY)

export const INSIGHTS_KEY = 'insights:v1'
export const INSIGHTS_MAX = 300

export type DayUsage = { tokens: number; steps: number; activeMs: number }

export type SessionSummary = {
  sessionId: string
  title: string
  cwd: string
  entrypoint?: string
  firstAt: number
  lastAt: number
  turns: number
  steps: number
  toolCalls: number
  activeMs: number
  totals: Totals
  costUsd?: number
  // latest context size and its composition
  context: number
  window: number
  parts: Parts
  // billed tokens per local day, `YYYY-MM-DD`
  days: Record<string, DayUsage>
}

export type Insights = { v: 1; sessions: SessionSummary[]; updatedAt: number }

// ---------------------------------------------------------------------------------------------
// Options (plugin.json userConfig)

export type Options = {
  autoOpen: 'off' | 'desktop'
  breakdown: 'summary' | 'full'
  trendDefault: 'step' | 'turn'
  insights: 'on' | 'off'
}
