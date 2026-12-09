import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  AUTO_MEMORY_SKILL,
  COMPACTION_EXCERPT_CHARS,
  budgetState,
  estimateTokens,
  extractMessageText,
  formatCompactionSummary,
  formatSubagentResult,
  formatToolCall,
  formatToolResult,
  nextLockRetryDelay,
  nextRetryDelay,
  resolveSummarizeRoute,
  rolloutWindowState,
  summaryTargetBytes,
  summaryTargetChars,
  COMPACTION_EXCERPT_MIN_CHARS,
  SUBAGENT_EXCERPT_CHARS,
  SUBAGENT_EXCERPT_MIN_CHARS,
  TOOL_DIGEST_ENTRY_CHARS,
  truncateToTokens
} from '../lib/automation.js'

function resolved(overrides = {}) {
  return {
    summarizeProvider: '',
    summarizeModel: '',
    ...overrides
  }
}

test('resolveSummarizeRoute prefers explicit provider/model config', () => {
  const route = resolveSummarizeRoute(resolved({ summarizeProvider: 'p', summarizeModel: 'm' }), {
    agentDefaultModel: { currentSelection: () => ({ provider: 'other', model: 'other' }) },
    settings: { describe: () => [{ ns: 'agent-default-model', value: { provider: 's', model: 's' } }] }
  })
  assert.deepEqual(route, { provider: 'p', model: 'm' })
})

test('resolveSummarizeRoute falls back to the agentDefaultModel service', () => {
  const route = resolveSummarizeRoute(resolved(), {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }) },
    settings: { describe: () => [{ ns: 'agent-default-model', value: { provider: 's', model: 's' } }] }
  })
  assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
})

test('resolveSummarizeRoute ignores a throwing agentDefaultModel service', () => {
  const route = resolveSummarizeRoute(resolved(), {
    agentDefaultModel: { currentSelection: () => { throw new Error('agent-scoped') } },
    settings: { describe: () => [{ ns: 'agent-default-model', value: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } }] }
  })
  assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
})

test('resolveSummarizeRoute falls back to the agent-default-model settings namespace', () => {
  const route = resolveSummarizeRoute(resolved(), {
    agentDefaultModel: undefined,
    settings: { describe: () => [{ ns: 'agent-default-model', value: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' } }] }
  })
  assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
})

test('resolveSummarizeRoute reads the namespace via describe() on DSH 0.1.7 (no settings.get)', () => {
  // DSH 0.1.7-rc.1 replaced the settings provider and dropped `get()`: the value
  // is only reachable through the descriptors returned by `describe()`.
  const route = resolveSummarizeRoute(resolved(), {
    agentDefaultModel: undefined,
    settings: {
      describe: () => [
        { ns: 'locale', value: {} },
        { ns: 'agent-default-model', value: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } }
      ]
    }
  })
  assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
})

test('resolveSummarizeRoute returns undefined when no route is available', () => {
  assert.equal(resolveSummarizeRoute(resolved(), { agentDefaultModel: undefined, settings: undefined }), undefined)
  assert.equal(resolveSummarizeRoute(resolved(), { agentDefaultModel: { currentSelection: () => undefined }, settings: { describe: () => [] } }), undefined)
})

test('extractMessageText reads user/message data.content directly', () => {
  const data = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }, { type: 'text', text: '世界' }] }
  assert.equal(extractMessageText(data), '你好\n世界\n')
})

test('extractMessageText unwraps assistant/message data.message nesting', () => {
  // Regression: assistant/message stores the message record at data.message;
  // reading data.content alone silently dropped every assistant reply.
  const data = {
    turn: 1,
    step: 2,
    message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回复内容' }] }
  }
  assert.equal(extractMessageText(data), '回复内容\n')
})

test('extractMessageText ignores tool-call blocks and malformed data', () => {
  const data = {
    message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'c1' }, { type: 'text', text: 'only text' }] }
  }
  assert.equal(extractMessageText(data), 'only text\n')
  assert.equal(extractMessageText(undefined), '')
  assert.equal(extractMessageText(null), '')
  assert.equal(extractMessageText('not-an-object'), '')
  assert.equal(extractMessageText({ content: 'not-an-array' }), '')
})

test('formatToolCall digests a tool call into one bounded line', () => {
  // Real whitespace in the raw argument JSON is collapsed to keep one line per call.
  const line = formatToolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{\n  "command": "npm test"\n}' })
  assert.equal(line, '[tool] bash { "command": "npm test" }')
  // Arguments are flattened and clipped so one entry cannot dominate the turn.
  const long = formatToolCall({ name: 'bash', arguments: 'x'.repeat(TOOL_DIGEST_ENTRY_CHARS * 2) })
  assert.ok(long.length < TOOL_DIGEST_ENTRY_CHARS * 2, 'long arguments are clipped')
  assert.ok(long.endsWith('…'))
  assert.equal(formatToolCall({ name: 'bash' }), '[tool] bash')
  assert.equal(formatToolCall({ name: '' }), '')
  assert.equal(formatToolCall(undefined), '')
  assert.equal(formatToolCall(null), '')
  assert.equal(formatToolCall('not-an-object'), '')
})

test('formatToolResult reports status and the reason or first text block', () => {
  const ok = formatToolResult({
    turn: 1,
    step: 1,
    message: { id: 't1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: '6 passing\n0 failing' }] }
  })
  assert.equal(ok, '[tool result] ok: 6 passing 0 failing')
  const failed = formatToolResult({
    message: { id: 't2', role: 'tool', source: { kind: 'tool', callId: 'c2' }, content: [], isError: true },
    error: { name: 'ToolError', code: 'E_TIMEOUT', reason: 'timed out after 60s' }
  })
  assert.equal(failed, '[tool result] error: timed out after 60s')
  // An error result without a reason still names the status.
  assert.equal(formatToolResult({ message: { content: [], isError: true } }), '[tool result] error')
  assert.equal(formatToolResult({ message: { content: [] } }), '[tool result] ok')
  assert.equal(formatToolResult(undefined), '')
  assert.equal(formatToolResult('not-an-object'), '')
})

test('formatCompactionSummary bounds the recap and names the shadowed cost', () => {
  const body = formatCompactionSummary({
    summary: [{ type: 'text', text: 'x'.repeat(COMPACTION_EXCERPT_MIN_CHARS) }],
    shadowedTokenCount: 12345,
    shadowedSeqs: [1, 2, 3]
  })
  assert.ok(body.startsWith('[compaction summary (shadowed ~12345 tokens)]\n'))
  assert.ok(formatCompactionSummary({
    summary: [{ type: 'text', text: 'y'.repeat(COMPACTION_EXCERPT_CHARS * 2) }]
  }).length < COMPACTION_EXCERPT_CHARS + 40)
  // Without a token count the marker still identifies the block.
  assert.ok(formatCompactionSummary({ summary: [{ type: 'text', text: 'z'.repeat(COMPACTION_EXCERPT_MIN_CHARS) }] })
    .startsWith('[compaction summary]\n'))
  assert.equal(formatCompactionSummary({ summary: [{ type: 'text', text: 'too short' }] }), '')
  assert.equal(formatCompactionSummary({ summary: [] }), '')
  assert.equal(formatCompactionSummary({}), '')
  assert.equal(formatCompactionSummary(undefined), '')
})

test('formatSubagentResult bounds a settled child\u2019s final answer', () => {
  const body = formatSubagentResult({
    id: 'child-1',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'x'.repeat(SUBAGENT_EXCERPT_MIN_CHARS) }]
  })
  assert.ok(body.startsWith('[subagent result (completed)]\n'))
  assert.ok(body.includes('x'.repeat(SUBAGENT_EXCERPT_MIN_CHARS)))
  // Over-long answers are clipped so one child cannot dominate a rollout file.
  assert.ok(formatSubagentResult({
    lastAssistantMessage: [{ type: 'text', text: 'y'.repeat(SUBAGENT_EXCERPT_CHARS * 2) }]
  }).length < SUBAGENT_EXCERPT_CHARS + 40)
  assert.equal(formatSubagentResult({ lastAssistantMessage: [{ type: 'text', text: 'too short' }] }), '')
  assert.equal(formatSubagentResult({ lastAssistantMessage: [] }), '')
  assert.equal(formatSubagentResult({}), '')
  assert.equal(formatSubagentResult(undefined), '')
  assert.equal(formatSubagentResult(null), '')
})

test('estimateTokens prices CJK per character and Latin per four', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('\u4e2d\u6587\u8bb0\u5fc6'), 4)
  // Mixed text: 4 Latin chars (1 token) + 2 wide chars (2 tokens).
  assert.equal(estimateTokens('abcd\u4e2d\u6587'), 3)
})

test('truncateToTokens keeps whole lines and respects the budget', () => {
  const text = 'line one\nline two\nline three\n'
  assert.equal(truncateToTokens(text, 1000), text)
  const trimmed = truncateToTokens(text, 5)
  assert.ok(estimateTokens(trimmed) <= 5, 'must stay inside the budget')
  assert.ok(!trimmed.endsWith('lin'), 'must not cut a line in half when a boundary is available')
  assert.equal(truncateToTokens(text, 0), '')
  assert.equal(truncateToTokens(text, -1), '')
})

test('AUTO_MEMORY_SKILL advertises proactive memory behavior', () => {
  assert.equal(AUTO_MEMORY_SKILL.name, 'auto-memory')
  assert.equal(typeof AUTO_MEMORY_SKILL.description, 'string')
  assert.ok(AUTO_MEMORY_SKILL.description.includes('自动'))
  assert.equal(typeof AUTO_MEMORY_SKILL.whenToUse, 'string')
  const content = AUTO_MEMORY_SKILL.content
  assert.ok(content.includes('memory_add'))
  assert.ok(content.includes('memory_search'))
  assert.ok(content.includes('memory_update'))
  assert.ok(content.includes('memory_delete'))
  assert.ok(content.includes('memory_read'))
  assert.ok(content.includes('何时写入'))
  assert.ok(content.includes('何时读取'))
  assert.ok(content.includes('tags'))
})

test('server entry retains the runtime definitions required by apply', async () => {
  const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')

  assert.match(source, /export const Config = z\.object\(/)
  assert.match(source, /summarizeDebounceMs: z\.number\(\)\.step\(1\)\.min\(0\)\.default\(DEFAULT_SUMMARIZE_DEBOUNCE_MS\)/)
  for (const name of ['resolveConfig', 'dshHome', 'isRootSession', 'extractTurnText', 'journalChangeText']) {
    assert.match(source, new RegExp(`function ${name}\\b`), `${name} must remain defined in the server entry`)
  }
  for (const name of ['MIN_TURN_BYTES', 'MAX_TURN_INPUT_BYTES', 'DEFAULT_SUMMARIZE_DEBOUNCE_MS', 'CONSOLIDATE_INTERVAL_MS', 'LLM_TIMEOUT_MS', 'MAX_ROLLOUT_FILES']) {
    assert.match(source, new RegExp(`const ${name}\\b`), `${name} must remain defined in the server entry`)
  }
  // The turn extractor must keep folding tool events into the distill input:
  // reading only message events drops every trace of what the turn executed.
  assert.match(source, /event\.type === 'tool\/call'/, 'tool/call events must be digested')
  assert.match(source, /event\.type === 'tool\/result'/, 'tool/result events must be digested')
  assert.match(source, /\[tool activity\]/, 'the digest must be marked in the distill input')
})

test('nextLockRetryDelay schedules bounded re-acquisition attempts', () => {
  // Cumulative delays put the third attempt (15+30+60 = 105s) past the 60s
  // stale window in the worst case, then the schedule stops.
  assert.equal(nextLockRetryDelay(0), 15_000)
  assert.equal(nextLockRetryDelay(1), 30_000)
  assert.equal(nextLockRetryDelay(2), 60_000)
  assert.equal(nextLockRetryDelay(3), 120_000)
  assert.equal(nextLockRetryDelay(4), null)
  assert.equal(nextLockRetryDelay(-1), null)
})

test('nextRetryDelay widens the delay and then gives up', () => {
  assert.equal(nextRetryDelay(1), 30_000)
  assert.equal(nextRetryDelay(2), 60_000)
  assert.equal(nextRetryDelay(3), 120_000)
  assert.equal(nextRetryDelay(4), null)
  assert.equal(nextRetryDelay(0), null)
})

test('budgetState flags the high-water mark and an over-budget summary', () => {
  const atWater = budgetState(14_400, 16_000)
  assert.equal(atWater.ratio, 0.9)
  assert.equal(atWater.highWater, true)
  assert.equal(atWater.overBudget, false)
  assert.equal(budgetState(17_000, 16_000).overBudget, true)
  assert.equal(budgetState(1_000, 16_000).highWater, false)
})

test('rolloutWindowState reports files beyond the consolidation window', () => {
  assert.deepEqual(rolloutWindowState(18, 64), { files: 18, limit: 64, overflow: false })
  assert.deepEqual(rolloutWindowState(65, 64), { files: 65, limit: 64, overflow: true })
  assert.deepEqual(rolloutWindowState(Number.NaN, 0), { files: 0, limit: 1, overflow: false })
})

test('summaryTargetBytes keeps the merge under the high-water mark', () => {
  assert.equal(summaryTargetBytes(16_000), 14_400)
  assert.equal(summaryTargetBytes(20_000), 18_000)
  // Tiny or broken budgets still produce a usable target instead of 0.
  assert.equal(summaryTargetBytes(512), 1024)
  assert.equal(summaryTargetBytes(Number.NaN), 1024)
})

test('summaryTargetChars converts the byte target with the CJK worst case', () => {
  // 16,000 B budget -> 14,400 B target -> 4,560 chars (5% margin over 4,800).
  assert.equal(summaryTargetChars(16_000), 4560)
  assert.equal(summaryTargetChars(24_000), 6840)
  // The 1 KiB floor still leaves a usable character budget.
  assert.equal(summaryTargetChars(512), 512)
  assert.equal(summaryTargetChars(Number.NaN), 512)
})
