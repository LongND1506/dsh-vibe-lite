/**
 * dsh-vibe-lite — pure wire helpers.
 *
 * Everything in this module is dependency-free and side-effect-free except
 * reading image bytes through the callback the adapter supplies. It turns the
 * Harness transcript into Mistral chat messages, builds the model catalogue
 * from the Vibe CLI cache plus `/v1/models`, and parses the SSE stream.
 */
import { Buffer } from 'node:buffer'

export const PROVIDER = 'mistral-vibe'
export const DISPLAY_NAME = 'Mistral Vibe'
export const DEFAULT_BASE_URL = 'https://api.mistral.ai/v1'
export const DEFAULT_MAX_OUTPUT_TOKENS = 32768
export const DEFAULT_MAX_CONTEXT = 262144

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_NAMES = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

/**
 * Thinking levels per model family, used when the Vibe CLI cache has no row for
 * the id. `none` is the API's spelling for "off".
 */
const STATIC_EFFORTS = {
  'mistral-large-4': ['low', 'medium', 'high'],
  'mistral-5-flash': ['low', 'high', 'max'],
  'mistral-5-nano': ['low', 'high', 'max'],
  'mistral-medium-latest': ['none', 'high'],
  'mistral-small-2603': ['none', 'high'],
  'codestral-2508': [],
  'deepseek-v4-1-flash-1017': ['none', 'low', 'high', 'max'],
  'zai-glm-5-3': ['low', 'high', 'max'],
  'zai-glm-5-3-flash': ['low', 'high', 'max'],
}

/** Models worth showing even when the Vibe cache is missing or older. */
const PREFERRED_MODELS = [
  'mistral-large-4',
  'mistral-5-flash',
  'mistral-5-nano',
  'mistral-medium-latest',
  'mistral-small-2603',
  'zai-glm-5-3',
  'zai-glm-5-3-flash',
  'deepseek-v4-1-flash-1017',
  'codestral-2508',
]

const PUBLISHERS = {
  mistral: 'Mistral',
  zai: 'Z.ai',
  deepseek: 'DeepSeek',
}

/** Convert a Harness effort id to the value Mistral accepts. */
export function effortWireId(effort) {
  return effort === 'off' ? 'none' : effort
}

/** Normalize the Vibe/model level list to Harness effort ids, lowest first. */
export function effortsFromLevels(levels) {
  if (!Array.isArray(levels)) return []
  const seen = new Set()
  for (const raw of levels) {
    const level = raw === 'none' ? 'off' : raw
    if (typeof level === 'string' && EFFORT_ORDER.includes(level)) seen.add(level)
  }
  return EFFORT_ORDER.filter(level => seen.has(level))
}

/** The level a request runs at when the caller names none. */
export function defaultEffortOf(efforts) {
  for (const id of ['high', 'medium', 'low', 'max', 'minimal', 'off']) {
    if (efforts.includes(id)) return id
  }
  return efforts[0]
}

/** Human name for one effort id. */
export function effortName(id) {
  return EFFORT_NAMES[id] ?? id
}

/** Aspect-preserving dimensions with an exact long edge (never upscales). */
export function longEdgeDimensions(width, height, longEdge) {
  const w = Number(width)
  const h = Number(height)
  const edge = Number(longEdge)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return { width: 1, height: 1 }
  if (!Number.isFinite(edge) || edge < 1 || edge >= Math.max(w, h)) {
    return { width: Math.round(w), height: Math.round(h) }
  }
  return w >= h
    ? { width: Math.round(edge), height: Math.max(1, Math.round(edge * h / w)) }
    : { width: Math.max(1, Math.round(edge * w / h)), height: Math.round(edge) }
}

/** `1048576` -> `1M`, `262144` -> `256K`. */
export function formatContext(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n) || n <= 0) return 'unknown'
  if (n >= 1048576) return `${Math.round(n / 1048576 * 10) / 10}M`
  return `${Math.round(n / 1024)}K`
}

/** Best-effort human label for an id no catalogue names. */
export function labelFor(id) {
  const text = String(id ?? '')
  const known = {
    'mistral-large-4': 'Mistral Large 4',
    'mistral-5-flash': 'Mistral 5 Flash (Preview)',
    'mistral-5-nano': 'Mistral 5 Nano (Preview)',
    'mistral-medium-latest': 'Mistral Medium 3.5',
    'mistral-small-2603': 'Mistral Small 4',
    'codestral-2508': 'Codestral 2508',
    'deepseek-v4-1-flash-1017': 'DeepSeek V4.1 Flash (Mistral Hosted)',
    'zai-glm-5-3': 'GLM 5.3 (Mistral Hosted)',
    'zai-glm-5-3-flash': 'GLM 5.3 Flash (Mistral Hosted)',
  }
  if (known[text] !== undefined) return known[text]
  return text
    .split(/[-_]/g)
    .filter(Boolean)
    .map(part => part.length <= 3 && /^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** Publisher used for the badge when the catalogue does not name one. */
export function publisherOf(id, given) {
  if (typeof given === 'string' && given.trim().length > 0) {
    return PUBLISHERS[given.toLowerCase()] ?? given.charAt(0).toUpperCase() + given.slice(1)
  }
  const text = String(id ?? '').toLowerCase()
  if (text.startsWith('deepseek')) return 'DeepSeek'
  if (text.startsWith('zai') || text.startsWith('glm')) return 'Z.ai'
  return 'Mistral'
}

/** Read the newest model catalogue out of `~/.vibe/model_catalog_cache.json`. */
export function loadVibeCatalogue(text) {
  let data
  try { data = JSON.parse(text) } catch { return [] }
  if (data === null || typeof data !== 'object') return []
  const rows = Object.values(data)
    .filter(row => row !== null && typeof row === 'object' && Array.isArray(row.payload?.models) && row.payload.models.length > 0)
    .sort((a, b) => Number(b.stored_at_timestamp ?? 0) - Number(a.stored_at_timestamp ?? 0))
  const models = rows[0]?.payload?.models
  if (!Array.isArray(models)) return []
  return models.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
}

/**
 * Cache-shaped rows for the models this plugin advertises when neither the Vibe
 * cache nor `/v1/models` is reachable. They keep the route usable offline; the
 * live catalogue replaces them as soon as either source answers.
 */
export function fallbackVibeModels() {
  const known = {
    'mistral-large-4': { label: 'Mistral Large 4', context: 1048576, vision: true },
    'mistral-5-flash': { label: 'Mistral 5 Flash (Preview)', context: 1048576, vision: true },
    'mistral-5-nano': { label: 'Mistral 5 Nano (Preview)', context: 1048576, vision: true },
    'mistral-medium-latest': { label: 'Mistral Medium 3.5', context: 262144, vision: true },
    'mistral-small-2603': { label: 'Mistral Small 4', context: 262144, vision: true },
    'codestral-2508': { label: 'Codestral 2508', context: 256000, vision: false },
    'deepseek-v4-1-flash-1017': { label: 'DeepSeek V4.1 Flash (Mistral Hosted)', context: 1048576, vision: true },
    'zai-glm-5-3': { label: 'GLM 5.3 (Mistral Hosted)', context: 1048576, vision: false },
    'zai-glm-5-3-flash': { label: 'GLM 5.3 Flash (Mistral Hosted)', context: 1048576, vision: true },
  }
  return PREFERRED_MODELS.map(id => {
    const row = known[id]
    return {
      id,
      label: row?.label ?? labelFor(id),
      aliases: [],
      publisher: id.startsWith('deepseek') ? 'deepseek' : id.startsWith('zai') ? 'zai' : 'mistral',
      recommended: id === 'mistral-large-4',
      max_context_length: row?.context ?? DEFAULT_MAX_CONTEXT,
      parameters: { reasoning: STATIC_EFFORTS[id] ?? [] },
      capabilities: { completion_chat: true, function_calling: true, vision: row?.vision ?? false },
    }
  })
}

function apiGroup(apiModels, canonical) {
  return apiModels.filter(model => {
    const id = String(model?.id ?? '')
    const name = String(model?.name ?? '')
    return id === canonical || name === canonical
  })
}

function contextOf(model) {
  const value = Number(model?.max_context_length ?? model?.parameters?.max_context_length ?? 0)
  return Number.isFinite(value) && value > 0 ? value : 0
}

function visionOf(group, cache) {
  if (typeof cache?.capabilities?.vision === 'boolean') return cache.capabilities.vision
  for (const model of group) {
    if (typeof model?.capabilities?.vision === 'boolean') return model.capabilities.vision
  }
  return false
}

/**
 * Build one catalogue entry per real model family.
 *
 * Sources, in order of authority: `/v1/models` (what the credential can call),
 * the Vibe CLI cache (labels, aliases, thinking levels), static family hints.
 * API aliases collapse into one entry; `aliases` keeps every known spelling so
 * an older Session can still resolve its model id.
 */
export function buildCatalogue({ apiModels = [], vibeModels = [], config = {} } = {}) {
  const models = Array.isArray(apiModels) ? apiModels.filter(model => model !== null && typeof model === 'object') : []
  const cacheRows = Array.isArray(vibeModels) ? vibeModels.filter(model => model !== null && typeof model === 'object') : []
  const excluded = new Set((config.excludeModels ?? []).map(String))
  const included = (config.includeModels ?? []).map(String)
  const apiById = new Map(models.map(model => [String(model.id), model]))

  const seeds = []
  for (const cache of cacheRows) seeds.push({ cache, api: undefined })
  for (const id of [...PREFERRED_MODELS, ...included]) {
    if (cacheRows.some(cache => cacheIdCovers(cache, id, models))) continue
    const api = apiById.get(id) ?? models.find(model => String(model.name ?? '') === id)
    if (api !== undefined) seeds.push({ cache: undefined, api })
  }

  const byCanonical = new Map()
  for (const seed of seeds) {
    const cache = seed.cache
    const api = seed.api
    if (cache === undefined && api === undefined) continue
    let canonical = canonicalOf(cache, api, models)
    if (canonical === undefined) continue
    const group = apiGroup(models, canonical)
    // An API list that does not name the model at all means the credential
    // cannot call it; the cache may still describe it, so keep it only when the
    // API list is empty (offline) or the cache row itself is the source.
    if (models.length > 0 && group.length === 0 && cache === undefined) continue
    if (models.length > 0 && group.length === 0 && !group.some(model => model?.capabilities?.completion_chat === true)) {
      // Cache-only row that the API list omits: still useful as a fallback,
      // but never when the API clearly advertises other models.
      continue
    }
    const aliases = new Set()
    aliases.add(canonical)
    if (cache !== undefined) {
      aliases.add(String(cache.id))
      for (const alias of cache.aliases ?? []) aliases.add(String(alias))
    }
    if (api !== undefined) {
      aliases.add(String(api.id))
      aliases.add(String(api.name ?? api.id))
    }
    for (const model of group) {
      aliases.add(String(model.id))
      aliases.add(String(model.name ?? model.id))
    }
    const context = Math.max(
      contextOf(cache),
      ...group.map(contextOf),
    )
    const publisher = publisherOf(canonical, cache?.publisher)
    // A cache row's ladder is authoritative; otherwise a family hint fills the
    // gap. The API only says *whether* a model reasons, never which levels.
    const levels = Array.isArray(cache?.parameters?.reasoning)
      ? cache.parameters.reasoning
      : STATIC_EFFORTS[canonical] ?? []
    const efforts = effortsFromLevels(levels)
    const vision = visionOf(group, cache)
    const name = cache?.label ?? labelFor(canonical)
    const entry = {
      id: canonical,
      name: String(name),
      aliases,
      contextWindow: context > 0 ? context : DEFAULT_MAX_CONTEXT,
      efforts,
      defaultEffort: defaultEffortOf(efforts),
      vision,
      publisher,
      recommended: cache?.recommended === true,
      description: `${publisher} · ${vision ? 'text + image' : 'text'}${efforts.length > 0 ? ' · thinking levels' : ''}`,
    }
    // Duplicate seeds for one canonical merge aliases and keep the first row.
    const known = byCanonical.get(canonical)
    if (known === undefined) {
      byCanonical.set(canonical, entry)
    } else {
      for (const alias of aliases) known.aliases.add(alias)
      known.contextWindow = Math.max(known.contextWindow, entry.contextWindow)
      known.vision = known.vision || entry.vision
      known.recommended = known.recommended || entry.recommended
      if (known.efforts.length === 0) {
        known.efforts = entry.efforts
        known.defaultEffort = entry.defaultEffort
      }
    }
  }

  const entries = [...byCanonical.values()].filter(entry => {
    if (excluded.has(entry.id)) return false
    for (const alias of entry.aliases) if (excluded.has(alias)) return false
    return true
  })
  entries.sort((a, b) => rankOf(a) - rankOf(b))

  const aliasMap = new Map()
  for (const entry of entries) {
    aliasMap.set(entry.id.toLowerCase(), entry)
    for (const alias of entry.aliases) aliasMap.set(String(alias).toLowerCase(), entry)
  }
  return { entries, aliases: aliasMap }
}

function canonicalOf(cache, api, models) {
  const apiName = typeof api?.name === 'string' && api.name.length > 0 ? api.name : undefined
  if (apiName !== undefined && (models.length === 0 || models.some(model => model.name === apiName || model.id === apiName))) {
    return apiName
  }
  if (cache !== undefined && typeof cache.id === 'string' && cache.id.length > 0) {
    const match = models.find(model => model.id === cache.id
      || (cache.aliases ?? []).includes(model.id)
      || model.name === cache.id)
    if (typeof match?.name === 'string' && match.name.length > 0) return match.name
  }
  if (typeof cache?.id === 'string' && cache.id.length > 0) return cache.id
  if (typeof api?.id === 'string' && api.id.length > 0) return api.id
  return undefined
}

function cacheIdCovers(cache, id, models) {
  if (cache.id === id) return true
  if ((cache.aliases ?? []).includes(id)) return true
  const api = models.find(model => model.id === id)
  if (api === undefined) return false
  return apiGroup(models, String(api.name ?? api.id)).some(member => member.id === cache.id)
}

function rankOf(entry) {
  if (entry.recommended) return -1
  const index = PREFERRED_MODELS.indexOf(entry.id)
  if (index >= 0) return index
  return 100
}

/** Resolve one model id or alias to its catalogue entry. */
export function resolveEntry(catalogue, model) {
  const key = String(model ?? '').toLowerCase()
  return catalogue?.aliases?.get(key)
}

/** Flatten content blocks to text; `notes` surfaces tool/file changes. */
export function flattenText(content, { notes = false } = {}) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        text += typeof block.text === 'string' ? block.text : ''
        break
      case 'reasoning':
        if (notes && typeof block.text === 'string' && block.text.length > 0) text += `\n[reasoning omitted]\n`
        break
      case 'image':
        if (notes) text += `\n[image${block.attachment?.name ? `: ${block.attachment.name}` : ''}]\n`
        break
      case 'file':
        if (notes) text += `\n[file: ${block.attachment?.name ?? 'attachment'}]\n`
        break
      case 'tool-addition':
        if (notes) text += `\n[tool available: ${block.toolName ?? 'unknown'}]\n`
        break
      case 'tool-removal':
        if (notes) text += `\n[tool withdrawn: ${block.toolName ?? 'unknown'}]\n`
        break
      default:
        break
    }
  }
  return text
}

/** The arguments string of one tool-call block. */
export function toolArguments(block) {
  if (typeof block?.arguments === 'string') return block.arguments
  if (block?.arguments === undefined || block.arguments === null) return '{}'
  try { return JSON.stringify(block.arguments) } catch { return '{}' }
}

function thinkingText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map(item => typeof item === 'string' ? item : typeof item?.text === 'string' ? item.text : '')
      .join('')
  }
  if (typeof value?.text === 'string') return value.text
  return ''
}

/** Read one image block into a Mistral data URL, or a text placeholder. */
async function imageBlockPart(block, io) {
  const ref = block?.attachment
  if (block?.offloaded === true) {
    return { type: 'text', text: `\n[image${ref?.name ? ` "${ref.name}"` : ''} was offloaded]\n` }
  }
  if (io?.allowImages === false) {
    return { type: 'text', text: `\n[image${ref?.name ? ` "${ref.name}"` : ''} omitted: this model has no vision]\n` }
  }
  if (ref === undefined || io?.readImage === undefined) {
    return { type: 'text', text: '\n[image omitted: this route cannot read attachments]\n' }
  }
  try {
    const image = await io.readImage(ref, io.imageTarget?.(ref))
    const data = image?.data
    if (data === undefined || data === null || data.byteLength === 0) throw new Error('empty image')
    const mediaType = image?.mediaType ?? ref?.mediaType ?? 'image/png'
    return { type: 'image_url', image_url: `data:${mediaType};base64,${Buffer.from(data).toString('base64')}` }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { type: 'text', text: `\n[image could not be read: ${String(reason).slice(0, 160)}]\n` }
  }
}

function textOnly(parts) {
  if (parts.length === 0) return ''
  if (parts.every(part => part.type === 'text')) return parts.map(part => part.text).join('')
  return parts
}

/**
 * Convert the Harness transcript into Mistral chat messages.
 *
 * Images in tool results cannot ride a tool message (Mistral validates that
 * content as a string), so they are flushed as one synthetic user message right
 * after the tool run. That is also the fix for the read-image tool: the pixels
 * reach the model instead of failing the turn.
 */
export async function toMistralMessages(options, io = {}) {
  const out = []
  let system = typeof options?.system === 'string' ? options.system.trim() : ''
  let sawConversation = false
  let pendingImages = []

  const flushImages = async () => {
    if (pendingImages.length === 0) return
    const parts = pendingImages
    pendingImages = []
    const text = parts.filter(part => part.type === 'text').map(part => part.text).join('')
    const images = parts.filter(part => part.type === 'image_url')
    if (images.length === 0) {
      if (text.trim().length > 0) out.push({ role: 'user', content: text })
      return
    }
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: `Attached image(s) from the tool result:${text}` },
        ...images,
      ],
    })
  }

  for (const message of options?.messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role !== 'tool' && pendingImages.length > 0) await flushImages()

    if (!sawConversation && (role === 'system' || role === 'developer')) {
      const text = flattenText(message.content, { notes: false }).trim()
      if (text.length > 0) system = system.length > 0 ? `${system}\n\n${text}` : text
      continue
    }
    sawConversation = true

    if (role === 'system' || role === 'developer') {
      const text = flattenText(message.content, { notes: false }).trim()
      if (text.length > 0) out.push({ role: 'user', content: `<system-reminder>\n${text}\n</system-reminder>` })
      continue
    }

    if (role === 'user') {
      if (typeof message.content === 'string') {
        out.push({ role: 'user', content: message.content })
        continue
      }
      const parts = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          parts.push(await imageBlockPart(block, io))
        } else if (block.type === 'file') {
          parts.push({ type: 'text', text: `\n[file: ${block.attachment?.name ?? 'attachment'}]\n` })
        }
      }
      out.push({ role: 'user', content: textOnly(parts) })
      continue
    }

    if (role === 'assistant') {
      let text = typeof message.content === 'string' ? message.content : ''
      const chunks = []
      const calls = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text') {
          text += typeof block.text === 'string' ? block.text : ''
        } else if (block.type === 'reasoning') {
          if (io.replayReasoning?.(message) === true && typeof block.text === 'string' && block.text.length > 0) {
            chunks.push({ type: 'thinking', thinking: [{ type: 'text', text: block.text }] })
          }
        } else if (block.type === 'tool-call') {
          calls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: { name: String(block.name ?? 'tool'), arguments: toolArguments(block) },
          })
        }
      }
      if (text.length > 0) chunks.push({ type: 'text', text })
      if (chunks.length === 0 && calls.length === 0) continue
      // A text-only assistant turn stays a plain string (the shape Mistral's
      // tool-call validation is happiest with); typed chunks are used only when
      // replayed reasoning has to travel with the text.
      const hasThinking = chunks.some(chunk => chunk.type === 'thinking')
      const entry = { role: 'assistant', content: hasThinking ? chunks : text }
      if (calls.length > 0) entry.tool_calls = calls
      out.push(entry)
      continue
    }

    if (role === 'tool') {
      const content = flattenText(message.content, { notes: false })
      const callId = message.toolCallId ?? message.source?.callId
      out.push({
        role: 'tool',
        tool_call_id: String(callId ?? ''),
        content: content.length > 0 ? content : (message.isError === true ? 'tool failed with no output' : '(no output)'),
      })
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'image') pendingImages.push(await imageBlockPart(block, io))
      }
      continue
    }
  }

  await flushImages()
  if (system.length > 0) out.unshift({ role: 'system', content: system })
  return out
}

/** One line of an SSE response, or undefined when it carries no JSON payload. */
export function parseSseLine(line) {
  const text = String(line).replace(/\r$/, '')
  if (!text.startsWith('data:')) return undefined
  const payload = text.slice(5).trim()
  if (payload.length === 0) return undefined
  if (payload === '[DONE]') return { done: true }
  try { return { value: JSON.parse(payload) } } catch { return undefined }
}

/** Yield the JSON payloads of one SSE body (Web stream or async iterable). */
export async function* readSse(body) {
  if (body === undefined || body === null) return
  const decoder = new TextDecoder()
  let buffer = ''
  const drain = function* () {
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      const event = parseSseLine(line)
      if (event !== undefined) yield event
    }
  }

  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        yield* drain()
      }
    } finally {
      try { await reader.cancel() } catch { /* already closed */ }
    }
  } else {
    for await (const value of body) {
      buffer += typeof value === 'string' ? value : decoder.decode(value, { stream: true })
      yield* drain()
    }
  }
  buffer += decoder.decode()
  yield* drain()
  if (buffer.trim().length > 0) {
    const event = parseSseLine(buffer)
    if (event !== undefined) yield event
  }
}

/** Split one streamed delta into text and reasoning text. */
export function deltaContent(delta) {
  let text = ''
  let reasoning = ''
  const content = delta?.content
  if (typeof content === 'string') {
    text += content
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      if (part.type === 'thinking') reasoning += thinkingText(part.thinking)
      else if (typeof part.text === 'string') text += part.text
    }
  }
  if (typeof delta?.reasoning_content === 'string') reasoning += delta.reasoning_content
  return { text, reasoning }
}

/** Map one Mistral usage object to the Harness TokenUsage shape. */
export function usageFrom(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens)
  const output = Number(raw.completion_tokens ?? raw.output_tokens)
  if (!Number.isFinite(prompt) || !Number.isFinite(output)) return undefined
  // Mistral's `prompt_tokens` includes the cached prefix; the Harness
  // `inputTokens` bucket excludes it and `cacheReadTokens` carries the rest
  // (its cache-hit display divides cached by input + cached + cacheWrite).
  // Reporting the full prompt here double-counts the cache and makes a
  // perfectly cached Session look like a 50-66% hit.
  const cachedRaw = Number(raw.prompt_tokens_details?.cached_tokens)
  const cached = Number.isFinite(cachedRaw) && cachedRaw > 0 ? cachedRaw : 0
  const input = Math.max(0, prompt - cached)
  const usage = { inputTokens: input, outputTokens: output }
  const total = Number(raw.total_tokens)
  usage.totalTokens = Number.isFinite(total) && total > 0 ? total : input + cached + output
  if (cached > 0) usage.cacheReadTokens = cached
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens)
  if (Number.isFinite(reasoning) && reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

/** Parse `Retry-After` seconds or HTTP date, plus duration forms. */
export function retryAfterMs(header) {
  if (typeof header !== 'string' || header.trim().length === 0) return undefined
  const text = header.trim()
  const seconds = Number(text)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(text)
  if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i.exec(text)
  if (match !== null) {
    const value = Number(match[1])
    const unit = match[2].toLowerCase()
    const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000
    return Math.round(value * factor)
  }
  return undefined
}

/** Normalize one non-2xx provider response into a public failure. */
export function errorFromResponse(status, text, headers) {
  let body
  try { body = JSON.parse(text) } catch { body = undefined }
  const message = typeof body?.message === 'string'
    ? body.message
    : typeof body?.error?.message === 'string'
      ? body.error.message
      : String(text ?? '').slice(0, 400)
  const code = String(body?.code ?? body?.error?.code ?? `HTTP_${status}`)
  const get = name => typeof headers?.get === 'function' ? headers.get(name) : headers?.[name]
  return {
    message: message.length > 0 ? message : `HTTP ${status}`,
    code,
    status,
    ...retryAfterMs(get('retry-after') ?? get('x-ratelimit-reset-requests')) === undefined
      ? {}
      : { retryAfterMs: retryAfterMs(get('retry-after') ?? get('x-ratelimit-reset-requests')) },
  }
}
