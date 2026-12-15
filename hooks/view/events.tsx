// 事件 tab (Context Events): injections, compactions, prunes, model switches and mode changes,
// newest first, filterable by kind. Pure: no `$`, types only from 'claude-code'.

import type { RenderElement } from 'claude-code'

import { CAT_COLOR, EVENT_ICON, EVENT_LABEL } from '../schema'
import type { CtxEvent, EventKind, Ledger, UiState } from '../schema'
import { fmtClock, fmtTokens } from '../model'
import { listPage, listPager, pagePatch } from './files'
import { badge, chip, column, hint, row, section } from './kit'
import type { Ctx } from './kit'

const KINDS: readonly EventKind[] = ['inject', 'compact', 'prune', 'switch', 'mode']
// dsh shows counts on the three kinds that move tokens; switch and mode are rare markers
const COUNTED: ReadonlySet<EventKind> = new Set<EventKind>(['inject', 'compact', 'prune'])
const ICON_COLOR: Record<EventKind, string> = {
  inject: CAT_COLOR.inject,
  compact: 'warning',
  prune: 'warning',
  switch: 'suggestion',
  mode: 'planMode',
}
const DETAIL_CHARS = 160

export function eventCounts(events: readonly CtxEvent[]): Record<EventKind, number> {
  const counts: Record<EventKind, number> = { inject: 0, compact: 0, prune: 0, switch: 0, mode: 0 }
  for (const ev of events) counts[ev.kind] += 1
  return counts
}

// Newest first; an empty kind list means every kind
export function visibleEvents(events: readonly CtxEvent[], kinds: readonly EventKind[]): CtxEvent[] {
  const list = kinds.length === 0 ? events.slice() : events.filter(ev => kinds.includes(ev.kind))
  return list.sort((a, b) => b.at - a.at || b.step - a.step)
}

function stamp(ev: CtxEvent): string {
  const where = ev.step > 0 ? `第 ${ev.turn} 轮 · 第 ${ev.step} 步` : ev.turn > 0 ? `第 ${ev.turn} 轮` : '会话开始前'
  return ev.at > 0 ? `${where} · ${fmtClock(ev.at)}` : where
}

function eventRow(ctx: Ctx, ev: CtxEvent): RenderElement {
  const { Box, Text } = ctx.els
  const detail = ev.detail === undefined || ev.detail === '' ? null : ev.detail.replace(/\s+/g, ' ').slice(0, DETAIL_CHARS)
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
        <Text wrap="wrap">
          <Text color={ICON_COLOR[ev.kind]}>{EVENT_ICON[ev.kind]} </Text>
          {ev.label}
        </Text>
        {badge(ctx, ev.tokens, n => fmtTokens(n))}
      </Box>
      <Text color="inactive" size="footnote" tabular>
        {stamp(ev)}
      </Text>
      {detail === null ? null : (
        <Text color="inactive" size="footnote" wrap="truncate-end">
          {detail}
        </Text>
      )}
    </Box>
  )
}

function kindChips(ctx: Ctx, events: readonly CtxEvent[], ui: UiState): RenderElement {
  const counts = eventCounts(events)
  const first = pagePatch('eventPage', 0)
  const all = chip(ctx, '全部', {
    key: 'events:kind:all',
    active: ui.eventKinds.length === 0,
    onPress: () => ctx.act.patchUi({ eventKinds: [], ...first }),
  })
  const chips = KINDS.map(k =>
    chip(ctx, COUNTED.has(k) ? `${EVENT_LABEL[k]} ${counts[k]}` : EVENT_LABEL[k], {
      key: `events:kind:${k}`,
      active: ui.eventKinds.includes(k),
      onPress: () => {
        ctx.act.toggleIn('eventKinds', k)
        ctx.act.patchUi(first)
      },
    }),
  )
  return row(ctx, [all, ...chips])
}

function summary(events: readonly CtxEvent[]): string {
  let added = 0
  let reclaimed = 0
  for (const ev of events) {
    if (ev.tokens > 0) added += ev.tokens
    else reclaimed -= ev.tokens
  }
  const parts = [`共 ${events.length} 条`]
  if (added > 0) parts.push(`注入 +${fmtTokens(added)}`)
  if (reclaimed > 0) parts.push(`回收 −${fmtTokens(reclaimed)}`)
  return parts.join(' · ')
}

export function renderEvents(ctx: Ctx, ledger: Ledger, ui: UiState): RenderElement {
  const events = ledger.events
  if (events.length === 0) {
    return section(ctx, 'events', '上下文事件', null, hint(ctx, '还没有上下文事件。注入（CLAUDE.md、技能列表、提醒等）、压缩、模型切换和模式变化会记录在这里。'))
  }
  const list = visibleEvents(events, ui.eventKinds)
  const page = listPage(ui, 'eventPage', list)
  const rows = page.items.length === 0 ? hint(ctx, '没有这类事件') : column(ctx, page.items.map(ev => eventRow(ctx, ev)))

  return section(ctx, 'events', '上下文事件', hint(ctx, summary(events)), [kindChips(ctx, events, ui), rows, listPager(ctx, 'eventPage', page, list.length)])
}
