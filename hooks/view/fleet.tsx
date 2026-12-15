// 编队 tab (Fleet): the main agent and every subagent of the session as cards, subagents as a
// tree by parentId, each with a 查看对话 button. Pure: no `$`, types only from 'claude-code'.

import type { RenderElement } from 'claude-code'

import type { AgentRecord, Composition, Ledger } from '../schema'
import { fmtDuration, fmtPct, fmtTokens } from '../model'
import { column, hint, isGraphical, row, section } from './kit'
import type { Ctx } from './kit'

// What the fleet needs of `$.agent.list()`'s AgentInfo (an AgentInfo[] passes as it is)
export type FleetAgent = { id: string; description: string; type: string; status: string; parentId?: string; name?: string }

const FLEET_MAX = 40
const INDENT_MAX = 6

export const STATUS_LABEL: Record<string, string> = {
  pending: '排队',
  running: '运行中',
  waiting: '等待中',
  idle: '空闲',
  completed: '已完成',
  failed: '失败',
  killed: '已终止',
}
const STATUS_COLOR: Record<string, string> = {
  pending: 'inactive',
  running: 'warning',
  waiting: 'suggestion',
  idle: 'inactive',
  completed: 'success',
  failed: 'error',
  killed: 'error',
}

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? (status || '未知')
}

// One subagent as the fleet shows it: what the session lists now merged with what the ledger
// recorded (counters, times); `isListed` = the session can still show its transcript
export type FleetMember = {
  id: string
  name?: string
  type: string
  description: string
  status: string
  parentId?: string
  isListed: boolean
  record?: AgentRecord
  depth: number
}

export function fleetMembers(agents: readonly FleetAgent[], recorded: Readonly<Record<string, AgentRecord>>): FleetMember[] {
  const byId = new Map<string, Omit<FleetMember, 'depth'>>()
  for (const r of Object.values(recorded)) {
    byId.set(r.id, { id: r.id, type: r.type, description: r.description, status: r.status, ...parentOf(r.parentId), isListed: false, record: r })
  }
  for (const a of agents) {
    const record = recorded[a.id]
    byId.set(a.id, {
      id: a.id,
      ...(a.name !== undefined ? { name: a.name } : {}),
      type: a.type || record?.type || '',
      description: a.description || record?.description || '',
      status: a.status,
      ...parentOf(a.parentId ?? record?.parentId),
      isListed: true,
      ...(record !== undefined ? { record } : {}),
    })
  }
  return treeOrder([...byId.values()])
}

function parentOf(parentId: string | undefined): { parentId?: string } {
  return parentId === undefined || parentId === '' ? {} : { parentId }
}

// Depth-first from the roots (no parent, or a parent the fleet does not hold), each level oldest
// first; a cycle is broken where it closes
function treeOrder(members: ReadonlyArray<Omit<FleetMember, 'depth'>>): FleetMember[] {
  const ids = new Set(members.map(m => m.id))
  const children = new Map<string, Array<Omit<FleetMember, 'depth'>>>()
  const roots: Array<Omit<FleetMember, 'depth'>> = []
  for (const m of members) {
    const parent = m.parentId
    if (parent === undefined || !ids.has(parent) || parent === m.id) roots.push(m)
    else children.set(parent, [...(children.get(parent) ?? []), m])
  }
  const out: FleetMember[] = []
  const seen = new Set<string>()
  const visit = (m: Omit<FleetMember, 'depth'>, depth: number) => {
    if (seen.has(m.id)) return
    seen.add(m.id)
    out.push({ ...m, depth })
    for (const c of byStart(children.get(m.id) ?? [])) visit(c, depth + 1)
  }
  for (const r of byStart(roots)) visit(r, 0)
  for (const m of members) visit(m, 0)
  return out
}

function byStart<T extends { record?: AgentRecord }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => (a.record?.startedAt ?? Infinity) - (b.record?.startedAt ?? Infinity))
}

function durationOf(r: AgentRecord | undefined, status: string, now: number): number | undefined {
  if (r?.startedAt === undefined) return undefined
  const end = r.endedAt ?? (status === 'running' || status === 'waiting' ? now : undefined)
  return end === undefined ? undefined : Math.max(0, end - r.startedAt)
}

// An agent: its rows indented by depth, a rule under it instead of a frame around it
function card(ctx: Ctx, children: RenderElement[], indent = 0): RenderElement {
  const { Box } = ctx.els
  return (
    <Box marginLeft={indent * 2} flexDirection="column" paddingY={isGraphical(ctx) ? 1 : 0}>
      {children}
    </Box>
  )
}

function mainCard(ctx: Ctx, ledger: Ledger, live: Composition | null, members: readonly FleetMember[]): RenderElement {
  const { Text } = ctx.els
  const last = ledger.steps[ledger.steps.length - 1]
  const model = live?.model || last?.model || '—'
  const used = live?.used ?? last?.prompt ?? 0
  const window = live?.window ?? 0
  const steps = ledger.steps.length + ledger.droppedSteps
  const share = window > 0 ? ` · ${fmtPct(used / window)} 窗口` : ''
  const subTokens = members.reduce((a, m) => a + (m.record?.prompt ?? 0) + (m.record?.output ?? 0), 0)
  return card(ctx, [
    row(ctx, [<Text color="success">●</Text>, <Text weight="semibold">主 Agent</Text>, <Text color="inactive">当前会话</Text>]),
    <Text size="footnote" color="inactive" wrap="wrap">{`${model} · ${steps} 步 · ${ledger.turns} 轮`}</Text>,
    <Text size="footnote" color="inactive" tabular>{`上下文 ${fmtTokens(used)}${window > 0 ? ` / ${fmtTokens(window)}` : ''}${share}`}</Text>,
    members.length === 0 ? hint(ctx, '没有子 Agent') : hint(ctx, `子 Agent × ${members.length} · 合计 ${fmtTokens(subTokens)} tokens`),
  ])
}

function memberCard(ctx: Ctx, m: FleetMember, now: number): RenderElement {
  const { Button, Text } = ctx.els
  const r = m.record
  const status = m.status || r?.status || ''
  const duration = durationOf(r, status, now)
  const figures = r === undefined ? null : `${r.steps} 步 · 输入 ${fmtTokens(r.prompt)} · 输出 ${fmtTokens(r.output)}${r.lastPrompt > 0 ? ` · 上下文 ${fmtTokens(r.lastPrompt)}` : ''}`
  const heading = [m.name, m.type].filter(v => v !== undefined && v !== '').join(' · ') || m.id.slice(0, 12)
  return card(
    ctx,
    [
      row(ctx, [
        <Text color={STATUS_COLOR[status] ?? 'inactive'}>●</Text>,
        <Text weight="semibold">{heading}</Text>,
        <Text color="inactive" size="footnote">{statusLabel(status) + (duration === undefined ? '' : ` · ${fmtDuration(duration)}`)}</Text>,
      ]),
      m.description === '' ? null : <Text wrap="wrap">{m.description}</Text>,
      figures === null ? null : <Text color="inactive" size="footnote" tabular>{figures}</Text>,
      m.isListed ? (
        // in a row, so the button keeps its own width instead of stretching across the column
        row(ctx, [<Button key={`fleet:view:${m.id}`} label="查看对话 ›" plain onPress={() => ctx.act.viewAgent(m.id)} />])
      ) : (
        hint(ctx, '会话已不再列出此 Agent，仅显示记录')
      ),
    ].filter((c): c is RenderElement => c !== null),
    Math.min(m.depth, INDENT_MAX) + 1,
  )
}

export function renderFleet(ctx: Ctx, ledger: Ledger, agents: readonly FleetAgent[], live: Composition | null): RenderElement {
  const members = fleetMembers(agents, ledger.agents)
  const shown = members.slice(0, FLEET_MAX)
  const more = members.length - shown.length
  const running = members.filter(m => m.status === 'running').length
  const right = members.length === 0 ? null : hint(ctx, `${members.length} 个子 Agent${running > 0 ? ` · ${running} 个运行中` : ''}`)

  return section(ctx, 'fleet', '编队', right, [
    mainCard(ctx, ledger, live, members),
    column(ctx, shown.map(m => memberCard(ctx, m, ctx.now))),
    more > 0 ? hint(ctx, `另有 ${more} 个子 Agent 未显示`) : null,
  ])
}
