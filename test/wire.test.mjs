import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCatalogue,
  defaultEffortOf,
  deltaContent,
  errorFromResponse,
  fallbackVibeModels,
  flattenText,
  loadVibeCatalogue,
  readSse,
  resolveEntry,
  toMistralMessages,
  usageFrom,
} from '../lib/wire.js'

const caps = extra => ({ completion_chat: true, function_calling: true, vision: true, reasoning: true, audio: false, embedding: false, ...extra })

const API_MODELS = [
  { id: 'mistral-large-4', name: 'mistral-large-4', max_context_length: 1048576, capabilities: caps({}) },
  { id: 'mistral-large-4-0', name: 'mistral-large-4', max_context_length: 1048576, capabilities: caps({}) },
  { id: 'mistral-large-latest', name: 'mistral-large-4', max_context_length: 1048576, capabilities: caps({}) },
  { id: 'mistral-5-flash', name: 'mistral-5-flash', max_context_length: 1048576, capabilities: caps({}) },
  { id: 'mistral-5-0-flash', name: 'mistral-5-flash', max_context_length: 1048576, capabilities: caps({}) },
  { id: 'mistral-medium-latest', name: 'mistral-medium-latest', max_context_length: 262144, capabilities: caps({}) },
  { id: 'mistral-medium', name: 'mistral-medium-latest', max_context_length: 262144, capabilities: caps({}) },
  { id: 'mistral-small-2603', name: 'mistral-small-2603', max_context_length: 262144, capabilities: caps({}) },
  { id: 'mistral-small-latest', name: 'mistral-small-2603', max_context_length: 262144, capabilities: caps({}) },
  { id: 'zai-glm-5-3', name: 'zai-glm-5-3', max_context_length: 1048576, capabilities: caps({ vision: false }) },
  { id: 'deepseek-v4-1-flash-1017', name: 'deepseek-v4-1-flash-1017', max_context_length: 1048576, capabilities: caps({}) },
  { id: 'ministral-3b-latest', name: 'ministral-3b-2512', max_context_length: 131072, capabilities: caps({ reasoning: false }) },
  { id: 'voxtral-small-2507', name: 'voxtral-small-2507', max_context_length: 32768, capabilities: caps({ reasoning: false, audio: true }) },
  { id: 'codestral-embed', name: 'codestral-embed', max_context_length: 8192, capabilities: caps({ completion_chat: false, embedding: true }) },
]

const cacheRow = (id, label, aliases, reasoning, vision = true, publisher = 'mistral', recommended = false, context = 1048576) => ({
  id, label, aliases, publisher, recommended, max_context_length: context,
  parameters: { temperature: 1, reasoning },
  capabilities: { completion_chat: true, function_calling: true, vision },
})

const VIBE_MODELS = [
  cacheRow('mistral-large-4-0', 'Mistral Large 4', ['mistral-large-4'], ['low', 'medium', 'high'], true, 'mistral', true),
  cacheRow('mistral-5-0-flash', 'Mistral 5 Flash (Preview)', ['mistral-5-flash'], ['low', 'high', 'max']),
  cacheRow('mistral-medium-latest', 'Mistral Medium 3.5', ['mistral-medium', 'mistral-medium-3.5'], ['none', 'high'], true, 'mistral', false, 262144),
  cacheRow('zai-glm-5-3', 'GLM 5.3 (Mistral Hosted)', ['glm-5-3'], ['low', 'high', 'max'], false, 'zai'),
  cacheRow('deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash (Mistral Hosted)', [], ['none', 'low', 'high', 'max'], true, 'deepseek'),
]

test('catalogue keeps one entry per real model and resolves aliases', () => {
  const catalogue = buildCatalogue({ apiModels: API_MODELS, vibeModels: VIBE_MODELS, config: {} })
  const ids = catalogue.entries.map(entry => entry.id)
  assert.ok(ids.includes('mistral-large-4'))
  assert.ok(ids.includes('mistral-5-flash'))
  assert.ok(ids.includes('mistral-medium-latest'))
  assert.ok(ids.includes('mistral-small-2603'))
  assert.ok(ids.includes('zai-glm-5-3'))
  assert.ok(ids.includes('deepseek-v4-1-flash-1017'))
  assert.equal(ids.includes('ministral-3b-latest'), false)
  assert.equal(ids.includes('voxtral-small-2507'), false)
  assert.equal(ids.includes('codestral-embed'), false)

  assert.equal(resolveEntry(catalogue, 'mistral-large-4-0').id, 'mistral-large-4')
  assert.equal(resolveEntry(catalogue, 'mistral-large-latest').id, 'mistral-large-4')
  assert.equal(resolveEntry(catalogue, 'mistral-5-0-flash').id, 'mistral-5-flash')
  assert.equal(resolveEntry(catalogue, 'mistral-small-latest').id, 'mistral-small-2603')
  assert.equal(resolveEntry(catalogue, 'glm-5-3').id, 'zai-glm-5-3')

  const large = resolveEntry(catalogue, 'mistral-large-4')
  assert.equal(large.contextWindow, 1048576)
  assert.deepEqual(large.efforts, ['low', 'medium', 'high'])
  assert.equal(large.defaultEffort, 'high')
  assert.equal(large.vision, true)

  const deepseek = resolveEntry(catalogue, 'deepseek-v4-1-flash-1017')
  assert.deepEqual(deepseek.efforts, ['off', 'low', 'high', 'max'])
  assert.equal(deepseek.defaultEffort, 'high')

  assert.equal(resolveEntry(catalogue, 'zai-glm-5-3').vision, false)
})

test('excluded models and explicit includes are honoured', () => {
  const catalogue = buildCatalogue({
    apiModels: API_MODELS,
    vibeModels: VIBE_MODELS,
    config: { excludeModels: ['mistral-small-2603'], includeModels: ['ministral-3b-latest'] },
  })
  const ids = catalogue.entries.map(entry => entry.id)
  assert.equal(ids.includes('mistral-small-2603'), false)
  assert.ok(ids.includes('ministral-3b-2512'))
})

test('the newest Vibe cache entry wins', () => {
  const old = { stored_at_timestamp: 1, payload: { models: [{ id: 'old-model' }] } }
  const fresh = { stored_at_timestamp: 2, payload: { models: [{ id: 'new-model' }] } }
  const models = loadVibeCatalogue(JSON.stringify({ a: old, b: fresh }))
  assert.deepEqual(models.map(model => model.id), ['new-model'])
})

test('fallback catalogue is usable offline', () => {
  const catalogue = buildCatalogue({ apiModels: [], vibeModels: fallbackVibeModels(), config: {} })
  assert.ok(catalogue.entries.length >= 8)
  assert.ok(catalogue.entries.some(entry => entry.id === 'deepseek-v4-1-flash-1017'))
})

test('transcript conversion merges the system prompt and replays tool calls', async () => {
  const options = {
    system: 'SYS',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'DEV' }] },
      { role: 'user', content: 'plain' },
      {
        role: 'assistant',
        source: { provider: 'mistral-vibe' },
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: 'tool-1', name: 'get_time', arguments: '{"city":"Hanoi"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'tool-1',
        content: [
          { type: 'text', text: '12:00' },
          { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
    ],
  }
  const messages = await toMistralMessages(options, {
    readImage: async () => ({ data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png' }),
    imageTarget: () => ({ width: 1, height: 1, maxImageBytes: 1024, imageTargetBytes: 768 }),
    replayReasoning: () => true,
  })
  assert.equal(messages[0].role, 'system')
  assert.equal(messages[0].content, 'SYS\n\nDEV')
  assert.deepEqual(messages[1], { role: 'user', content: 'plain' })
  assert.equal(messages[2].role, 'assistant')
  assert.equal(messages[2].tool_calls[0].id, 'tool-1')
  assert.equal(messages[2].tool_calls[0].function.name, 'get_time')
  assert.ok(Array.isArray(messages[2].content))
  assert.ok(messages[2].content.some(chunk => chunk.type === 'thinking'))
  assert.equal(messages[3].role, 'tool')
  assert.equal(messages[3].tool_call_id, 'tool-1')
  assert.equal(messages[3].content, '12:00')
  assert.equal(messages[4].role, 'user')
  assert.ok(Array.isArray(messages[4].content))
  assert.ok(messages[4].content.some(part => part.type === 'image_url'))
  assert.match(messages[4].content[0].text, /tool result/i)
})

test('a model without vision turns image blocks into text', async () => {
  const messages = await toMistralMessages({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'shot.png' } },
      ],
    }],
  }, { allowImages: false, readImage: async () => ({ data: Uint8Array.from([1]), mediaType: 'image/png' }) })
  assert.equal(messages[0].role, 'user')
  assert.equal(typeof messages[0].content, 'string')
  assert.match(messages[0].content, /no vision/)
})

test('SSE parsing yields every payload and stops at DONE', async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"He"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":[{"type":"thinking","thinking":[{"type":"text","text":"why"}]}]}}]}\n\n',
    'data: {"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
    'data: [DONE]\n\n',
  ]
  const body = {
    getReader() {
      let index = 0
      return {
        async read() {
          return index < chunks.length ? { done: false, value: Buffer.from(chunks[index++]) } : { done: true, value: undefined }
        },
        async cancel() {},
      }
    },
  }
  const events = []
  for await (const event of readSse(body)) events.push(event)
  assert.equal(events.length, 4)
  assert.equal(deltaContent(events[0].value.choices[0].delta).text, 'He')
  assert.equal(deltaContent(events[1].value.choices[0].delta).reasoning, 'why')
  assert.equal(events[2].value.usage.total_tokens, 5)
  assert.equal(events[3].done, true)
})

test('usage and provider errors map to the Harness shapes', () => {
  assert.deepEqual(usageFrom({
    prompt_tokens: 10,
    completion_tokens: 4,
    total_tokens: 14,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 2 },
  }), { inputTokens: 4, outputTokens: 4, totalTokens: 14, cacheReadTokens: 6, reasoningTokens: 2 })

  const info = errorFromResponse(429, JSON.stringify({ message: 'slow down', code: 'rate_limited' }), {
    get: name => name === 'retry-after' ? '2' : undefined,
  })
  assert.equal(info.status, 429)
  assert.equal(info.code, 'rate_limited')
  assert.equal(info.retryAfterMs, 2000)
})

test('small helpers keep their contracts', () => {
  assert.equal(defaultEffortOf(['off', 'low', 'high', 'max']), 'high')
  assert.equal(defaultEffortOf(['low', 'max']), 'low')
  assert.equal(flattenText([{ type: 'text', text: 'a' }, { type: 'image', attachment: { name: 'x.png' } }], { notes: true }), 'a\n[image: x.png]\n')
})
