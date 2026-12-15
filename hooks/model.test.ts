import { describe, expect, test } from 'claude-code/testing'

import { CATS, IDLE_MIN_MS, emptyParts } from './schema'
import type { CtxEvent, Parts, Span, Step } from './schema'
import {
  CJK_RE,
  anchorParts,
  appendCapped,
  billedParts,
  blockTokens,
  cacheHit,
  classifyBlock,
  classifyText,
  commandFromTool,
  commandName,
  compositionFromBreakdown,
  countCjk,
  dayKey,
  estimateTokens,
  fileOpsFromTool,
  fmtClock,
  fmtDuration,
  fmtPct,
  fmtTokens,
  fmtWan,
  headProgram,
  imageTokens,
  isSkillBody,
  largestRemainder,
  linesOf,
  machineTag,
  mergeSpans,
  relPath,
  searchHits,
  spansFromSteps,
  stripSegments,
  sumParts,
  timingBuckets,
  trendBars,
} from './model'

function parts(p: Partial<Parts>): Parts {
  return { ...emptyParts(), ...p }
}

function step(n: number, p: Partial<Step> = {}): Step {
  return {
    id: `s${n}`,
    turn: 1,
    step: n,
    at: 1_000_000 + n * 10_000,
    model: 'claude-opus-5',
    parts: emptyParts(),
    prompt: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    tools: [],
    source: 'live',
    ...p,
  }
}

describe('estimator', () => {
  test('ASCII message text: chars / 2.31 + 4', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('a'.repeat(231))).toBe(104)
    expect(estimateTokens('hello')).toBe(Math.ceil(5 / 2.31) + 4)
  })

  test('system text uses 2.43 chars per token', () => {
    expect(estimateTokens('a'.repeat(243), 'system')).toBe(104)
  })

  test('tools JSON uses 4.28 chars per token and no overhead', () => {
    expect(estimateTokens('x'.repeat(428), 'tools')).toBe(100)
    expect(estimateTokens('x', 'tools')).toBe(1)
  })

  test('CJK counts 1.16 tokens per character', () => {
    expect(estimateTokens('你好世界')).toBe(Math.ceil(4 * 1.16) + 4)
    expect(countCjk('上下文 context')).toBe(3)
    expect(countCjk('カタカナ ひらがな 한국어 ＡＢ')).toBe(4 + 4 + 3 + 2)
  })

  test('mixed text adds both rules', () => {
    const t = 'abc中文def'
    expect(estimateTokens(t)).toBe(Math.ceil(6 / 2.31 + 2 * 1.16) + 4)
  })

  test('the CJK regex and the counter agree', () => {
    const sample = 'a中b。cあdア한eＡf😀'
    let n = 0
    for (const ch of sample) if (CJK_RE.test(ch)) n++
    expect(countCjk(sample)).toBe(n)
  })

  test('image tokens: w*h/750 capped at 1600, unknown = 1600', () => {
    expect(imageTokens()).toBe(1600)
    expect(imageTokens(200, 200)).toBe(Math.ceil(40000 / 750))
    expect(imageTokens(2000, 2000)).toBe(1600)
    expect(imageTokens(0, 100)).toBe(1600)
  })

  test('block tokens by kind; thinking is not resent', () => {
    expect(blockTokens({ type: 'thinking', thinking: 'x'.repeat(1000) })).toBe(0)
    expect(blockTokens({ type: 'text', text: 'hello' })).toBe(estimateTokens('hello'))
    expect(blockTokens({ type: 'image', source: { data: 'x'.repeat(500_000) } })).toBe(1600)
    const result = { type: 'tool_result', content: [{ type: 'text', text: 'ok' }, { type: 'image' }] }
    expect(blockTokens(result)).toBe(estimateTokens('ok') + 1600)
    expect(blockTokens({ type: 'tool_use', name: 'Bash', input: { command: 'ls' } })).toBe(
      estimateTokens('Bash{"command":"ls"}'),
    )
  })

  test('a 4 MB string estimates in well under 200 ms', () => {
    const big = 'abc中'.repeat(1_000_000)
    const t0 = performance.now()
    const n = estimateTokens(big)
    expect(performance.now() - t0).toBeLessThan(200)
    expect(n).toBeGreaterThan(1_000_000)
  })
})

describe('classifier', () => {
  test('machine tags', () => {
    expect(machineTag('<system-reminder>\nx</system-reminder>')).toBe('system-reminder')
    expect(machineTag('  <local-command-stdout>ok</local-command-stdout>')).toBe('local-command-stdout')
    expect(machineTag('<local-command-caveat>Caveat</local-command-caveat>')).toBe('local-command-caveat')
    expect(machineTag('<task-notification><task-id>1</task-id>')).toBe('task-notification')
    expect(machineTag('<command-name>/effort</command-name>')).toBe('command-name')
    expect(machineTag('<div>html I typed</div>')).toBeNull()
    expect(machineTag('plain text')).toBeNull()
  })

  test('skill bodies and command names', () => {
    expect(isSkillBody('Base directory for this skill: /x')).toBe(true)
    expect(isSkillBody('see Base directory for this skill:')).toBe(false)
    expect(commandName('<command-name>/compact</command-name>')).toBe('compact')
    expect(commandName('<command-message>w</command-message>\n<command-name>workflow-authoring</command-name>')).toBe(
      'workflow-authoring',
    )
    expect(commandName('nothing')).toBeNull()
  })

  test('classifyText', () => {
    expect(classifyText('hi', { role: 'assistant' })).toBe('assistant')
    expect(classifyText('fix the bug', { role: 'user' })).toBe('user')
    expect(classifyText('修一下这个问题', { role: 'user' })).toBe('user')
    expect(classifyText('   ', { role: 'user' })).toBeNull()
    expect(classifyText('summary', { role: 'user', isCompactSummary: true, isMeta: true })).toBe('inject')
    expect(classifyText('Base directory for this skill: /s', { role: 'user', isMeta: true })).toBe('skill')
    expect(classifyText('# Skill body', { role: 'user', isMeta: true, fromSkill: true })).toBe('skill')
    expect(classifyText('[Image: original 100x100]', { role: 'user', isMeta: true })).toBe('inject')
    expect(classifyText('<system-reminder>x</system-reminder>', { role: 'user' })).toBe('inject')
    expect(classifyText('<command-name>/effort</command-name>', { role: 'user' })).toBe('inject')
  })

  test('a skill invocation by command name', () => {
    const invoke = '<command-message>w</command-message><command-name>workflow-authoring</command-name>'
    expect(classifyText(invoke, { role: 'user', isMeta: true })).toBe('skill')
    const known = new Set(['pdf'])
    expect(classifyText('<command-name>/pdf</command-name>', { role: 'user', skillNames: known })).toBe('skill')
    expect(classifyText('<command-name>/compact</command-name>', { role: 'user', skillNames: known })).toBe('inject')
  })

  test('classifyBlock over rows', () => {
    const text = (t: string) => ({ type: 'text', text: t })
    expect(classifyBlock({ role: 'assistant' }, text('hi'))).toBe('assistant')
    expect(classifyBlock({ type: 'assistant' }, { type: 'tool_use', name: 'Bash', input: {} })).toBe('assistant')
    expect(classifyBlock({ role: 'assistant' }, { type: 'thinking', thinking: '' })).toBeNull()
    expect(classifyBlock({ role: 'user' }, { type: 'tool_result', content: 'ok' })).toBe('tool')
    expect(classifyBlock({ role: 'user', toolName: 'Skill' }, { type: 'tool_result', content: 'x' })).toBe('skill')
    expect(classifyBlock({ role: 'user' }, { type: 'tool_result', content: 'Base directory for this skill: /a' })).toBe('skill')
    expect(classifyBlock({ type: 'user' }, text('typed'))).toBe('user')
    expect(classifyBlock({ type: 'user', isMeta: true }, { type: 'image' })).toBe('inject')
    expect(classifyBlock({ type: 'user' }, { type: 'image' })).toBe('user')
    expect(classifyBlock({ type: 'system', name: 'compact_boundary' }, text('x'))).toBeNull()
  })

  test('attachments: rendered ones count, skill listings are skills', () => {
    const text = { type: 'text', text: '<system-reminder>x</system-reminder>' }
    expect(classifyBlock({ type: 'attachment', name: 'skill_listing', rendered: true }, text)).toBe('skill')
    expect(classifyBlock({ type: 'attachment', name: 'invoked_skills', role: 'user' }, text)).toBe('skill')
    expect(classifyBlock({ type: 'attachment', name: 'instructions', role: 'user' }, text)).toBe('inject')
    expect(classifyBlock({ type: 'attachment', name: 'hook_success', rendered: false }, text)).toBeNull()
    expect(classifyBlock({ type: 'attachment', name: 'hook_success' }, text)).toBeNull()
  })
})

describe('anchoring', () => {
  test('largest remainder sums exactly and favours the largest remainders', () => {
    expect(largestRemainder([1, 1, 1], 10)).toEqual([4, 3, 3])
    expect(largestRemainder([3, 1], 2)).toEqual([2, 0])
    expect(largestRemainder([0, 0], 5)).toEqual([0, 0])
    expect(largestRemainder([2, 5, 3], 0)).toEqual([0, 0, 0])
    const out = largestRemainder([0.1, 0.2, 0.3, 0.4], 7)
    expect(out.reduce((a, b) => a + b, 0)).toBe(7)
  })

  test('sums exactly to the target, proportional to the estimate', () => {
    const est = parts({ system: 100, tools: 200, user: 33, tool: 67 })
    const out = anchorParts(est, 1000)
    expect(sumParts(out)).toBe(1000)
    expect(out.tools).toBe(500)
    expect(out.system).toBe(250)
    expect(out.inject).toBe(0)
  })

  test('fixed rows stay exact; the rest is split by estimate', () => {
    const est = parts({ system: 999, user: 10, tool: 30 })
    const out = anchorParts(est, 1000, { system: 600, tools: 200 })
    expect(out.system).toBe(600)
    expect(out.tools).toBe(200)
    expect(out.user).toBe(50)
    expect(out.tool).toBe(150)
    expect(sumParts(out)).toBe(1000)
  })

  test('fixed rows larger than the target are scaled down to it', () => {
    const out = anchorParts(parts({ user: 5 }), 100, { system: 300, tools: 100 })
    expect(sumParts(out)).toBe(100)
    expect(out.system).toBe(75)
    expect(out.user).toBe(0)
  })

  test('no estimate to split by: the rest goes to user', () => {
    const out = anchorParts(emptyParts(), 500, { system: 100 })
    expect(out).toEqual(parts({ system: 100, user: 400 }))
  })

  test('zero target returns the rounded estimate', () => {
    const est = parts({ user: 10.4, tool: 2.6 })
    expect(anchorParts(est, 0)).toEqual(parts({ user: 10, tool: 3 }))
    expect(anchorParts(est, -5, { system: 7 })).toEqual(parts({ system: 7, user: 10, tool: 3 }))
  })

  test('every target from 1 to 300 sums exactly', () => {
    const est = parts({ system: 7, tools: 13, user: 1, inject: 5, skill: 3, assistant: 11, tool: 17 })
    for (let t = 1; t <= 300; t++) expect(sumParts(anchorParts(est, t, { system: 2 }))).toBe(t)
  })
})

function breakdown(rows: Array<[string, number, string?, boolean?]>, extra: Record<string, unknown> = {}) {
  return {
    categories: rows.map(([name, tokens, kind, isDeferred]) => ({
      name,
      tokens,
      color: 'x',
      kind: kind ?? 'used',
      isDeferred: isDeferred ?? false,
    })),
    rawMaxTokens: 1_000_000,
    maxTokens: 1_000_000,
    autoCompactThreshold: 900_000,
    isAutoCompactEnabled: true,
    ...extra,
  }
}

describe('composition from the breakdown', () => {
  const rows: Array<[string, number, string?, boolean?]> = [
    ['System prompt', 8000],
    ['MCP server instructions', 500],
    ['System tools', 15000],
    ['MCP tools', 2000],
    ['MCP tools (deferred)', 9000, 'deferred', true],
    ['System tools (deferred)', 4000, 'used', true],
    ['Custom agents', 1000],
    ['Memory files', 3000],
    ['Skills', 1500],
    ['Messages', 40000],
    ['Free space', 900000, 'free'],
    ['Autocompact buffer', 33000, 'buffer'],
  ]
  const est = parts({ user: 1000, inject: 1000, skill: 0, assistant: 3000, tool: 5000 })

  test('maps rows to categories, skips deferred, free and buffer', () => {
    const c = compositionFromBreakdown(breakdown(rows), est)
    // System tools had the listing taken out by the CLI: it is put back; the listing (Skills) leaves
    // the Messages row instead, so the total is still /context's
    expect(c.fixed).toEqual(parts({ system: 8500, tools: 18000 + 1500, inject: 3000, skill: 1500 }))
    expect(c.used).toBe(8500 + 18000 + 3000 + 1500 + 40000)
    expect(c.parts.tool).toBe(19250)
    expect(c.parts.assistant).toBe(11550)
    expect(c.parts.user).toBe(3850)
    expect(c.parts.inject).toBe(3000 + 3850)
    expect(c.window).toBe(1_000_000)
    expect(c.compactWindow).toBe(1_000_000)
    expect(c.autoCompactThreshold).toBe(900_000)
    expect(c.isAutoCompactEnabled).toBe(true)
  })

  test('a fresher actual replaces the Messages row', () => {
    const c = compositionFromBreakdown(breakdown(rows), est, 100_000)
    expect(c.used).toBe(100_000)
    expect(c.parts.system).toBe(8500)
    expect(sumParts(c.parts)).toBe(100_000)
  })

  test('the model window and the compaction window are kept apart', () => {
    const c = compositionFromBreakdown(breakdown(rows, { rawMaxTokens: 200_000, maxTokens: 200_000 }), est, undefined, 1_000_000)
    expect(c.window).toBe(1_000_000)
    expect(c.compactWindow).toBe(200_000)
  })

  test('messageBreakdown components are used first', () => {
    const bd = breakdown(rows, {
      messageBreakdown: {
        toolCallTokens: 2000,
        toolResultTokens: 20000,
        attachmentTokens: 5000,
        assistantMessageTokens: 3000,
        userMessageTokens: 10000,
      },
    })
    // the estimated skill share (4000) moves out of tool results first
    const c = compositionFromBreakdown(bd, parts({ skill: 4000, tool: 1, user: 1 }))
    expect(c.parts.assistant).toBe(5000)
    expect(c.parts.skill).toBe(1500 + 4000)
    expect(c.parts.tool).toBe(16000)
    expect(c.parts.user).toBe(10000)
    // attachments less the skill listing (an attachment the Skills row already counts)
    expect(c.parts.inject).toBe(3000 + 3500)
    expect(c.used).toBe(8500 + 18000 + 3000 + 1500 + 40000)
  })

  test('a messageBreakdown short of the Messages row: the remainder is split by estimate', () => {
    const bd = breakdown(rows, { messageBreakdown: { userMessageTokens: 30000 } })
    const c = compositionFromBreakdown(bd, parts({ tool: 1 }))
    expect(c.parts.user).toBe(30000)
    expect(c.parts.tool).toBe(40000 - 1500 - 30000)
    expect(sumParts(c.parts)).toBe(c.used)
  })

  test('defensive on junk input', () => {
    for (const junk of [null, undefined, 42, 'x', { categories: 'no' }, { categories: [null, 1, { name: 3 }] }]) {
      const c = compositionFromBreakdown(junk, est)
      expect(c.used).toBe(10000)
      expect(c.window).toBe(0)
      expect(c.isAutoCompactEnabled).toBe(false)
      expect(c.autoCompactThreshold).toBeUndefined()
    }
  })
})

describe('token statistics', () => {
  test('billed split: input by step parts, output by thinking and written characters', () => {
    const steps = [
      step(1, { parts: parts({ system: 50, tools: 50 }), prompt: 100, answerChars: 300, argsChars: 100 }),
      step(2, { parts: parts({ system: 50, tools: 50, user: 50, assistant: 40, tool: 10 }), prompt: 200 }),
    ]
    const totals = { input: 0, cacheRead: 200, cacheWrite: 100, output: 100, thinking: 20 }
    const b = billedParts(steps, totals)
    expect(b.system).toBe(100)
    expect(b.tools).toBe(100)
    expect(b.user).toBe(50)
    expect(b.thinking).toBe(20)
    // prompt assistant 40 → answers 30, calls 10; output rest 80 → answers 60, calls 20
    expect(b.answers).toBe(30 + 60)
    expect(b.toolCalls).toBe(10 + 10 + 20)
    const sum = Object.values(b).reduce((a, n) => a + n, 0)
    expect(sum).toBe(400)
  })

  test('output without written characters: all thinking when there is thinking, else tool calls', () => {
    const s = [step(1, { parts: parts({ user: 10 }), prompt: 10 })]
    expect(billedParts(s, { input: 10, cacheRead: 0, cacheWrite: 0, output: 50, thinking: 5 }).thinking).toBe(50)
    const b = billedParts(s, { input: 10, cacheRead: 0, cacheWrite: 0, output: 50, thinking: 0 })
    expect(b.toolCalls).toBe(50)
    expect(b.user).toBe(10)
  })

  test('thinking never exceeds output; step thinking is the fallback', () => {
    const s = [step(1, { thinkingTokens: 70, answerChars: 10 })]
    const b = billedParts(s, { input: 0, cacheRead: 0, cacheWrite: 0, output: 50, thinking: 0 })
    expect(b.thinking).toBe(50)
    expect(b.answers).toBe(0)
  })

  test('empty session', () => {
    const b = billedParts([], { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 })
    expect(Object.values(b).every(n => n === 0)).toBe(true)
  })

  test('cache hit', () => {
    expect(cacheHit({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBe(0)
    expect(cacheHit({ input: 10, cacheRead: 90, cacheWrite: 0 })).toBe(0.9)
    expect(cacheHit({ input: 1, cacheRead: 2, cacheWrite: 1 })).toBe(0.5)
  })
})

function span(kind: Span['kind'], start: number, end: number, n = 1): Span {
  return { kind, start, end, step: n }
}

describe('timing', () => {
  test('ring buckets add up to the active time', () => {
    const spans = [
      span('ttft', 0, 1000),
      span('think', 1000, 3000),
      span('text', 3000, 4000),
      span('args', 4000, 4500),
      span('tool', 4500, 6500),
      span('tool', 5000, 6000),
    ]
    const t = timingBuckets([], spans)
    expect(t.activeMs).toBe(6500)
    expect(t.idleMs).toBe(0)
    expect(t.buckets.ttft.ms).toBe(1000)
    expect(t.buckets.think.ms).toBe(2000)
    expect(t.buckets.text.ms).toBe(1000)
    expect(t.buckets.args.ms).toBe(500)
    // union of the overlapping tool spans
    expect(t.buckets.tool.ms).toBe(2000)
    expect(t.buckets.tool.count).toBe(2)
    expect(t.buckets.other.ms).toBe(0)
    const sum = Object.values(t.buckets).reduce((a, b) => a + b.ms, 0)
    expect(sum).toBe(t.activeMs)
  })

  test('short gaps are overhead, long gaps are idle and carved out', () => {
    const spans = [span('ttft', 0, 1000), span('tool', 3000, 4000), span('ttft', 4000 + IDLE_MIN_MS, 5000 + IDLE_MIN_MS)]
    const t = timingBuckets([], spans)
    expect(t.idleMs).toBe(IDLE_MIN_MS)
    expect(t.activeMs).toBe(1000 + 2000 + 1000 + 1000)
    expect(t.buckets.other.ms).toBe(2000)
    expect(t.buckets.ttft.ms).toBe(2000)
  })

  test('a gap just under the idle threshold counts as active', () => {
    const t = timingBuckets([], [span('ttft', 0, 10), span('text', 10 + IDLE_MIN_MS - 1, IDLE_MIN_MS + 20)])
    expect(t.idleMs).toBe(0)
    expect(t.activeMs).toBe(IDLE_MIN_MS + 20)
  })

  test('the generation ring is capped by what is left after ttft', () => {
    // overlapping spans claim more than the active window
    const t = timingBuckets([], [span('ttft', 0, 1000), span('text', 0, 1000)])
    expect(t.activeMs).toBe(1000)
    expect(t.buckets.ttft.ms).toBe(1000)
    expect(t.buckets.text.ms).toBe(0)
  })

  test('tokens per second over first chunk → stop', () => {
    const steps = [step(1, { output: 100, ttftMs: 1000, durationMs: 3000 }), step(2, { output: 300, ttftMs: 0, durationMs: 2000 })]
    expect(timingBuckets(steps, []).tps).toBe(100)
  })

  test('steps without spans fall back to their own timing', () => {
    const s = [step(1, { ttftMs: 500, thinkMs: 300, textMs: 200, durationMs: 1000 }), step(2, { ttftMs: 100, durationMs: 400 })]
    const spans = spansFromSteps(s)
    expect(spans.map(x => x.kind)).toEqual(['ttft', 'think', 'text', 'ttft', 'text'])
    const t = timingBuckets(s, [])
    expect(t.buckets.ttft.ms).toBe(600)
    expect(t.buckets.text.ms).toBe(500)
  })

  test('empty input', () => {
    const t = timingBuckets([], [])
    expect(t.activeMs).toBe(0)
    expect(t.tps).toBe(0)
    expect(stripSegments([]).segments).toEqual([])
  })

  test('strip segments: end to end, gaps removed, same kinds merged', () => {
    const spans = [span('ttft', 0, 100), span('ttft', 150, 200), span('tool', 5000, 5300), span('text', 5200, 5400)]
    const s = stripSegments(spans)
    expect(s.totalMs).toBe(100 + 50 + 300 + 100)
    expect(s.segments.map(x => [x.kind, x.offset, x.ms])).toEqual([
      ['ttft', 0, 150],
      ['tool', 150, 300],
      ['text', 450, 100],
    ])
    expect(s.perBand).toBe(1)
  })

  test('strip segments fold past maxBands', () => {
    const spans: Span[] = []
    for (let i = 0; i < 1000; i++) spans.push(span(i % 2 === 0 ? 'ttft' : 'tool', i * 10, i * 10 + 10))
    const s = stripSegments(spans, 100)
    expect(s.segments.length).toBeLessThanOrEqual(100)
    expect(s.perBand).toBe(10)
    expect(s.segments.reduce((a, x) => a + x.ms, 0)).toBe(10_000)
  })

  test('mergeSpans joins continuations and caps the list', () => {
    const a = mergeSpans([span('text', 0, 100)], [span('text', 120, 200), span('tool', 200, 300), span('tool', 900, 950)])
    expect(a).toEqual([span('text', 0, 200), span('tool', 200, 300), span('tool', 900, 950)])
    expect(mergeSpans([], [span('ttft', 5, 5)])).toEqual([])
    const many = Array.from({ length: 10 }, (_, i) => span('ttft', i * 1000, i * 1000 + 10, i))
    expect(mergeSpans([], many, 4).map(s => s.step)).toEqual([6, 7, 8, 9])
  })

  test('appendCapped keeps the newest', () => {
    expect(appendCapped([1, 2, 3], [4, 5], 3)).toEqual([3, 4, 5])
    expect(appendCapped([], [1], 0)).toEqual([])
    expect(appendCapped([1], [], 5)).toEqual([1])
  })

  test('1500 steps and 3000 spans compute in under 200 ms', () => {
    const steps: Step[] = []
    const spans: Span[] = []
    for (let i = 1; i <= 1500; i++) {
      steps.push(step(i, { turn: Math.ceil(i / 7), parts: parts({ system: 9000, tools: 20000, tool: i * 300, assistant: i * 50 }), prompt: 29000 + i * 350, output: 400, ttftMs: 900, durationMs: 4000, answerChars: 100, argsChars: 200 }))
      spans.push(span('ttft', i * 10_000, i * 10_000 + 900, i), span('tool', i * 10_000 + 4000, i * 10_000 + 6000, i))
    }
    const events: CtxEvent[] = [{ kind: 'compact', at: steps[700]?.at ?? 0, turn: 100, step: 700, label: 'x', tokens: -1 }]
    const t0 = performance.now()
    timingBuckets(steps, spans)
    billedParts(steps, { input: 1, cacheRead: 5e8, cacheWrite: 1e7, output: 600_000, thinking: 200_000 })
    const bars = trendBars(steps, 'step', 'delta', events)
    trendBars(steps, 'turn', 'total', events)
    stripSegments(spans)
    expect(performance.now() - t0).toBeLessThan(200)
    expect(bars).toHaveLength(1500)
  })
})

describe('trend bars', () => {
  const steps = [
    step(1, { turn: 1, parts: parts({ system: 100, user: 10 }), prompt: 110, cacheRead: 55, output: 7, durationMs: 1500 }),
    step(2, { turn: 1, parts: parts({ system: 100, user: 10, tool: 50 }), prompt: 160, output: 3, durationMs: 500 }),
    step(3, { turn: 2, parts: parts({ system: 100, user: 5 }), prompt: 105, output: 1 }),
  ]

  test('step grain: totals, signed deltas, Chinese titles', () => {
    const bars = trendBars(steps, 'step', 'total')
    expect(bars.map(b => b.total)).toEqual([110, 160, 105])
    expect(bars[0]?.delta).toEqual(emptyParts())
    expect(bars[1]?.delta.tool).toBe(50)
    expect(bars[2]?.delta.tool).toBe(-50)
    expect(bars[2]?.delta.user).toBe(-5)
    expect(bars[2]?.net).toBe(-55)
    expect(bars[0]?.title).toBe('第 1 轮 · 第 1 步 · 实际 110 · 输出 7 · 缓存 50% · 时长 1.5s')
    expect(bars[0]?.durationMs).toBe(1500)
    expect(bars[2]?.durationMs).toBeUndefined()
  })

  test('turn grain: the last step of each turn, output and duration summed', () => {
    const bars = trendBars(steps, 'turn', 'total')
    expect(bars).toHaveLength(2)
    expect(bars[0]?.id).toBe('s2')
    expect(bars[0]?.steps).toBe(2)
    expect(bars[0]?.durationMs).toBe(2000)
    expect(bars[0]?.title).toContain('第 1 轮（2 步）')
    expect(bars[0]?.title).toContain('输出 10')
    expect(bars[1]?.delta.tool).toBe(-50)
  })

  test('delta mode titles carry the net change', () => {
    expect(trendBars(steps, 'step', 'delta')[1]?.title).toContain('变化 +50')
  })

  test('compaction flags from events: by time, else by step', () => {
    const byTime: CtxEvent[] = [{ kind: 'compact', at: (steps[1]?.at ?? 0) - 1, turn: 1, step: 1, label: '', tokens: -5 }]
    expect(trendBars(steps, 'step', 'total', byTime).map(b => b.isCompact)).toEqual([false, true, false])
    const byStep: CtxEvent[] = [{ kind: 'prune', at: 0, turn: 1, step: 2, label: '', tokens: -5 }]
    expect(trendBars(steps, 'step', 'total', byStep).map(b => b.isCompact)).toEqual([false, false, true])
    const inject: CtxEvent[] = [{ kind: 'inject', at: 0, turn: 1, step: 0, label: '', tokens: 5 }]
    expect(trendBars(steps, 'step', 'total', inject).some(b => b.isCompact)).toBe(false)
    expect(trendBars(steps, 'turn', 'total', byStep).map(b => b.isCompact)).toEqual([false, true])
  })

  test('estimated bars say so', () => {
    expect(trendBars([step(1, { parts: parts({ user: 2000 }) })], 'step', 'total')[0]?.title).toContain('估算 ≈2.0k')
    expect(trendBars([], 'step', 'total')).toEqual([])
  })
})

describe('formatters', () => {
  test('fmtTokens', () => {
    expect(fmtTokens(0)).toBe('0')
    expect(fmtTokens(812)).toBe('812')
    expect(fmtTokens(999.6)).toBe('1.0k')
    expect(fmtTokens(2700)).toBe('2.7k')
    expect(fmtTokens(2700, true)).toBe('≈2.7k')
    expect(fmtTokens(73_700)).toBe('73.7k')
    expect(fmtTokens(999_960)).toBe('1.0M')
    expect(fmtTokens(1_100_000)).toBe('1.1M')
    expect(fmtTokens(-1500)).toBe('-1.5k')
    expect(fmtTokens(Number.NaN)).toBe('—')
  })

  test('fmtDuration', () => {
    expect(fmtDuration(0)).toBe('0s')
    expect(fmtDuration(22)).toBe('22ms')
    expect(fmtDuration(26_600)).toBe('26.6s')
    expect(fmtDuration(269_000)).toBe('4m29s')
    expect(fmtDuration(59_970)).toBe('1m0s')
    expect(fmtDuration(3_720_000)).toBe('1h02m')
    expect(fmtDuration(Number.POSITIVE_INFINITY)).toBe('—')
  })

  test('fmtPct', () => {
    expect(fmtPct(0.0701)).toBe('7.0%')
    expect(fmtPct(0.98765, 2)).toBe('98.77%')
    expect(fmtPct(0.98765, 2, true)).toBe('98.76%')
    expect(fmtPct(1, 0)).toBe('100%')
    expect(fmtPct(Number.NaN)).toBe('—')
  })

  test('fmtWan', () => {
    expect(fmtWan(9876)).toBe('9876')
    expect(fmtWan(776_543)).toBe('77.7 万')
    expect(fmtWan(21_000)).toBe('2.1 万')
    expect(fmtWan(1_230_000_000)).toBe('12.30 亿')
  })

  test('fmtClock and dayKey are local time', () => {
    const t = new Date(2026, 9, 30, 9, 5, 7).getTime()
    expect(fmtClock(t)).toBe('09:05:07')
    expect(dayKey(t)).toBe('2026-10-30')
    expect(dayKey(new Date(2026, 0, 1, 23, 59).getTime())).toBe('2026-01-01')
    expect(fmtClock(Number.NaN)).toBe('—')
    expect(dayKey(Number.NaN)).toBe('')
  })
})

describe('head program', () => {
  const cases: Array<[string, string]> = [
    ['', ''],
    ['   ', ''],
    ['ls -la', 'ls'],
    ['git status --short', 'git'],
    ['/usr/bin/python3 -I x.py', 'python3'],
    ['./scripts/build.sh --fast', 'build.sh'],
    ['FOO=1 BAR="a b" npm test', 'npm'],
    ['sudo -u root systemctl restart x', 'systemctl'],
    ['sudo -Eu root make', 'make'],
    ['sudo FOO=1 make', 'make'],
    ['time make -j8', 'make'],
    ['nice -n 10 ffmpeg -i a b', 'ffmpeg'],
    ['env -u HOME FOO=1 node app.js', 'node'],
    ['command -v jq', 'command'],
    ['command git log', 'git'],
    ['timeout 30 curl -s https://x', 'curl'],
    ['timeout -s KILL 5s sleep 10', 'sleep'],
    ['nohup ./server &', 'server'],
    ['cd /tmp && ls', 'ls'],
    ['cd "/Users/me/my dir" && npx tsc -p .', 'npx'],
    ["cd '/a b'; git diff", 'git'],
    ['cd /tmp', 'cd'],
    ['export A=1; export B=2 && cargo build', 'cargo'],
    ['source .venv/bin/activate && pytest -q', 'pytest'],
    ['cat file | grep x | wc -l', 'cat'],
    ['grep -rn "a|b" . | head', 'grep'],
    ['echo "a && b" && rm x', 'echo'],
    ["bash -c 'cd /x && make test'", 'make'],
    ['bash -lc "FOO=1 npm run build"', 'npm'],
    ['zsh -c "time pnpm i"', 'pnpm'],
    ['sh script.sh', 'sh'],
    ['bash', 'bash'],
    ['(cd sub && make)', 'make'],
    ['{ echo a; echo b; } > out', 'echo'],
    ['2>/dev/null ls', 'ls'],
    ['> out.txt echo hi', 'echo'],
    ['# comment\nls', 'ls'],
    ['\n\n  git push', 'git'],
    ['for f in *.ts; do echo $f; done', 'shell'],
    ['if [ -f x ]; then cat x; fi', 'shell'],
    ['[[ -n $A ]] && echo y', 'shell'],
    ['$EDITOR file', 'shell'],
    ['P=/usr/bin/jq; $P .', 'jq'],
    ['! grep -q x file', 'grep'],
    ['claude plugin validate "/Users/demo/Sample Project/mod"', 'claude'],
    ['npx --yes -p typescript@5 tsc -p "/a b/tsconfig.json" 2>&1 | head -40', 'npx'],
    ['A=1', 'shell'],
    ['sudo', 'sudo'],
  ]

  test('extracts the program from each shape of shell line', () => {
    for (const [cmd, program] of cases) {
      expect(headProgram(cmd), JSON.stringify(cmd)).toBe(program)
    }
  })

  test('nested shells stop recursing', () => {
    let cmd = 'make'
    for (let i = 0; i < 10; i++) cmd = `bash -c ${JSON.stringify(cmd)}`
    expect(typeof headProgram(cmd)).toBe('string')
  })

  test('a long command parses quickly', () => {
    const cmd = 'A=1 '.repeat(5000) + 'cd x && '.repeat(50) + 'ls'
    const t0 = performance.now()
    expect(headProgram(cmd)).toBe('shell')
    expect(headProgram('cd x && '.repeat(30) + 'ls')).toBe('ls')
    expect(performance.now() - t0).toBeLessThan(200)
  })
})

describe('file ops', () => {
  const at = 5
  const op = (tool: string, input: unknown, result?: string, isError = false) =>
    fileOpsFromTool(tool, input, result, isError, at, 3, 'tu1', '/repo')

  test('lines', () => {
    expect(linesOf('')).toBe(0)
    expect(linesOf('a')).toBe(1)
    expect(linesOf('a\n')).toBe(1)
    expect(linesOf('a\nb')).toBe(2)
    expect(linesOf('\n\n')).toBe(2)
  })

  test('Read: text and images by extension', () => {
    expect(op('Read', { file_path: '/repo/a.ts' })).toEqual([{ at, step: 3, tool: 'Read', toolUseId: 'tu1', path: '/repo/a.ts', op: 'read' }])
    expect(op('Read', { file_path: '/x/shot.PNG' })[0]?.op).toBe('image')
    expect(op('Read', { file_path: '/x/p.jpeg' })[0]?.op).toBe('image')
    expect(op('Read', { file_path: '/x/p.webp' })[0]?.op).toBe('image')
    expect(op('Read', { file_path: '/x/p.svg' })[0]?.op).toBe('read')
    expect(op('Read', {})).toEqual([])
    expect(op('Read', { file_path: '/a' }, 'File does not exist.', true)[0]?.isError).toBe(true)
  })

  test('Write, Edit, MultiEdit, NotebookEdit line deltas', () => {
    expect(op('Write', { file_path: '/a', content: 'x\ny\nz\n' })[0]).toMatchObject({ op: 'write', added: 3 })
    expect(op('Edit', { file_path: '/a', old_string: 'a', new_string: 'b\nc' })[0]).toMatchObject({ op: 'edit', added: 2, removed: 1 })
    const multi = op('MultiEdit', { file_path: '/a', edits: [{ old_string: 'a\nb', new_string: 'c' }, { old_string: 'd', new_string: 'e\nf\ng' }] })
    expect(multi[0]).toMatchObject({ op: 'edit', added: 4, removed: 3 })
    expect(op('NotebookEdit', { notebook_path: '/n.ipynb', new_source: 'a\nb' })[0]).toMatchObject({ path: '/n.ipynb', op: 'edit', added: 2 })
    expect(op('NotebookEdit', { notebook_path: '/n.ipynb', edit_mode: 'delete', new_source: '' })[0]?.added).toBe(0)
  })

  test('Grep and Glob: path or cwd, hits when parseable', () => {
    expect(op('Grep', { pattern: 'x', path: '/repo/src' }, 'Found 3 files\na\nb\nc')[0]).toMatchObject({ op: 'search', path: '/repo/src', hits: 3 })
    expect(op('Glob', { pattern: '*.ts' }, '/repo/a.ts\n/repo/b.ts')[0]).toMatchObject({ path: '/repo', hits: 2 })
    expect(op('Grep', { pattern: 'x' }, 'No matches found')[0]?.hits).toBe(0)
    expect(op('Grep', { pattern: 'x' }, undefined)[0]?.hits).toBeUndefined()
    expect(op('Grep', { pattern: 'x' }, 'boom', true)[0]?.hits).toBeUndefined()
    expect(op('Bash', { command: 'ls' })).toEqual([])
  })

  test('search hits', () => {
    expect(searchHits('')).toBeUndefined()
    expect(searchHits('Found 12 lines\n...')).toBe(12)
    expect(searchHits('No files found')).toBe(0)
    expect(searchHits('a.ts:3\nb.ts:4')).toBe(7)
    expect(searchHits('a.ts:10:const x\nb.ts:2:y')).toBe(2)
    expect(searchHits('/a\n/b\n(Results are truncated)')).toBe(2)
  })

  test('relative paths', () => {
    expect(relPath('/repo/src/a.ts', '/repo')).toBe('src/a.ts')
    expect(relPath('/repo/src/a.ts', '/repo/')).toBe('src/a.ts')
    expect(relPath('/repository/a', '/repo')).toBe('/repository/a')
    expect(relPath('/a', undefined)).toBe('/a')
  })
})

describe('commands', () => {
  const cmd = (input: unknown, result?: string, isError = false, ms?: number) =>
    commandFromTool(input, result, isError, 10, 2, 'tu9', ms)

  test('ok with description, program and duration', () => {
    const c = cmd({ command: 'cd /x && npm test', description: '跑测试' }, 'all passed\n', false, 1234)
    expect(c).toEqual({
      at: 10,
      step: 2,
      toolUseId: 'tu9',
      command: 'cd /x && npm test',
      description: '跑测试',
      program: 'npm',
      durationMs: 1234,
      status: 'ok',
      outputPreview: 'all passed',
    })
  })

  test('failed with an exit code', () => {
    const c = cmd({ command: 'false' }, 'Exit code 1\nboom', true)
    expect(c.status).toBe('failed')
    expect(c.exitCode).toBe(1)
    expect(cmd({ command: 'x' }, 'Exit code 2').status).toBe('failed')
    expect(cmd({ command: 'x' }, 'Exit code 0').status).toBe('ok')
  })

  test('background by argument or by result text', () => {
    expect(cmd({ command: 'sleep 100', run_in_background: true }, 'Command running in background with ID: b1').status).toBe('background')
    expect(cmd({ command: 'sleep 100' }, 'Command running in background with ID: b2', true).status).toBe('background')
    expect(cmd({ command: 'sleep 100', run_in_background: true }).status).toBe('background')
  })

  test('running while there is no result; denied by the person', () => {
    expect(cmd({ command: 'make' }).status).toBe('running')
    expect(cmd({ command: 'rm -rf x' }, "The user doesn't want to proceed with this tool use.", true).status).toBe('denied')
  })

  test('output preview is capped', () => {
    const c = cmd({ command: 'yes' }, 'y\n'.repeat(10_000))
    expect(c.outputPreview?.length).toBe(1500)
    // a heredoc write is kept to its first 2,000 characters, and coloured output loses its escapes
    expect(cmd({ command: `cat > f <<EOF\n${'x'.repeat(9000)}\nEOF` }, '').command.length).toBe(2000)
    expect(cmd({ command: 'npm test' }, '\u001b[32mPASS\u001b[0m ok').outputPreview).toBe('PASS ok')
    expect(cmd({ command: 'true' }, '').outputPreview).toBeUndefined()
  })

  test('junk input', () => {
    const c = cmd(null)
    expect(c.command).toBe('')
    expect(c.program).toBe('')
  })
})

test('every category has a label in the stacking order', () => {
  expect(CATS).toHaveLength(7)
})
