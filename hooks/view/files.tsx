// 文件 tab (File Activity): the session's file operations aggregated per path, with filters,
// search, sort, paging and a per-path operation log. Pure: no `$`, types only from 'claude-code'.
// Also the list controls the other list tabs share (search box, sort picker, page state).

import type { RenderChildren, RenderElement } from 'claude-code'

import { FILE_OP_LABEL, LIMITS } from '../schema'
import type { FileOp, FileOpKind, Ledger, UiState } from '../schema'
import { fmtClock, relPath } from '../model'
import { chip, column, hint, pageOf, pager, row, section, toggleGroup } from './kit'
import type { Ctx, Page } from './kit'

const FILE_KINDS: readonly FileOpKind[] = ['read', 'write', 'edit', 'search', 'image']
const OP_LOG_MAX = 12
const SORTS: ReadonlyArray<{ value: UiState['fileSort']; label: string }> = [
  { value: 'count', label: '次数' },
  { value: 'lines', label: '行数' },
  { value: 'latest', label: '最近' },
  { value: 'path', label: '路径' },
]

// ---------------------------------------------------------------------------------------------
// List controls shared by the list tabs (events, files, commands, insights)

// The list tabs' page fields. UiState does not declare them yet: the integrator adds them
// (additive, default 0); until then a missing field reads as page 0 and patchUi stores it.
export type ListPageKey = 'eventPage' | 'filePage' | 'cmdPage' | 'insightPage'
type PagedUi = UiState & Partial<Record<ListPageKey, number>>

export function listPageIndex(ui: UiState, key: ListPageKey): number {
  const value = (ui as PagedUi)[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function pagePatch(key: ListPageKey, page: number): Partial<UiState> {
  const patch: Partial<PagedUi> = {}
  patch[key] = Math.max(0, Math.floor(page))
  return patch
}

export function listPage<T>(ui: UiState, key: ListPageKey, list: readonly T[], size: number = LIMITS.page): Page<T> {
  return pageOf(list, listPageIndex(ui, key), size)
}

export function listPager(ctx: Ctx, key: ListPageKey, page: Page<unknown>, total: number): RenderElement | null {
  return pager(ctx, key, page, total, p => ctx.act.patchUi(pagePatch(key, p)))
}

// A search field (Enter applies) with a 清除 button while a query is set; where the surface has no
// Input, the query in force is shown with the same button
export function searchBox(ctx: Ctx, key: string, value: string, placeholder: string, apply: (query: string) => void): RenderChildren {
  const { Box, Button, Input } = ctx.els
  const clear = value === '' ? null : <Button key={`${key}:clear`} label="清除" onPress={() => apply('')} />
  if (Input === undefined) return value === '' ? null : row(ctx, [hint(ctx, `搜索：${value}`), clear])

  return row(ctx, [
    <Box flexGrow={1} minWidth={16}>
      <Input key={key} value={value} placeholder={placeholder} submitLabel="搜索" onSubmit={q => apply(q.trim())} />
    </Box>,
    clear,
  ])
}

// A sort choice: a Select where the surface has one, else a row of buttons
export function sortPicker<T extends string>(
  ctx: Ctx,
  key: string,
  options: ReadonlyArray<{ value: T; label: string }>,
  current: T,
  pick: (value: T) => void,
): RenderElement {
  const { Select } = ctx.els
  if (Select === undefined) return toggleGroup(ctx, key, options, current, pick)
  const onSelect = (value: string) => {
    const option = options.find(o => o.value === value)
    if (option !== undefined) pick(option.value)
  }

  return <Select key={key} label="排序" value={current} options={options} onSelect={onSelect} />
}

// ---------------------------------------------------------------------------------------------
// Aggregation

export type FileEntry = {
  path: string
  // relative to the session's folder when inside it
  shown: string
  counts: Record<FileOpKind, number>
  total: number
  added: number
  removed: number
  hits: number
  errors: number
  lastAt: number
  lastStep: number
  // newest first
  ops: FileOp[]
}

function emptyCounts(): Record<FileOpKind, number> {
  return { read: 0, write: 0, edit: 0, search: 0, image: 0 }
}

export function opCounts(ops: readonly FileOp[]): Record<FileOpKind, number> {
  const counts = emptyCounts()
  for (const op of ops) counts[op.op] += 1
  return counts
}

export function fileEntries(ops: readonly FileOp[], cwd: string | undefined): FileEntry[] {
  const byPath = new Map<string, FileEntry>()
  for (const op of ops) {
    let entry = byPath.get(op.path)
    if (entry === undefined) {
      entry = { path: op.path, shown: relPath(op.path, cwd), counts: emptyCounts(), total: 0, added: 0, removed: 0, hits: 0, errors: 0, lastAt: 0, lastStep: 0, ops: [] }
      byPath.set(op.path, entry)
    }
    entry.counts[op.op] += 1
    entry.total += 1
    entry.added += op.added ?? 0
    entry.removed += op.removed ?? 0
    entry.hits += op.hits ?? 0
    if (op.isError === true) entry.errors += 1
    if (op.at >= entry.lastAt) entry.lastAt = op.at
    entry.lastStep = Math.max(entry.lastStep, op.step)
    entry.ops.push(op)
  }
  const entries = [...byPath.values()]
  for (const e of entries) e.ops.sort((a, b) => b.at - a.at || b.step - a.step)

  return entries
}

export function filterFiles(entries: readonly FileEntry[], kinds: readonly FileOpKind[], query: string): FileEntry[] {
  const q = query.trim().toLowerCase()
  return entries.filter(
    e => (kinds.length === 0 || kinds.some(k => e.counts[k] > 0)) && (q === '' || e.shown.toLowerCase().includes(q) || e.path.toLowerCase().includes(q)),
  )
}

export function sortFiles(entries: readonly FileEntry[], sort: UiState['fileSort']): FileEntry[] {
  const latest = (a: FileEntry, b: FileEntry) => b.lastAt - a.lastAt
  const by: Record<UiState['fileSort'], (a: FileEntry, b: FileEntry) => number> = {
    count: (a, b) => b.total - a.total || latest(a, b),
    lines: (a, b) => b.added + b.removed - (a.added + a.removed) || b.total - a.total || latest(a, b),
    latest,
    path: (a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0),
  }
  return [...entries].sort(by[sort])
}

// ---------------------------------------------------------------------------------------------
// Drawing

function lineDelta(ctx: Ctx, added: number, removed: number): RenderChildren {
  const { Text } = ctx.els
  return [
    added > 0 ? <Text color="success"> +{added}</Text> : null,
    removed > 0 ? <Text color="error"> −{removed}</Text> : null,
  ]
}

// One Text per operation (plain string): an expanded page stays far below the node cap
function opLine(ctx: Ctx, op: FileOp): RenderElement {
  const { Text } = ctx.els
  const extra = [
    op.hits === undefined ? '' : `命中 ${op.hits}`,
    (op.added ?? 0) > 0 ? `+${op.added}` : '',
    (op.removed ?? 0) > 0 ? `−${op.removed}` : '',
    op.isError === true ? '出错' : '',
  ].filter(v => v !== '')
  const line = [fmtClock(op.at), `第 ${op.step} 步`, FILE_OP_LABEL[op.op], op.tool, ...extra].join(' · ')
  const tone = op.isError === true ? { color: 'error' } : { dimColor: true }
  return (
    <Text size="caption" tabular {...tone}>
      {line}
    </Text>
  )
}

function opLog(ctx: Ctx, e: FileEntry): RenderElement {
  const { Box } = ctx.els
  const more = e.ops.length - OP_LOG_MAX
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {e.ops.slice(0, OP_LOG_MAX).map(op => opLine(ctx, op))}
      {more > 0 ? hint(ctx, `另有 ${more} 次操作`) : null}
    </Box>
  )
}

// A button's label is cut at its end on Desktop: the name leads, the folder goes on its own line
function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const i = trimmed.lastIndexOf('/')
  return i < 0 ? trimmed : trimmed.slice(i + 1) || trimmed
}

function dirName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const i = trimmed.lastIndexOf('/')
  return i <= 0 ? '' : trimmed.slice(0, i)
}

function fileRow(ctx: Ctx, e: FileEntry, isOpen: boolean): RenderElement {
  const { Box, Button, Text } = ctx.els
  const badges = FILE_KINDS.filter(k => e.counts[k] > 0).map(k => `${FILE_OP_LABEL[k]} ${e.counts[k]}`)
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" alignItems="center" columnGap={1}>
        <Button key={`file:${e.path}`} plain label={`${baseName(e.shown)}  ${isOpen ? '⌄' : '›'}`} onPress={() => ctx.act.toggleIn('fileOpen', e.path)} />
        <Box flexGrow={1} />
        <Text size="footnote" tabular>
          {lineDelta(ctx, e.added, e.removed)}
        </Text>
      </Box>
      <Box paddingLeft={1} flexDirection="column">
        {dirName(e.shown) === '' ? null : (
          <Text color="inactive" size="footnote" wrap="truncate-start">
            {dirName(e.shown)}
          </Text>
        )}
        <Text color="inactive" size="footnote" tabular>
          {`${badges.join(' · ')} · 第 ${e.lastStep} 步`}
          {e.errors > 0 ? <Text color="error">{` · 出错 ${e.errors}`}</Text> : null}
        </Text>
      </Box>
      {isOpen ? opLog(ctx, e) : null}
    </Box>
  )
}

function kindChips(ctx: Ctx, ops: readonly FileOp[], ui: UiState): RenderElement {
  const counts = opCounts(ops)
  const all = chip(ctx, '全部', { key: 'files:kind:all', active: ui.fileOps.length === 0, onPress: () => setFilter(ctx, { fileOps: [] }) })
  const chips = FILE_KINDS.map(k =>
    chip(ctx, `${FILE_OP_LABEL[k]} ${counts[k]}`, {
      key: `files:kind:${k}`,
      active: ui.fileOps.includes(k),
      onPress: () => {
        ctx.act.toggleIn('fileOps', k)
        ctx.act.patchUi(pagePatch('filePage', 0))
      },
    }),
  )
  return row(ctx, [all, ...chips])
}

// A filter change starts the list from its first page
function setFilter(ctx: Ctx, patch: Partial<UiState>): void {
  ctx.act.patchUi({ ...patch, ...pagePatch('filePage', 0) })
}

export function renderFiles(ctx: Ctx, ledger: Ledger, ui: UiState): RenderElement {
  const ops = ledger.fileOps
  if (ops.length === 0) {
    return section(ctx, 'files', '文件活动', null, hint(ctx, '还没有文件活动。Read、Write、Edit、Grep、Glob 等工具的调用会按路径汇总在这里。'))
  }
  const entries = fileEntries(ops, ledger.cwd)
  const list = sortFiles(filterFiles(entries, ui.fileOps, ui.fileQuery), ui.fileSort)
  const page = listPage(ui, 'filePage', list)
  const open = new Set(ui.fileOpen)
  const added = entries.reduce((a, e) => a + e.added, 0)
  const removed = entries.reduce((a, e) => a + e.removed, 0)
  const { Text } = ctx.els
  const summary = (
    <Text color="inactive" size="footnote" tabular>
      {`${entries.length} 个文件 · ${ops.length} 次操作`}
      {lineDelta(ctx, added, removed)}
    </Text>
  )
  const controls = row(ctx, [
    searchBox(ctx, 'files:query', ui.fileQuery, '搜索路径，回车确认', q => setFilter(ctx, { fileQuery: q })),
    sortPicker(ctx, 'files:sort', SORTS, ui.fileSort, s => setFilter(ctx, { fileSort: s })),
  ])
  const rows = page.items.length === 0 ? hint(ctx, '没有符合筛选的文件') : column(ctx, page.items.map(e => fileRow(ctx, e, open.has(e.path))))

  return section(ctx, 'files', '文件活动', summary, [kindChips(ctx, ops, ui), controls, rows, listPager(ctx, 'filePage', page, list.length)])
}
