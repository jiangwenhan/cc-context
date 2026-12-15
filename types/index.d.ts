// The $.state contract of cc-context: one value per key, the session's.
// Self-contained (no imports): the shapes mirror hooks/schema.ts, which is the source of truth;
// a change there is made here too.

export type CcCat = 'system' | 'tools' | 'user' | 'inject' | 'skill' | 'assistant' | 'tool'
export type CcParts = Record<CcCat, number>

export type CcStep = {
  id: string
  turn: number
  step: number
  at: number
  model: string
  effort?: string
  parts: CcParts
  prompt: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinkingTokens?: number
  ttftMs?: number
  thinkMs?: number
  textMs?: number
  argsMs?: number
  durationMs?: number
  tools: string[]
  answerPreview?: string
  stopReason?: string
  answerChars?: number
  argsChars?: number
  inputs?: string[]
  source: 'live' | 'backfill'
}

export type CcEvent = {
  kind: 'inject' | 'compact' | 'prune' | 'switch' | 'mode'
  at: number
  turn: number
  step: number
  label: string
  detail?: string
  tokens: number
}

export type CcSpan = { kind: 'ttft' | 'think' | 'text' | 'args' | 'tool' | 'other'; start: number; end: number; step: number }

export type CcFileOp = {
  at: number
  step: number
  path: string
  op: 'read' | 'write' | 'edit' | 'search' | 'image'
  added?: number
  removed?: number
  hits?: number
  tool: string
  toolUseId: string
  isError?: boolean
}

export type CcCommand = {
  at: number
  step: number
  toolUseId: string
  command: string
  description?: string
  program: string
  durationMs?: number
  status: 'running' | 'ok' | 'failed' | 'background' | 'denied'
  exitCode?: number
  outputPreview?: string
}

export type CcAgent = {
  id: string
  type: string
  description: string
  status: string
  parentId?: string
  steps: number
  prompt: number
  output: number
  lastPrompt: number
  startedAt?: number
  endedAt?: number
}

export type CcTotals = { input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number }

export type CcLedger = {
  v: 1
  sessionId: string
  startedAt: number
  turns: number
  steps: CcStep[]
  droppedSteps: number
  events: CcEvent[]
  spans: CcSpan[]
  toolTally: Record<string, number>
  skillLoads: string[]
  humanInputs: number
  answers: number
  fileOps: CcFileOp[]
  commands: CcCommand[]
  agents: Record<string, CcAgent>
  totals: CcTotals
  fixed?: CcParts
  prompts: Array<{ turn: number; at: number; text: string }>
  title?: string
  cwd?: string
  backfilledThrough?: string
  updatedAt: number
}

export type CcItem = {
  id: string
  cat: CcCat
  tag: string
  preview: string
  tokens: number
  body?: string
  bodyKind?: 'markdown' | 'code' | 'text'
  bodyLang?: string
  kinds?: Array<'thinking' | 'tool' | 'answer'>
  isError?: boolean
  lines?: number
  source?: 'builtin' | 'mcp' | 'plugin' | 'deferred'
  server?: string
  pos?: number
  turn?: number
}

export type CcComposition = {
  at: number
  model: string
  window: number
  compactWindow: number
  autoCompactThreshold?: number
  isAutoCompactEnabled: boolean
  actual?: number
  parts: CcParts
  used: number
  estimated: CcParts
  items: Record<CcCat, CcItem[]>
  counts: Record<CcCat, number>
  deferred: Array<{ name: string; tokens: number; source: 'builtin' | 'mcp' | 'plugin' | 'deferred'; server?: string }>
  detail: 'summary' | 'full'
  costUsd?: number
}

export type CcUi = {
  tab: 'overview' | 'browser' | 'events' | 'files' | 'commands' | 'fleet' | 'insights'
  collapsed: Array<'stats' | 'tokens' | 'timing' | 'current' | 'trend' | 'about'>
  grain: 'step' | 'turn'
  mode: 'total' | 'delta'
  curve: boolean
  selected: string | null
  trendOffset: number
  baseline: 'step' | 'turn'
  view: 'cats' | 'dna'
  open: CcCat[]
  expanded: string[]
  pages: Partial<Record<CcCat, number>>
  dnaPage: number
  toolSort: 'size' | 'name'
  query: Partial<Record<CcCat, string>>
  assistantKinds: Array<'thinking' | 'tool' | 'answer'>
  rawResults: string[]
  eventKinds: Array<'inject' | 'compact' | 'prune' | 'switch' | 'mode'>
  fileOps: Array<'read' | 'write' | 'edit' | 'search' | 'image'>
  fileQuery: string
  fileSort: 'count' | 'lines' | 'latest' | 'path'
  fileOpen: string[]
  cmdFilter: 'all' | 'failed' | 'slow' | 'background'
  cmdSort: 'latest' | 'slowest'
  cmdQuery: string
  cmdOpen: string[]
  cmdProgram: string
  range: 'today' | '7d' | '30d' | 'all'
  insightSort: 'recent' | 'tokens' | 'context'
  insightQuery: string
  opened: boolean
}

// Status of the background work the pane shows (backfill, refresh)
export type CcStatus = { busy: string | null; note: string | null; error: string | null; at: number }

declare module 'claude-code' {
  interface PluginState {
    'cc-context': {
      ledger: Shaped<CcLedger>
      live: Shaped<CcComposition | null>
      ui: Shaped<CcUi>
      status: CcStatus
    }
  }
}
