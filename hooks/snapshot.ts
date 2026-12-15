// The live composition (SPEC §2/§4): what the next request is made of, by category and by item.
// Built from the context breakdown, the API messages, the composed system prompt and the tool
// list. Every source may fail or answer an odd shape: each is read on its own and the rest stands.

import { atom, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { CATS, LIMITS, emptyParts } from './schema'
import type { Cat, Composition, Item, ItemSource, Parts } from './schema'
import type { CcComposition, CcStatus } from '../types'
import {
  MESSAGE_CATS,
  anchorParts,
  blockTokens,
  classifyText,
  commandName,
  compositionFromBreakdown,
  estimateTokens,
  linesOf,
  machineTag,
  sumParts,
  toolResultText,
} from './model'
import type { BlockLike } from './model'
import { seedFromComposition } from './recorder'

const liveAtom = atom({ plugin: 'cc-context', key: 'live' } as const, null as CcComposition | null, { shape: 'live-1' })
const statusAtom = atom({ plugin: 'cc-context', key: 'status' } as const, { busy: null, note: null, error: null, at: 0 } as CcStatus)

// A tool schema as the backfill reads it from the transcript's request shape
export type ToolSchema = { name: string; description: string; tokens: number; source: ItemSource }

const CAP_ITEMS = 400
const SKILL_BODY_HEAD = 'Base directory for this skill:'

// ---------------------------------------------------------------------------------------------
// Small readers

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, LIMITS.previewChars)
}

// The text for an expanded item, cut to the limit with a note saying how long it was
export function cutBody(text: string, limit: number = LIMITS.expandChars): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字）`
}

function basename(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path
}

async function attempt<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call()
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------------------------
// Messages → items

type Draft = Omit<Item, 'id'>

// A user text's short tag: its wrapper tag, a skill, a command, or none
function userTextTag(text: string, cat: Cat): string {
  if (cat === 'skill') {
    const m = /Base directory for this skill:\s*(\S+)/.exec(text)
    if (m !== null) return `技能：${basename(m[1] ?? '')}`
    const cmd = commandName(text)
    return cmd !== null ? `技能：${cmd}` : '技能'
  }
  if (cat === 'inject') {
    const tag = machineTag(text)
    if (tag === 'system-reminder' && /Contents of [^\n]*CLAUDE\.md/.test(text)) return 'CLAUDE.md'
    if (tag !== null) return tag
    return COMPACT_SUMMARY.test(text) ? '压缩摘要' : '注入'
  }
  return '用户'
}

// The preview: the text past its wrapper tag
function previewOf(text: string): string {
  const inner = text.replace(/^\s*<[a-z][a-z0-9-]*>\s*/, '')
  return oneLine(inner === '' ? text : inner)
}

type Walk = {
  turn: number
  pos: number
  // tool_use id → tool name, from assistant messages, for the results that follow
  toolNames: Map<string, string>
  drafts: Draft[]
}

// The API form drops the transcript's flags: the compaction summary is known by its opening
const COMPACT_SUMMARY = /^\s*This session is being continued from a previous conversation/

function classifyUserText(text: string): Cat | null {
  return classifyText(text, { role: 'user', isCompactSummary: COMPACT_SUMMARY.test(text) })
}

function isTypedPrompt(blocks: readonly BlockLike[]): boolean {
  return blocks.some(b => b.type === 'text' && classifyUserText(str(b.text)) === 'user')
}

function userItems(w: Walk, blocks: readonly BlockLike[]): void {
  for (const b of blocks) {
    w.pos += 1
    if (b.type === 'tool_result') w.drafts.push(toolResultItem(w, b))
    else if (b.type === 'text') {
      const text = str(b.text)
      const cat = classifyUserText(text)
      if (cat === null) continue
      w.drafts.push({ cat, tag: userTextTag(text, cat), preview: previewOf(text), tokens: blockTokens(b), body: cutBody(text), bodyKind: cat === 'user' ? 'text' : 'markdown', pos: w.pos, turn: w.turn })
    } else if (b.type === 'image' || b.type === 'document') {
      w.drafts.push({ cat: 'user', tag: b.type === 'image' ? '图片' : '文档', preview: b.type === 'image' ? '［图片］' : '［文档］', tokens: blockTokens(b), pos: w.pos, turn: w.turn })
    }
  }
}

function toolResultItem(w: Walk, b: BlockLike): Draft {
  const tool = w.toolNames.get(str(b.tool_use_id)) ?? '工具'
  const text = toolResultText(b)
  const isSkill = tool === 'Skill' || text.includes(SKILL_BODY_HEAD)
  return {
    cat: isSkill ? 'skill' : 'tool',
    tag: tool,
    preview: oneLine(text) || (list(b.content).length > 0 ? '［图片］' : '（空）'),
    tokens: blockTokens(b),
    body: cutBody(text),
    bodyKind: 'code',
    bodyLang: 'text',
    isError: b.is_error === true,
    lines: linesOf(text),
    pos: w.pos,
    turn: w.turn,
  }
}

// One assistant message is one item: its text and tool calls, with the kinds it holds
function assistantItem(w: Walk, blocks: readonly BlockLike[]): void {
  const kinds = new Set<'thinking' | 'tool' | 'answer'>()
  const parts: string[] = []
  const tools: string[] = []
  let tokens = 0
  for (const b of blocks) {
    tokens += blockTokens(b)
    if (b.type === 'thinking' || b.type === 'redacted_thinking') kinds.add('thinking')
    else if (b.type === 'text' && str(b.text).trim() !== '') {
      kinds.add('answer')
      parts.push(str(b.text))
    } else if (b.type === 'tool_use') {
      kinds.add('tool')
      const name = str(b.name)
      tools.push(name)
      w.toolNames.set(str(b.id), name)
      parts.push(`**${name}**\n\`\`\`json\n${JSON.stringify(b.input ?? {}, null, 2)}\n\`\`\``)
    }
  }
  w.pos += 1
  const said = oneLine(blocks.filter(b => b.type === 'text').map(b => str(b.text)).join(' '))
  w.drafts.push({
    cat: 'assistant',
    tag: tools.length > 0 ? tools.slice(0, 3).join(', ') : kinds.has('answer') ? '回复' : '思考',
    preview: said || tools.join(', ') || '（思考）',
    tokens,
    body: cutBody(parts.join('\n\n')),
    bodyKind: 'markdown',
    kinds: [...kinds],
    pos: w.pos,
    turn: w.turn,
  })
}

// The items of `messages({as:'api'})` in read order, with turn numbers counted from typed prompts;
// `turns` (the session's prompt count) shifts them past what a compaction left out
export function messageDrafts(messages: unknown, turns = 0): Draft[] {
  const w: Walk = { turn: 0, pos: 0, toolNames: new Map(), drafts: [] }
  for (const m of list(messages)) {
    const msg = rec(m)
    if (msg === null) continue
    const blocks = list(msg.content).map(rec).filter((b): b is BlockLike => b !== null && typeof b.type === 'string')
    if (msg.role === 'assistant') assistantItem(w, blocks)
    else {
      if (isTypedPrompt(blocks)) w.turn += 1
      userItems(w, blocks)
    }
  }
  const shift = Math.max(0, turns - w.turn)
  return shift === 0 ? w.drafts : w.drafts.map(d => (d.turn === undefined ? d : { ...d, turn: d.turn + shift }))
}

// ---------------------------------------------------------------------------------------------
// Fixed rows → items

const SECTION_LABEL: Readonly<Record<string, string>> = {
  intro: '开场',
  system: '系统',
  doing_tasks: '执行任务',
  actions: '谨慎操作',
  tools: '工具使用',
  tone: '语气风格',
  lean_body: '精简正文',
  bare: '极简',
  communication: '沟通',
  memory: '记忆',
  env: '环境',
}

function systemDrafts(composed: unknown): Draft[] {
  const sections = list(rec(composed)?.sections)
  const out: Draft[] = []
  for (const s of sections) {
    const r = rec(s)
    const text = str(r?.text)
    if (r === null || text === '') continue
    const id = str(r.id) || 'section'
    out.push({ cat: 'system', tag: SECTION_LABEL[id] ?? id, preview: oneLine(text), tokens: estimateTokens(text, 'system'), body: cutBody(text), bodyKind: 'markdown' })
  }
  return out
}

function mcpServer(name: string): string | undefined {
  const m = /^mcp__(.+?)__/.exec(name)
  return m === null ? undefined : m[1]
}

type ToolRow = { name: string; description: string; tokens: number; source: ItemSource; server?: string; isDeferred: boolean }

// The tools the model is offered: tool.list() order, sized by the transcript schema when known,
// by the breakdown's MCP rows next, else by the description; MCP rows not loaded are deferred
function toolRows(tools: unknown, schemas: readonly ToolSchema[], breakdown: Record<string, unknown> | null): ToolRow[] {
  const bySchema = new Map(schemas.map(s => [s.name, s]))
  const mcp = new Map<string, { tokens: number; server: string; isLoaded: boolean }>()
  for (const t of list(breakdown?.mcpTools)) {
    const r = rec(t)
    if (r !== null) mcp.set(str(r.name), { tokens: num(r.tokens), server: str(r.serverName), isLoaded: r.isLoaded !== false })
  }
  const rows: ToolRow[] = []
  const seen = new Set<string>()
  const add = (name: string, description: string, isMcp: boolean) => {
    if (name === '' || seen.has(name)) return
    seen.add(name)
    const schema = bySchema.get(name)
    const m = mcp.get(name)
    const server = m?.server || mcpServer(name)
    const tokens = schema?.tokens || m?.tokens || estimateTokens(JSON.stringify({ name, description }), 'tools')
    const source: ItemSource = isMcp || m !== undefined ? 'mcp' : (schema?.source ?? 'builtin')
    const isDeferred = (m !== undefined && !m.isLoaded) || schema?.source === 'deferred'
    rows.push({ name, description: description || schema?.description || '', tokens, source, ...(server ? { server } : {}), isDeferred })
  }
  for (const t of list(tools)) {
    const r = rec(t)
    if (r !== null) add(str(r.name), str(r.description), r.mcp === true)
  }
  if (rows.length === 0) for (const s of schemas) add(s.name, s.description, s.source === 'mcp')
  for (const [name, m] of mcp) if (!m.isLoaded) add(name, '', true)
  return rows
}

function toolDraft(t: ToolRow): Draft {
  const tag = t.source === 'mcp' ? `mcp:${t.server ?? ''}` : t.source === 'plugin' ? '插件' : '内置'
  return { cat: 'tools', tag: t.name, preview: oneLine(t.description) || tag, tokens: t.tokens, body: cutBody(t.description), bodyKind: 'markdown', source: t.source, ...(t.server !== undefined ? { server: t.server } : {}) }
}

function memoryDrafts(breakdown: Record<string, unknown> | null): Draft[] {
  const out: Draft[] = []
  for (const f of list(breakdown?.memoryFiles)) {
    const r = rec(f)
    const path = str(r?.path)
    if (r === null || path === '') continue
    const type = str(r.type)
    out.push({ cat: 'inject', tag: type !== '' ? `${type} · ${basename(path)}` : basename(path), preview: path, tokens: Math.round(num(r.tokens)), body: path, bodyKind: 'text' })
  }
  return out
}

function skillListingDrafts(breakdown: Record<string, unknown> | null): Draft[] {
  const out: Draft[] = []
  for (const s of list(rec(breakdown?.skills)?.skillFrontmatter)) {
    const r = rec(s)
    const name = str(r?.name)
    if (r === null || name === '') continue
    const from = str(r.pluginName) || str(r.source)
    out.push({ cat: 'skill', tag: '技能目录', preview: from !== '' ? `${name}（${from}）` : name, tokens: Math.round(num(r.tokens)) })
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Assembly

const SKILL_LISTING = /skills are available for use with the Skill tool|The following skills are available/

// The skill listing reaches the messages as a reminder: it is the skill category's listing
function relabelListing(d: Draft): Draft {
  if (d.cat !== 'inject' || d.body === undefined || !SKILL_LISTING.test(d.body)) return d
  return { ...d, cat: 'skill', tag: '技能目录' }
}

function sumByCat(drafts: readonly Draft[]): Parts {
  const out = emptyParts()
  for (const d of drafts) out[d.cat] += d.tokens
  return out
}

// Long lists keep their largest (tools) or newest (messages) entries, in their own order
function capped(drafts: readonly (Draft & { id: string })[], cat: Cat): Item[] {
  if (drafts.length <= CAP_ITEMS) return drafts.slice()
  if (cat === 'tools') {
    const keep = new Set(drafts.slice().sort((a, b) => b.tokens - a.tokens).slice(0, CAP_ITEMS))
    return drafts.filter(d => keep.has(d))
  }
  return drafts.slice(drafts.length - CAP_ITEMS)
}

function groupItems(drafts: readonly Draft[]): { items: Record<Cat, Item[]>; counts: Record<Cat, number> } {
  const byCat = Object.fromEntries(CATS.map(c => [c, [] as (Draft & { id: string })[]])) as Record<Cat, (Draft & { id: string })[]>
  for (const d of drafts) byCat[d.cat].push({ ...d, id: `${d.cat}:${byCat[d.cat].length + 1}` })
  const items = {} as Record<Cat, Item[]>
  const counts = {} as Record<Cat, number>
  for (const c of CATS) {
    items[c] = capped(byCat[c], c)
    counts[c] = byCat[c].length
  }
  return { items, counts }
}

// The message categories' weights for splitting the Messages row: what the breakdown's own rows
// (memory files, skill listing) already count is taken out of the estimate
function messageWeights(estimated: Parts, memory: number, listing: number): Parts {
  const out = emptyParts()
  for (const c of MESSAGE_CATS) out[c] = estimated[c]
  out.inject = Math.max(0, out.inject - memory)
  out.skill = Math.max(0, out.skill - listing)
  return out
}

type Sources = {
  usage: Record<string, unknown> | null
  breakdown: Record<string, unknown> | null
  messages: unknown
  composed: unknown
  tools: unknown
  model: string
  turns: number
  at: number
}

async function readSources($: EngineInterface, detail: 'summary' | 'full'): Promise<Sources> {
  const [usage, messages, composed, tools, model, turns, at] = await Promise.all([
    attempt(() => $.session.usage({ breakdown: detail })),
    attempt(() => $.session.messages({ as: 'api' })),
    attempt(() => $.prompt.compose()),
    attempt(() => $.tool.list()),
    attempt(() => $.session.model()),
    attempt(() => $.session.turns()),
    attempt(() => $.clock.now()),
  ])
  const u = rec(usage)
  return { usage: u, breakdown: rec(rec(u?.context)?.breakdown), messages, composed, tools, model: str(model), turns: num(turns), at: at ?? Date.now() }
}

export async function buildComposition(
  $: EngineInterface,
  detail: 'summary' | 'full',
  schemas: readonly ToolSchema[] = [],
): Promise<Composition> {
  const src = await readSources($, detail)
  const bd = src.breakdown
  const rows = toolRows(src.tools, schemas, bd)
  const memory = memoryDrafts(bd)
  const listing = skillListingDrafts(bd)
  const fixedItems = [...systemDrafts(src.composed), ...rows.filter(t => !t.isDeferred).map(toolDraft)]
  const messageItems = messageDrafts(src.messages, src.turns).map(relabelListing)
  // memory files and the skill listing are breakdown rows: listed as items, sized by the breakdown,
  // left out of the estimate (the messages carry their text as reminders)
  const drafts = [...fixedItems, ...memory, ...listing, ...messageItems]
  const estimated = sumByCat([...fixedItems, ...messageItems])
  const context = rec(src.usage?.context)
  const actual = num(context?.tokens) > 0 ? num(context?.tokens) : undefined
  const window = num(context?.window)
  const anchored = anchorAll(bd, estimated, sumParts(sumByCat(memory)), sumParts(sumByCat(listing)), actual, window)
  const { items, counts } = groupItems(drafts)
  const cost = num(rec(src.usage?.cost)?.usd)
  return {
    at: src.at,
    model: str(bd?.model) || src.model,
    window: anchored.window,
    compactWindow: anchored.compactWindow,
    ...(anchored.autoCompactThreshold !== undefined ? { autoCompactThreshold: anchored.autoCompactThreshold } : {}),
    isAutoCompactEnabled: anchored.isAutoCompactEnabled,
    ...(actual !== undefined ? { actual } : {}),
    parts: anchored.parts,
    used: sumParts(anchored.parts),
    estimated,
    items,
    counts,
    deferred: rows.filter(t => t.isDeferred).map(t => ({ name: t.name, tokens: t.tokens, source: t.source, ...(t.server !== undefined ? { server: t.server } : {}) })),
    detail,
    ...(cost > 0 ? { costUsd: cost } : {}),
  }
}

type Anchored = { parts: Parts; window: number; compactWindow: number; autoCompactThreshold?: number; isAutoCompactEnabled: boolean }

// With a breakdown its rows are the truth and the messages split its Messages row; without one,
// the estimate is scaled to the last response's input side when that is known
function anchorAll(bd: Record<string, unknown> | null, estimated: Parts, memory: number, listing: number, actual: number | undefined, window: number): Anchored {
  if (bd !== null) {
    const c = compositionFromBreakdown(bd, messageWeights(estimated, memory, listing), actual, window > 0 ? window : undefined)
    return { parts: c.parts, window: c.window, compactWindow: c.compactWindow, ...(c.autoCompactThreshold !== undefined ? { autoCompactThreshold: c.autoCompactThreshold } : {}), isAutoCompactEnabled: c.isAutoCompactEnabled }
  }
  const parts = anchorParts(estimated, actual ?? 0)
  return { parts, window, compactWindow: window, isAutoCompactEnabled: false }
}

// ---------------------------------------------------------------------------------------------
// The live atom

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300)
}

// Recomputes the live composition and writes it, with the status the pane shows meanwhile
export async function refreshLive(
  $: EngineInterface,
  detail: 'summary' | 'full',
  schemas: readonly ToolSchema[] = [],
): Promise<Composition | null> {
  const busy = detail === 'full' ? '正在统计（完整计数）…' : '正在统计…'
  await attempt(() => update($, statusAtom, s => ({ ...s, busy, error: null })))
  try {
    const live = await buildComposition($, detail, schemas)
    await update($, liveAtom, () => live)
    // the recorder's running estimate restarts from what was measured (it is lost on a reload)
    if (MESSAGE_CATS.some(c => live.counts[c] > 0)) {
      seedFromComposition(live.estimated, { ...emptyParts(), system: live.parts.system, tools: live.parts.tools })
    }
    const at = await attempt(() => $.clock.now())
    const items = CATS.reduce((n, c) => n + live.counts[c], 0)
    await attempt(() => update($, statusAtom, s => ({ ...s, busy: null, note: `已刷新（${items} 项）`, at: at ?? live.at })))
    return live
  } catch (err) {
    await attempt(() => update($, statusAtom, s => ({ ...s, busy: null, error: `刷新失败：${errorText(err)}` })))
    return null
  }
}
