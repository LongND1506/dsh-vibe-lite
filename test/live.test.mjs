/**
 * Live end-to-end probe: drives the real adapter against api.mistral.ai using
 * whatever credential the machine already has. Not part of `npm test`.
 *
 *   node test/live.test.mjs
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const assemblerUrl = process.env.DSH_ASSEMBLER_URL
const BlockAssembler = assemblerUrl === undefined
  ? undefined
  : (await import(assemblerUrl)).BlockAssembler

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const attachments = {
  async readImageRequest() {
    return { data: PNG, mediaType: 'image/png', width: 1, height: 1 }
  },
}
const credentials = {
  async resolve() { return undefined },
  async set() {},
}
const holder = {}
const ctx = {
  get(name) {
    if (name === 'credentials') return credentials
    if (name === 'attachments') return attachments
    return undefined
  },
  llm: {
    registerAdapter(providers, adapter) {
      holder.providers = providers
      holder.adapter = adapter
      return () => {}
    },
  },
  effect(fn) { fn() },
  inject() {},
}

apply(ctx, {})

async function collect(options) {
  const chunks = []
  for await (const chunk of holder.adapter.stream(options)) chunks.push(chunk)
  return chunks
}

function textOf(chunks) {
  return chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
}

function checkShape(chunks) {
  const open = new Set()
  let finished = false
  let usageSeen = false
  for (const chunk of chunks) {
    assert.equal(finished, false, 'nothing follows finish')
    if (chunk.type === 'block-start') open.add(chunk.index)
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
      assert.ok(open.has(chunk.index), `delta ${chunk.index} has an open block`)
      assert.ok(Number.isSafeInteger(chunk.index) && chunk.index >= 0)
    }
    if (chunk.type === 'block-end') {
      assert.ok(open.delete(chunk.index), `block-end ${chunk.index} matches a start`)
      if (chunk.block.type === 'tool-call') assert.ok(chunk.block.id.length > 0)
    }
    if (chunk.type === 'usage') { usageSeen = true; continue }
    if (chunk.type === 'finish') {
      assert.equal(open.size, 0, 'every block is closed before finish')
      if (usageSeen) assert.ok(chunks.indexOf(chunk) > 0)
      finished = true
    }
  }
  assert.equal(finished, true, 'stream finishes')
}

function assemble(chunks) {
  if (BlockAssembler === undefined) return undefined
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler.blocks()
}

const models = await holder.adapter.listModels('mistral-vibe')
console.log('models:', models.map(model => model.id).join(', '))
assert.ok(models.length >= 5)
assert.ok(models.some(model => model.id === 'deepseek-v4-1-flash-1017'))
assert.equal(models.some(model => model.id === 'ministral-3b-latest'), false)

const resolved = await holder.adapter.resolveModel('mistral-vibe', 'deepseek-v4-1-flash-1017')
console.log('resolved:', JSON.stringify(resolved))
assert.equal(resolved.context.contextWindow, 1048576)
assert.ok(resolved.reasoning.efforts.some(effort => effort.id === 'max'))

const plain = await collect({
  provider: 'mistral-vibe',
  model: 'deepseek-v4-1-flash-1017',
  reasoningEffort: 'none',
  maxTokens: 32,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: ok' }] }],
})
checkShape(plain)
const plainBlocks = assemble(plain)
if (plainBlocks !== undefined) {
  assert.equal(plainBlocks.length, 1)
  assert.equal(plainBlocks[0].type, 'text')
}
console.log('text reply:', JSON.stringify(textOf(plain)), 'usage:', JSON.stringify(plain.find(chunk => chunk.type === 'usage')?.usage))
assert.ok(textOf(plain).toLowerCase().includes('ok'))

const image = await collect({
  provider: 'mistral-vibe',
  model: 'deepseek-v4-1-flash-1017',
  reasoningEffort: 'none',
  maxTokens: 32,
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'What is in this 1x1 image? Answer in one short sentence.' },
      { type: 'image', attachment: { attachmentId: 'probe', mediaType: 'image/png', bytes: PNG.byteLength, width: 1, height: 1, name: 'probe.png' } },
    ],
  }],
})
checkShape(image)
const imageBlocks = assemble(image)
if (imageBlocks !== undefined) assert.ok(imageBlocks.some(block => block.type === 'text' && block.text.length > 0))
console.log('image reply:', JSON.stringify(textOf(image)))
assert.ok(textOf(image).length > 0)

const tool = await collect({
  provider: 'mistral-vibe',
  model: 'mistral-large-4',
  reasoningEffort: 'high',
  maxTokens: 200,
  tools: [{
    name: 'get_time',
    description: 'Get the local time for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Call get_time for Hanoi. Do not answer in text.' }] }],
})
checkShape(tool)
const toolBlocks = assemble(tool)
if (toolBlocks !== undefined) {
  const block = toolBlocks.find(entry => entry.type === 'tool-call')
  assert.equal(block.name, 'get_time')
  assert.doesNotThrow(() => JSON.parse(block.arguments))
}
const call = tool.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')?.block
console.log('tool call:', JSON.stringify(call))
assert.equal(call.name, 'get_time')
assert.doesNotThrow(() => JSON.parse(call.arguments))
assert.equal(tool.at(-1).reason.kind, 'tool-calls')

const roundTrip = await collect({
  provider: 'mistral-vibe',
  model: 'mistral-large-4',
  reasoningEffort: 'high',
  maxTokens: 64,
  tools: [{
    name: 'get_time',
    description: 'Get the local time for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Call get_time for Hanoi.' }] },
    {
      role: 'assistant',
      source: { provider: 'mistral-vibe', model: 'mistral-large-4' },
      content: [{ type: 'tool-call', id: call.id, name: 'get_time', arguments: call.arguments }],
    },
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'Hanoi local time is 12:00.' }] },
  ],
})
checkShape(roundTrip)
console.log('tool round-trip:', JSON.stringify(textOf(roundTrip)))
assert.ok(textOf(roundTrip).length > 0)

const toolImage = await collect({
  provider: 'mistral-vibe',
  model: 'deepseek-v4-1-flash-1017',
  reasoningEffort: 'none',
  maxTokens: 64,
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Read the image returned by the tool and describe it in one sentence.' }] },
    {
      role: 'assistant',
      source: { provider: 'mistral-vibe', model: 'deepseek-v4-1-flash-1017' },
      content: [{ type: 'tool-call', id: 'tool-image-1', name: 'read_image', arguments: '{"path":"probe.png"}' }],
    },
    {
      role: 'tool',
      toolCallId: 'tool-image-1',
      content: [
        { type: 'text', text: 'Image loaded.' },
        { type: 'image', attachment: { attachmentId: 'tool-image', mediaType: 'image/png', bytes: PNG.byteLength, width: 1, height: 1, name: 'probe.png' } },
      ],
    },
  ],
})
checkShape(toolImage)
console.log('tool image reply:', JSON.stringify(textOf(toolImage)))
assert.ok(textOf(toolImage).length > 0)

console.log('LIVE OK')
