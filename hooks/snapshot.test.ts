// snapshot.ts on a realistic stub: a fake engine answers the breakdown, the API messages, the
// composed system prompt and the tool list, as `refreshLive` and `buildComposition` ask for them.

import { expect, test } from 'claude-code/testing'

import { CATS } from './schema'
import type { Cat, Composition } from './schema'
import { buildComposition, cutBody, messageDrafts, refreshLive } from './snapshot'
import type { ToolSchema } from './snapshot'

const BREAKDOWN = {
  categories: [
    { name: 'System prompt', tokens: 3000, kind: 'used', isDeferred: false, color: 'promptBorder' },
    { name: 'System tools', tokens: 9000, kind: 'used', isDeferred: false, color: 'inactive' },
    { name: 'MCP tools', tokens: 800, kind: 'used', isDeferred: false, color: 'inactive' },
    { name: 'MCP tools (deferred)', tokens: 400, kind: 'deferred', isDeferred: true, color: 'inactive' },
    { name: 'Memory files', tokens: 1200, kind: 'used', isDeferred: false, color: 'claude' },
    { name: 'Skills', tokens: 700, kind: 'used', isDeferred: false, color: 'warning' },
    { name: 'Messages', tokens: 5000, kind: 'used', isDeferred: false, color: 'purple' },
    { name: 'Free space', tokens: 140_000, kind: 'free', isDeferred: false, color: 'inactive' },
    { name: 'Autocompact buffer', tokens: 40_000, kind: 'buffer', isDeferred: false, color: 'inactive' },
  ],
  totalTokens: 19_700,
  maxTokens: 200_000,
  rawMaxTokens: 200_000,
  percentage: 10,
  model: 'claude-x',
  memoryFiles: [{ path: '/work/CLAUDE.md', type: 'Project', tokens: 1200 }],
  mcpTools: [
    { name: 'mcp__docs__search', serverName: 'docs', tokens: 800, isLoaded: true },
    { name: 'mcp__docs__fetch', serverName: 'docs', tokens: 400, isLoaded: false },
  ],
  agents: [],
  skills: { totalSkills: 2, includedSkills: 2, tokens: 700, skillFrontmatter: [{ name: 'pdf', source: 'plugin', pluginName: 'docs-kit', tokens: 400 }, { name: 'xlsx', source: 'userSettings', tokens: 300 }] },
  autoCompactThreshold: 160_000,
  isAutoCompactEnabled: true,
  apiUsage: null,
}

const SECTIONS = [
  { id: 'intro', text: 'You are Claude Code, an interactive agent.', scope: 'shared' },
  { id: 'tools', text: 'Use the dedicated tools rather than Bash where one exists.', scope: 'shared' },
  { id: 'env', text: 'Working directory: /work', scope: 'session' },
]

const TOOLS = [
  { name: 'Read', description: 'Reads a file from the local filesystem.', mcp: false },
  { name: 'Bash', description: 'Executes a bash command.', mcp: false },
  { name: 'mcp__docs__search', description: 'Search the docs.', mcp: true },
]

const MESSAGES = [
  { role: 'user', content: [
    { type: 'text', text: '<system-reminder>\nContents of /work/CLAUDE.md: be terse\n</system-reminder>' },
    { type: 'text', text: 'Please read a.ts and fix the bug' },
  ] },
  { role: 'assistant', content: [
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'text', text: 'Reading the file.' },
    { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/work/a.ts' } },
  ] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '1\tconst a = 1\n2\tconst b = a +\n' }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Skill', input: { skill: 'pdf' } }] },
  { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_2', content: 'Launching skill: pdf' },
    { type: 'text', text: 'Base directory for this skill: /skills/pdf\n\n# PDF skill\nUse pdfplumber.' },
  ] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: 'npm test' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_3', content: 'Exit code 1\nFAIL a.test.ts', is_error: true }] },
  { role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'text', text: 'Here is a screenshot of the error' },
  ] },
  { role: 'assistant', content: [{ type: 'text', text: 'The bug is a missing operand. Fixed.' }] },
  { role: 'user', content: [{ type: 'text', text: '<system-reminder>The following skills are available for use with the Skill tool: pdf, xlsx</system-reminder>' }] },
]

const SCHEMAS: ToolSchema[] = [
  { name: 'Read', description: 'Reads a file from the local filesystem.', tokens: 600, source: 'builtin' },
  { name: 'Bash', description: 'Executes a bash command.', tokens: 2400, source: 'builtin' },
]

type Answers = {
  usage?: () => unknown
  messages?: () => unknown
  compose?: () => unknown
  tools?: () => unknown
}

function fakeEngine(answers: Answers = {}) {
  const cells = new Map<string, { value: unknown; version: number }>()
  const asked: unknown[] = []
  const engine = {
    state: {
      get: async (ref: { key: string }) => cells.get(ref.key) ?? { value: undefined, version: 0 },
      set: async (ref: { key: string }, value: unknown) => {
        const v = (cells.get(ref.key)?.version ?? 0) + 1
        cells.set(ref.key, { value, version: v })
        return { isSet: true, version: v }
      },
    },
    session: {
      usage: async (args: unknown) => {
        asked.push(args)
        return (answers.usage ?? (() => ({ startedAt: 1, context: { tokens: 21_000, window: 1_000_000, percent: 2, breakdown: BREAKDOWN }, rateLimits: {}, cost: { usd: 1.25 } })))()
      },
      messages: async () => (answers.messages ?? (() => MESSAGES))(),
      model: async () => 'claude-x',
      turns: async () => 2,
      id: async () => 's1',
    },
    prompt: { compose: async () => (answers.compose ?? (() => ({ sections: SECTIONS })))() },
    tool: { list: async () => (answers.tools ?? (() => TOOLS))() },
    clock: { now: async () => 42_000 },
    ui: { log: () => undefined },
  }
  const value = (key: string) => (cells.get(key)?.value as { value?: unknown } | undefined)
  return { $: engine as never, asked, value }
}

function sum(parts: Record<Cat, number>): number {
  return CATS.reduce((n, c) => n + parts[c], 0)
}

function tags(c: Composition, cat: Cat): string[] {
  return c.items[cat].map(i => i.tag)
}

test('the composition adds up and puts every item in its category', async () => {
  const fx = fakeEngine()
  const c = await buildComposition(fx.$, 'summary', SCHEMAS)
  expect(fx.asked).toEqual([{ breakdown: 'summary' }])
  expect(sum(c.parts)).toBe(c.used)
  // the status line's 21,000 wins over the breakdown's Messages row
  expect(c.used).toBe(21_000)
  expect(c.actual).toBe(21_000)
  expect(c.parts.system).toBe(3000)
  // System tools + MCP tools, with the skill listing (700) the CLI took out of System tools put back
  expect(c.parts.tools).toBe(9800 + 700)
  expect(c.window).toBe(1_000_000)
  expect(c.compactWindow).toBe(200_000)
  expect(c.autoCompactThreshold).toBe(160_000)
  expect(c.isAutoCompactEnabled).toBe(true)
  expect(c.costUsd).toBe(1.25)
  expect(c.model).toBe('claude-x')

  expect(tags(c, 'system')).toEqual(['开场', '工具使用', '环境'])
  expect(tags(c, 'tools')).toEqual(['Read', 'Bash', 'mcp__docs__search'])
  expect(c.items.tools.find(t => t.tag === 'Bash')?.tokens).toBe(2400)
  expect(c.items.tools.find(t => t.tag === 'mcp__docs__search')).toMatchObject({ source: 'mcp', server: 'docs', tokens: 800 })
  expect(c.deferred).toEqual([{ name: 'mcp__docs__fetch', tokens: 400, source: 'mcp', server: 'docs' }])

  expect(c.items.user.map(i => i.preview)).toEqual(['Please read a.ts and fix the bug', '［图片］', 'Here is a screenshot of the error'])
  expect(c.items.user[0]?.turn).toBe(1)
  expect(c.items.user[2]?.turn).toBe(2)
  expect(tags(c, 'inject')).toEqual(['Project · CLAUDE.md', 'CLAUDE.md'])
  expect(tags(c, 'skill')).toEqual(['技能目录', '技能目录', 'Skill', '技能：pdf', '技能目录'])
  expect(c.items.skill[0]?.preview).toBe('pdf（docs-kit）')

  const assistant = c.items.assistant
  expect(assistant).toHaveLength(4)
  expect(assistant[0]?.kinds).toEqual(['thinking', 'answer', 'tool'])
  expect(assistant.map(a => a.tag)).toEqual(['Read', 'Skill', 'Bash', '回复'])
  expect(assistant[3]?.kinds).toEqual(['answer'])

  const results = c.items.tool
  expect(results.map(r => r.tag)).toEqual(['Read', 'Bash'])
  expect(results[0]).toMatchObject({ isError: false, lines: 2, bodyKind: 'code' })
  expect(results[1]?.isError).toBe(true)

  // read order across message items, 1-based and increasing
  const positions = CATS.flatMap(cat => c.items[cat]).map(i => i.pos).filter((p): p is number => p !== undefined).sort((a, b) => a - b)
  expect(positions[0]).toBe(1)
  expect(new Set(positions).size).toBe(positions.length)
  expect(c.counts.assistant).toBe(4)
  expect(c.items.assistant[0]?.id).toBe('assistant:1')
})

test('without a breakdown the estimate is scaled to the actual input', async () => {
  const fx = fakeEngine({ usage: () => ({ startedAt: 1, context: { tokens: 30_000, window: 200_000 }, rateLimits: {} }) })
  const c = await buildComposition(fx.$, 'full')
  expect(fx.asked).toEqual([{ breakdown: 'full' }])
  expect(c.used).toBe(30_000)
  expect(sum(c.parts)).toBe(30_000)
  expect(c.window).toBe(200_000)
  expect(c.detail).toBe('full')
})

test('every source failing still answers an empty composition', async () => {
  const boom = () => {
    throw new Error('refused')
  }
  const fx = fakeEngine({ usage: boom, messages: boom, compose: boom, tools: () => 'not a list' })
  const c = await buildComposition(fx.$, 'summary')
  expect(c.used).toBe(0)
  expect(CATS.every(cat => c.items[cat].length === 0)).toBe(true)
  expect(c.deferred).toEqual([])
})

test('long lists keep the newest messages and the largest tools; counts stay true', async () => {
  const many = Array.from({ length: 450 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `message ${i}` }] }))
  const tools = Array.from({ length: 420 }, (_, i) => ({ name: `T${i}`, description: 'd'.repeat(i + 1), mcp: false }))
  const fx = fakeEngine({ messages: () => many, tools: () => tools })
  const c = await buildComposition(fx.$, 'summary')
  expect(c.counts.user).toBe(225)
  expect(c.counts.tools).toBe(420)
  expect(c.items.tools).toHaveLength(400)
  expect(c.items.tools.some(t => t.tag === 'T0')).toBe(false)
  expect(c.items.tools.some(t => t.tag === 'T419')).toBe(true)
})

test('refreshLive writes the live value and a status note', async () => {
  const fx = fakeEngine()
  const live = await refreshLive(fx.$, 'summary', SCHEMAS)
  expect(live?.used).toBe(21_000)
  expect((fx.value('live')?.value as Composition | undefined)?.used).toBe(21_000)
  const status = fx.value('status') as unknown as { busy: string | null; note: string | null; error: string | null }
  expect(status.busy).toBeNull()
  expect(status.error).toBeNull()
  expect(status.note).toContain('已刷新')
})

test('bodies are cut with a note; turns shift past a compaction', () => {
  expect(cutBody('abcdef', 3)).toBe('abc\n…（已截断，共 6 字）')
  const drafts = messageDrafts([{ role: 'user', content: [{ type: 'text', text: 'again' }] }], 5)
  expect(drafts[0]?.turn).toBe(5)
})
