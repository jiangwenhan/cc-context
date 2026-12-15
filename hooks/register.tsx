// cc-context's hooks module: the wiring. Live recording (recorder.ts), the live composition
// (snapshot.ts), the transcript backfill (backfill.ts / scripts/backfill.py), cross-session
// insights (insights.ts) and the pane (view/*). Every hook is written so a failure inside it can
// never break the session: chunks, tool results and appended rows always pass through unchanged.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement } from 'claude-code'

import { COMMAND, PANE_ID, PANE_TITLE, CATS, CAT_LABEL, INSIGHTS_KEY, defaultUi, emptyLedger, emptyParts } from './schema'
import type { Insights, Ledger, Options, Section, Tab, UiState } from './schema'
import type { CcComposition, CcLedger, CcStatus, CcUi } from '../types'
import { cacheHit, compositionFromBreakdown, fmtDuration, fmtPct, fmtTokens, timingBuckets } from './model'
import {
  ensureLedger,
  flush,
  hasPending,
  onAppend,
  onCompact,
  onTurnComplete,
  onTurnStart,
  recordStep,
  recordToolCall,
  resetRecorder,
  setFixedRows,
} from './recorder'
import { refreshLive } from './snapshot'
import type { ToolSchema } from './snapshot'
import { mergeLedgers, parseTranscript, toolSchemasFromTranscript } from './backfill'
import { summarize, upsertSummary } from './insights'
import { cleanTree, pxWidthOf } from './view/kit'
import type { Actions, Ctx, Els, ToggleKey } from './view/kit'
import { historyGap, renderOverview, renderTopBar } from './view/overview'
import { renderBrowser } from './view/browser'
import { renderEvents } from './view/events'
import { renderFiles } from './view/files'
import { renderCommands } from './view/commands'
import { renderFleet } from './view/fleet'
import type { FleetAgent } from './view/fleet'
import { renderInsights } from './view/insights'

const ledgerAtom = atom({ plugin: 'cc-context', key: 'ledger' } as const, emptyLedger('', 0) as CcLedger, {
  shape: 'ledger-1',
})
const liveAtom = atom({ plugin: 'cc-context', key: 'live' } as const, null as CcComposition | null, { shape: 'live-1' })
const uiAtom = atom({ plugin: 'cc-context', key: 'ui' } as const, defaultUi() as CcUi, { shape: 'ui-1' })
const statusAtom = atom({ plugin: 'cc-context', key: 'status' } as const, {
  busy: null,
  note: null,
  error: null,
  at: 0,
} as CcStatus)

// A transcript this size or smaller is read in the module; larger ones go through the python parser
const READ_LIMIT = 3_900_000
const PYTHON = '/usr/bin/python3'
const FLUSH_DELAY_MS = 1_500
const REFRESH_DELAY_MS = 1_500
const IMPORT_MAX = 60
const IMPORT_MAX_BYTES = 60_000_000

// ---------------------------------------------------------------------------------------------
// Module memory (lost on a reload, which only costs a re-read)

const mem = {
  schemas: [] as ToolSchema[],
  // the transcript found for a session id (a /clear continues under a new id)
  transcript: undefined as { sessionId: string; path: string } | undefined,
  backfilled: undefined as string | undefined,
  flushTimer: null as { cancel: () => void } | null,
  refreshTimer: null as { cancel: () => void } | null,
  backfillTimer: null as { cancel: () => void } | null,
  importing: false,
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find(one => one === value) ?? fallback
}

function optionsOf(raw: Record<string, unknown>): Options {
  return {
    autoOpen: pick(raw.autoOpen, ['off', 'desktop'], 'off'),
    breakdown: pick(raw.breakdown, ['summary', 'full'], 'summary'),
    trendDefault: pick(raw.trendDefault, ['step', 'turn'], 'step'),
    insights: pick(raw.insights, ['on', 'off'], 'on'),
  }
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300)
}

function debug($: EngineInterface, what: string, err: unknown): void {
  try {
    $.ui.log(`cc-context: ${what}: ${errorText(err)}`, { to: 'debug' })
  } catch {
    // logging is best effort
  }
}

async function setStatus($: EngineInterface, patch: Partial<CcStatus>): Promise<void> {
  try {
    const at = await $.clock.now()
    await update($, statusAtom, s => ({ ...s, ...patch, at }))
  } catch (err) {
    debug($, 'status', err)
  }
}

// ---------------------------------------------------------------------------------------------
// Flushing and refreshing

async function flushNow($: EngineInterface): Promise<void> {
  mem.flushTimer?.cancel()
  mem.flushTimer = null
  await flush($)
}

// Appends between turns (a subagent finishing, a notification) still reach the ledger
function scheduleFlush($: EngineInterface): void {
  if (mem.flushTimer !== null || !hasPending()) return
  mem.flushTimer = $.clock.after(FLUSH_DELAY_MS, () => {
    mem.flushTimer = null
    void flush($)
  })
}

async function isOpened($: EngineInterface): Promise<boolean> {
  return (await read($, uiAtom)).opened
}

function scheduleRefresh($: EngineInterface, options: Options): void {
  mem.refreshTimer?.cancel()
  mem.refreshTimer = $.clock.after(REFRESH_DELAY_MS, () => {
    mem.refreshTimer = null
    void refreshLive($, options.breakdown, mem.schemas)
  })
}

async function recordInsights($: EngineInterface, options: Options): Promise<void> {
  if (options.insights !== 'on') return
  try {
    const ledger = await read($, ledgerAtom)
    if (ledger.sessionId === '' || ledger.steps.length === 0) return
    const live = await read($, liveAtom)
    const usage = await $.session.usage()
    const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
    const summary = summarize(ledger, live, {
      title: ledger.title ?? '',
      cwd: ledger.cwd ?? (await $.session.cwd()),
      ...(entrypoint !== undefined ? { entrypoint } : {}),
      ...(usage.cost !== undefined && usage.cost.usd > 0 ? { costUsd: usage.cost.usd } : {}),
    })
    // without a live composition (the pane never opened) the window is the status line's
    const window = summary.window > 0 ? summary.window : usage.context.window
    const stored = (await $.store.get(INSIGHTS_KEY)) as Insights | undefined
    await $.store.set(INSIGHTS_KEY, upsertSummary(stored, { ...summary, window }))
  } catch (err) {
    debug($, 'insights', err)
  }
}

async function afterTurn($: EngineInterface, options: Options): Promise<void> {
  await flushNow($)
  if (await isOpened($)) {
    scheduleRefresh($, options)
    // rows a managed plugin hides from session.append still reach the transcript: re-read it
    // while the pane is in use, so the split of the newest steps matches what was sent
    scheduleBackfill($)
  }
  await recordInsights($, options)
}

const BACKFILL_DELAY_MS = 4_000

function scheduleBackfill($: EngineInterface): void {
  mem.backfillTimer?.cancel()
  mem.backfillTimer = $.clock.after(BACKFILL_DELAY_MS, () => {
    mem.backfillTimer = null
    void runBackfill($, true, true)
  })
}

// The system prompt and tool rows, measured locally (a summary breakdown sends nothing), so steps
// recorded before the pane is first opened are split right from the start
async function seedFixedRows($: EngineInterface): Promise<void> {
  try {
    await ensureLedger($)
    const usage = await $.session.usage({ breakdown: 'summary' })
    const breakdown = usage.context.breakdown
    if (breakdown === undefined) return
    const c = compositionFromBreakdown(breakdown, emptyParts(), undefined, usage.context.window)
    if (c.fixed.system + c.fixed.tools > 0) setFixedRows({ ...emptyParts(), system: c.fixed.system, tools: c.fixed.tools })
    await flushNow($)
  } catch (err) {
    debug($, 'seed fixed rows', err)
  }
}

// ---------------------------------------------------------------------------------------------
// Backfill: what the session did before this mod recorded it, from its transcript

// ~/.claude/projects/<slug>/<sessionId>.jsonl, found by listing (the slug rule loses non-ASCII paths)
async function findTranscript($: EngineInterface, sessionId: string): Promise<string | undefined> {
  if (mem.transcript?.sessionId === sessionId) return mem.transcript.path
  if (mem.transcript !== undefined) {
    // another session's: its tool schemas are not this one's
    mem.transcript = undefined
    mem.schemas = []
  }
  const home = await $.env.get('HOME')
  if (home === undefined || sessionId === '') return undefined
  const root = `${home}/.claude/projects`
  const name = `${sessionId}.jsonl`
  for (const dir of await $.fs.list(root)) {
    if (dir.kind !== 'dir') continue
    const path = `${root}/${dir.name}/${name}`
    if (await $.fs.exists(path)) {
      mem.transcript = { sessionId, path }
      return path
    }
  }
  return undefined
}

async function runPython($: EngineInterface, args: readonly string[], timeoutMs: number): Promise<string> {
  const script = `${$.plugin.root}/scripts/backfill.py`
  const ran = await $.process.run([PYTHON, '-I', script, ...args], { timeoutMs })
  if (ran.exitCode !== 0) throw new Error(`backfill.py 退出码 ${ran.exitCode}：${ran.stderr.slice(0, 200)}`)
  return ran.stdout
}

async function parseLarge($: EngineInterface, path: string): Promise<{ ledger: Ledger; schemas: ToolSchema[] }> {
  const ledger = JSON.parse(await runPython($, [path], 120_000)) as Ledger
  let schemas: ToolSchema[] = []
  try {
    schemas = JSON.parse(await runPython($, [path, '--schemas'], 60_000)) as ToolSchema[]
  } catch (err) {
    debug($, 'tool schemas', err)
  }
  return { ledger, schemas }
}

async function runBackfill($: EngineInterface, isForced: boolean, isQuiet = false): Promise<void> {
  const sessionId = await $.session.id()
  if (!isForced && mem.backfilled === sessionId) return
  mem.backfilled = sessionId
  if (!isQuiet) await setStatus($, { busy: '正在从会话记录补全历史…', error: null })
  try {
    await flushNow($)
    const path = await findTranscript($, sessionId)
    if (path === undefined) {
      if (!isQuiet) await setStatus($, { busy: null, note: '没找到本会话的记录文件，只显示打开面板后的数据' })
      return
    }
    const cwd = await $.session.cwd()
    const stat = await $.fs.stat(path)
    let parsed: { ledger: Ledger; schemas: ToolSchema[] }
    if (stat.size <= READ_LIMIT) {
      const text = await $.fs.read(path)
      parsed = { ledger: parseTranscript(text, { sessionId, cwd }), schemas: toolSchemasFromTranscript(text) }
    } else {
      parsed = await parseLarge($, path)
    }
    if (parsed.schemas.length > 0) mem.schemas = parsed.schemas
    await ensureLedger($)
    const back: Ledger = { ...parsed.ledger, sessionId, cwd: parsed.ledger.cwd ?? cwd }
    // merged against the ledger as it stands at write time: steps recorded while parsing stay
    const merged = await update($, ledgerAtom, l => mergeLedgers(l as Ledger, back) as CcLedger)
    if (!isQuiet) await setStatus($, { busy: null, note: `已从会话记录补全 ${merged.steps.length} 步` })
  } catch (err) {
    debug($, 'backfill', err)
    await setStatus($, { busy: null, error: `补全历史失败：${errorText(err)}` })
  }
}

// ---------------------------------------------------------------------------------------------
// Insights import: summaries of earlier sessions, newest transcripts first

async function importHistory($: EngineInterface): Promise<void> {
  if (mem.importing) return
  mem.importing = true
  try {
    const home = await $.env.get('HOME')
    if (home === undefined) throw new Error('读不到 HOME')
    const root = `${home}/.claude/projects`
    const files: Array<{ path: string; mtimeMs: number; size: number }> = []
    for (const dir of await $.fs.list(root)) {
      if (dir.kind !== 'dir') continue
      for (const f of await $.fs.list(`${root}/${dir.name}`)) {
        if (f.kind === 'file' && f.name.endsWith('.jsonl') && f.size > 0 && f.size <= IMPORT_MAX_BYTES) {
          files.push({ path: `${root}/${dir.name}/${f.name}`, mtimeMs: f.mtimeMs, size: f.size })
        }
      }
    }
    const newest = files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, IMPORT_MAX)
    let insights = (await $.store.get(INSIGHTS_KEY)) as Insights | undefined
    let done = 0
    for (const file of newest) {
      await setStatus($, { busy: `正在导入历史会话 ${done + 1}/${newest.length}…`, error: null })
      try {
        const summary = JSON.parse(await runPython($, [file.path, '--summary'], 60_000))
        if (summary !== null && typeof summary === 'object' && (summary as { steps?: number }).steps) {
          insights = upsertSummary(insights, summary)
        }
      } catch (err) {
        debug($, `import ${file.path}`, err)
      }
      done += 1
    }
    if (insights !== undefined) await $.store.set(INSIGHTS_KEY, insights)
    await setStatus($, { busy: null, note: `已导入 ${done} 个历史会话` })
  } catch (err) {
    await setStatus($, { busy: null, error: `导入失败：${errorText(err)}` })
  } finally {
    mem.importing = false
  }
}

// ---------------------------------------------------------------------------------------------
// The pane and the command

async function openPane($: EngineInterface, options: Options, detail: 'summary' | 'full'): Promise<boolean> {
  await ensureLedger($)
  await update($, uiAtom, ui => ({ ...ui, opened: true }))
  const placed = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
  void (async () => {
    await runBackfill($, false)
    await refreshLive($, detail, mem.schemas)
  })()
  return placed.isPlaced
}

async function statusText($: EngineInterface, options: Options): Promise<string> {
  await flushNow($)
  let live = await read($, liveAtom)
  if (live === null) live = await refreshLive($, options.breakdown, mem.schemas)
  const ledger = await read($, ledgerAtom)
  const lines = ['**上下文概况**']
  if (live !== null) {
    const pct = live.window > 0 ? fmtPct(live.used / live.window, 1) : '—'
    lines.push(`- 当前上下文：${fmtTokens(live.used)} / ${fmtTokens(live.window)}（${pct}），模型 ${live.model}`)
    const top = CATS.map(c => ({ c, n: live.parts[c] }))
      .filter(x => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, 4)
      .map(x => `${CAT_LABEL[x.c]} ${fmtTokens(x.n, true)}`)
    if (top.length > 0) lines.push(`- 占比最大：${top.join('，')}`)
  }
  if (ledger.steps.length > 0) {
    const t = ledger.totals
    const timing = timingBuckets(ledger.steps, ledger.spans)
    lines.push(`- 已记录：${ledger.turns} 轮，${ledger.steps.length + ledger.droppedSteps} 步，活跃 ${fmtDuration(timing.activeMs)}`)
    lines.push(`- 缓存命中：${fmtPct(cacheHit(t), 2, true)}，输出 ${fmtTokens(t.output)} token`)
  } else {
    lines.push('- 还没有记录到模型请求；输入 /ctx 打开面板会先从会话记录补全历史')
  }
  lines.push('', '输入 /ctx 打开面板查看完整内容。')
  return lines.join('\n')
}

async function runCommand($: EngineInterface, options: Options, args: string): Promise<string> {
  const arg = args.trim()
  if (arg === 'status') return statusText($, options)
  if (arg === 'close') {
    await $.ui.close({ id: PANE_ID })
    await update($, uiAtom, ui => ({ ...ui, opened: false }))
    return '已关闭上下文面板'
  }
  const detail = arg === 'full' ? 'full' : options.breakdown
  const isPlaced = await openPane($, options, detail)
  if (!isPlaced) return '上下文面板已就绪，但当前界面没有可以放面板的位置；可以用 /ctx status 查看文字摘要'
  return detail === 'full' ? '已打开上下文面板（完整计数中，会发 token 计数请求）' : '已打开上下文面板'
}

// Handlers the views call: each writes the ui atom (or starts work), never captures stale values
function patchUi($: EngineInterface, patch: Partial<UiState>): void {
  void update($, uiAtom, ui => ({ ...ui, ...patch }) as CcUi)
}

function toggleIn($: EngineInterface, key: ToggleKey, value: string): void {
  void update($, uiAtom, ui => {
    const list = ui[key] as readonly string[]
    const next = list.includes(value) ? list.filter(v => v !== value) : [...list, value]
    return { ...ui, [key]: next } as CcUi
  })
}

function toggleSection($: EngineInterface, s: Section): void {
  void update($, uiAtom, ui => ({
    ...ui,
    collapsed: ui.collapsed.includes(s) ? ui.collapsed.filter(x => x !== s) : [...ui.collapsed, s],
  }))
}

function setTab($: EngineInterface, tab: Tab): void {
  void update($, uiAtom, ui => ({ ...ui, tab }))
}

function selectStep($: EngineInterface, id: string | null): void {
  void update($, uiAtom, ui => ({ ...ui, selected: id, expanded: [], pages: {} }))
}

function refreshFromPane($: EngineInterface, options: Options): void {
  void (async () => {
    await flushNow($)
    await refreshLive($, options.breakdown, mem.schemas)
  })()
}

function viewAgent($: EngineInterface, agentId: string): void {
  void $.ui.view({ agentId })
}

function actionsOf($: EngineInterface, options: Options): Actions {
  return {
    setTab: tab => setTab($, tab),
    toggleSection: s => toggleSection($, s),
    patchUi: patch => patchUi($, patch),
    toggleIn: (key, value) => toggleIn($, key, value),
    selectStep: id => selectStep($, id),
    refresh: () => refreshFromPane($, options),
    backfill: () => void runBackfill($, true),
    importHistory: () => void importHistory($),
    viewAgent: agentId => viewAgent($, agentId),
  }
}

async function fleetAgents($: EngineInterface): Promise<FleetAgent[]> {
  try {
    return (await $.agent.list()).map(a => ({
      id: a.id,
      description: a.description,
      type: a.type,
      status: a.status,
      ...(a.parentId !== undefined ? { parentId: a.parentId } : {}),
      ...(a.name !== undefined ? { name: a.name } : {}),
    }))
  } catch {
    return []
  }
}

async function renderTab($: EngineInterface, ctx: Ctx, ui: UiState, ledger: Ledger, live: CcComposition | null): Promise<RenderElement> {
  switch (ui.tab) {
    case 'browser':
      return renderBrowser(ctx, ledger, live, ui)
    case 'events':
      return renderEvents(ctx, ledger, ui)
    case 'files':
      return renderFiles(ctx, ledger, ui)
    case 'commands':
      return renderCommands(ctx, ledger, ui)
    case 'fleet':
      return renderFleet(ctx, ledger, await fleetAgents($), live)
    case 'insights':
      return renderInsights(ctx, ((await $.store.get(INSIGHTS_KEY)) as Insights | undefined) ?? null, ui)
    default:
      return renderOverview(ctx, ledger, live, ui)
  }
}

// ---------------------------------------------------------------------------------------------
// register

export const register: Register = (on, rawOptions) => {
  const options = optionsOf(rawOptions)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    try {
      await $.command.register({
        name: COMMAND,
        description: '上下文面板：统计、组成、耗时、趋势、浏览器；status 文字摘要，full 完整计数，close 关闭',
        argumentHint: '[status|full|close]',
      })
      if (options.trendDefault === 'turn') await update($, uiAtom, ui => (ui.opened ? ui : { ...ui, grain: 'turn' as const }))
      void seedFixedRows($)
      if (options.autoOpen === 'desktop') {
        const surfaces = await $.session.surfaces()
        const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
        if (surfaces.includes('desktop') || (entrypoint?.startsWith('claude-desktop') ?? false)) {
          await openPane($, options, options.breakdown)
        }
      }
    } catch (err) {
      debug($, 'session.start', err)
    }
    return started
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    try {
      return { text: await runCommand($, options, e.args) }
    } catch (err) {
      debug($, 'command', err)
      return { text: `cc-context 出错：${errorText(err)}` }
    }
  }).catch(() => ({ text: 'cc-context 出错了，详情见调试日志' }))

  // Closing the pane (its close mark, Escape, /ctx close) stops the per-turn refresh and re-read
  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE_ID) {
      try {
        await update($, uiAtom, ui => ({ ...ui, opened: false }))
      } catch (err) {
        debug($, 'ui.close', err)
      }
    }
    return closed
  })

  // A /clear: what was recorded goes to the old session's ledger, then the next one starts afresh
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      try {
        await flushNow($)
        resetRecorder()
        mem.transcript = undefined
        mem.backfilled = undefined
        mem.schemas = []
        mem.backfillTimer?.cancel()
        mem.refreshTimer?.cancel()
      } catch (err) {
        debug($, 'session.end', err)
      }
    }
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    onTurnStart($, e)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    return yield* recordStep($, e, next)
  })

  // Observers, not guards: a failure replays what next settled to, or runs it once
  on('tool.call', ($, e, next) => recordToolCall($, e, next)).catch(($, e, next) => next(e))

  on('session.append', ($, e, next) => {
    onAppend($, e)
    try {
      scheduleFlush($)
    } catch {
      // a timer that cannot start only delays the write to the next turn
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    onCompact($, e, result)
    return result
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    try {
      onTurnComplete($, e)
      if (e.agentId === undefined) await afterTurn($, options)
      else scheduleFlush($)
    } catch (err) {
      debug($, 'turn.complete', err)
    }
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    const table = $.ui.resolve(e)
    const els: Els = {
      Box: table.Box,
      Text: table.Text,
      Button: table.Button,
      Code: table.Code,
      Markdown: table.Markdown,
      Link: table.Link,
      ...('Svg' in table && table.Svg !== undefined ? { Svg: table.Svg } : {}),
      ...('Input' in table && table.Input !== undefined ? { Input: table.Input } : {}),
      ...('Select' in table && table.Select !== undefined ? { Select: table.Select } : {}),
    }
    const columns = Math.max(24, e.props.bodyColumns)
    const ctx: Ctx = { els, columns, pxWidth: pxWidthOf(columns), now: await $.clock.now(), act: actionsOf($, options) }
    const ui = (await read($, uiAtom)) as UiState
    const ledger = (await read($, ledgerAtom)) as Ledger
    const live = await read($, liveAtom)
    const status = await read($, statusAtom)
    const { Box } = els
    const tree = (
      <Box flexDirection="column" rowGap={els.Svg !== undefined ? 1 : 0}>
        {renderTopBar(ctx, ui, status, Math.max(ledger.updatedAt, live?.at ?? 0), historyGap(ledger))}
        {await renderTab($, ctx, ui, ledger, live)}
      </Box>
    )

    return cleanTree(tree)
  })
}
