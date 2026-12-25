/**
 * Live cache probe: sends one long prefix twice and checks that the Harness
 * usage split (uncached input + cacheRead) matches what Mistral reports.
 * Not part of `npm test`.
 *
 *   node test/cache.test.mjs
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const holder = {}
const ctx = {
  get() { return undefined },
  llm: { registerAdapter(_providers, adapter) { holder.adapter = adapter; return () => {} } },
  effect(fn) { fn() },
  inject() {},
}
apply(ctx, {})

const system = Array.from({ length: 180 }, (_, index) => `Stable cache paragraph ${index}: the quick brown fox jumps over the lazy dog while the harness keeps this prefix identical.`).join('\n')

async function call(messages) {
  const chunks = []
  for await (const chunk of holder.adapter.stream({
    provider: 'mistral-vibe',
    model: 'deepseek-v4-1-flash-1017',
    reasoningEffort: 'off',
    maxTokens: 16,
    sessionId: 'cache-probe-session',
    system,
    messages,
  })) chunks.push(chunk)
  return {
    text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
    usage: chunks.find(chunk => chunk.type === 'usage')?.usage,
  }
}

const first = await call([{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: first' }] }])
console.log('first usage:', JSON.stringify(first.usage))
assert.ok(first.usage !== undefined)

const second = await call([
  { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: first' }] },
  { role: 'assistant', content: [{ type: 'text', text: first.text }] },
  { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: second' }] },
])
console.log('second usage:', JSON.stringify(second.usage))
assert.ok(second.usage !== undefined)
const input = second.usage.inputTokens
const cached = second.usage.cacheReadTokens ?? 0
const total = second.usage.totalTokens
console.log('split:', JSON.stringify({ input, cached, output: second.usage.outputTokens, total, cacheHit: cached / (input + cached) }))
assert.ok(cached > 0, 'the repeated prefix is cached')
assert.equal(input + cached + second.usage.outputTokens, total, 'input excludes the cached prefix')
assert.ok(cached / (input + cached) > 0.5, 'most of the prompt is served from cache')
console.log('CACHE OK')
