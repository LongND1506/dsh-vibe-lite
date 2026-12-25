/**
 * dsh-vibe-lite — a lean Mistral/Vibe model provider for DeepSeek Harness.
 *
 * One Host-only plugin, no client half and no settings page. It registers the
 * same `mistral-vibe` route as the heavy `dsh-mistral-vibe` bundle (which its
 * patch disables), so the default model and existing Sessions keep working.
 *
 * Differences that matter:
 * - the catalogue comes from the Vibe CLI's own cache plus `/v1/models`, not a
 *   stale models.dev snapshot: one entry per real model, correct context and
 *   thinking levels, no Voxtral/3B/embedding noise;
 * - credentials are discovered like the Vibe CLI does (Harness credential,
 *   `$VIBE_HOME/.env`, macOS Keychain, then the account session), and every
 *   candidate is tried before the turn fails;
 * - images are read through the attachment service, including images returned
 *   by tool calls, which are sent as one synthetic user message.
 */
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  PROVIDER,
  DISPLAY_NAME,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_CONTEXT,
  buildCatalogue,
  effortName,
  effortWireId,
  errorFromResponse,
  fallbackVibeModels,
  loadVibeCatalogue,
  longEdgeDimensions,
  readSse,
  resolveEntry,
  deltaContent,
  toMistralMessages,
  usageFrom,
} from './lib/wire.js'
import {
  credentialCandidates,
  triedLabels,
  DEFAULT_AUDIENCE,
  DEFAULT_CLIENT_ID,
  DEFAULT_ISSUER,
} from './lib/auth.js'
import { QuotaCache } from './lib/quota.js'

const VIBE_UA_VERSION = '3.2.3'
const CATALOGUE_TTL_MS = 5 * 60 * 1000
const CATALOGUE_RETRY_MS = 30 * 1000
const RETRYABLE_STATUS = new Set([401, 402, 403, 429])
const EFFORT_ALIASES = { off: 'off', none: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }

function text(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

function integer(value, fallback, min, max) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.length > 0) : []
}

function apiBaseOf(baseURL) {
  const trimmed = baseURL.replace(/\/+$/, '')
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`
}

function hostOf(url) {
  try { return new URL(url).hostname } catch { return '' }
}

function userAgentOf(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return `mistral-client-python/Mistral-Vibe/${VIBE_UA_VERSION}`
  const raw = value.trim()
  if (raw === 'default' || raw === 'none') return ''
  if (raw === 'vibe') return `mistral-client-python/Mistral-Vibe/${VIBE_UA_VERSION}`
  if (raw === 'vibe-plain') return `Mistral-Vibe/${VIBE_UA_VERSION}`
  if (raw === 'vibe-cli') return `MistralAI-VibeCLI/${VIBE_UA_VERSION}`
  return raw
}

function settingsOf(raw = {}) {
  const baseURL = text(raw.baseURL, DEFAULT_BASE_URL)
  const vibeHome = text(raw.vibeHome, text(process.env.VIBE_HOME, join(homedir(), '.vibe')))
  const configuredUA = userAgentOf(raw.userAgent)
  return {
    baseURL,
    apiBase: apiBaseOf(baseURL),
    mistralHost: /(^|\.)mistral\.ai$/i.test(hostOf(baseURL)),
    displayName: text(raw.displayName, DISPLAY_NAME),
    apiKey: text(raw.apiKey, ''),
    apiKeyEnv: text(raw.apiKeyEnv, 'MISTRAL_API_KEY'),
    accountSessionRef: text(raw.accountSessionRef, 'MISTRAL_VIBE_OIDC_SESSION'),
    authMode: ['auto', 'api-key', 'account'].includes(raw.authMode) ? raw.authMode : 'auto',
    credentialCommand: text(raw.credentialCommand, ''),
    vibeHome,
    cataloguePath: text(raw.cataloguePath, join(vibeHome, 'model_catalog_cache.json')),
    includeModels: stringArray(raw.includeModels),
    excludeModels: stringArray(raw.excludeModels),
    maxOutputTokens: integer(raw.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 256, 1000000),
    imageMaxEdge: integer(raw.imageMaxEdge, 1568, 256, 4096),
    imageMaxBytesKb: integer(raw.imageMaxBytesKb, 2048, 64, 8192),
    callSource: raw.callSource === false ? '' : text(raw.callSource, 'vibe_code'),
    showQuota: raw.showQuota !== false,
    userAgent: configuredUA,
    timeoutMs: integer(raw.timeoutMs, 10 * 60 * 1000, 5000, 3600000),
    issuer: text(raw.oidcIssuer, DEFAULT_ISSUER).replace(/\/+$/, ''),
    clientId: text(raw.oidcClientId, DEFAULT_CLIENT_ID),
    audience: text(raw.oidcAudience, DEFAULT_AUDIENCE).replace(/\/+$/, ''),
  }
}

/** An Error the Harness turns into a failed finish chunk with a stable code. */
function failure(message, code, extra = {}) {
  const error = new Error(message)
  error.code = code
  error.failure = { message, code, ...extra }
  if (extra.status !== undefined) error.status = extra.status
  return error
}

function httpFailure(info, candidates, tried) {
  const details = info.status === undefined ? '' : ` HTTP ${info.status}`
  const codeHint = info.code === undefined ? '' : ` (${info.code})`
  const labels = triedLabels(candidates.slice(0, tried + 1))
  return failure(
    `Mistral Vibe:${details}${codeHint} — ${info.message}${labels.length > 0 ? ` [tried: ${labels}]` : ''}`,
    info.status === 401 ? 'UNAUTHORIZED' : info.status === 402 || info.status === 403 ? 'BILLING' : info.status === 429 ? 'RATE_LIMITED' : 'PROVIDER_HTTP',
    {
      ...info.status === undefined ? {} : { status: info.status },
      ...info.retryAfterMs === undefined ? {} : { providerRetryAfterMs: info.retryAfterMs },
    },
  )
}

function normalizedArguments(args, last) {
  for (const candidate of [args, last]) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue
    try {
      JSON.parse(candidate)
      return candidate
    } catch { /* try the next shape */ }
  }
  return '{}'
}

class VibeAdapter {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.catalogue = { entries: [], aliases: new Map() }
    this.catalogueAt = 0
    this.cataloguePending = undefined
    this.catalogueApiSeen = false
    this.toolSerial = 0
    this.toolPrefix = randomBytes(3).toString('hex').slice(0, 5)
    this.preferredCredential = undefined
    this.quota = new QuotaCache(ctx, config)
  }

  providerInfo() {
    return { id: PROVIDER, name: this.config.displayName }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    const dimensions = longEdgeDimensions(image?.width, image?.height, this.config.imageMaxEdge)
    const maxImageBytes = this.config.imageMaxBytesKb * 1024
    return {
      width: dimensions.width,
      height: dimensions.height,
      maxImageBytes,
      imageTargetBytes: Math.floor(maxImageBytes * 0.75),
    }
  }

  attachments() {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get('attachments') : undefined } catch { return undefined }
  }

  async readVibeModels() {
    try {
      const raw = await readFile(this.config.cataloguePath, 'utf8')
      return loadVibeCatalogue(raw)
    } catch { return [] }
  }

  headers(candidate, extra = {}) {
    const headers = { accept: 'application/json', 'content-type': 'application/json' }
    if (this.config.userAgent.length > 0) headers['user-agent'] = this.config.userAgent
    if (candidate !== undefined) {
      headers.authorization = `Bearer ${candidate.token}`
      for (const [name, value] of Object.entries(candidate.headers ?? {})) headers[name] = value
    }
    for (const [name, value] of Object.entries(extra)) headers[name] = value
    return headers
  }

  async fetchApiModels() {
    let candidates = []
    try { candidates = await credentialCandidates(this.ctx, this.config) } catch { return [] }
    if (candidates.length === 0) return []
    for (const candidate of candidates) {
      try {
        const response = await fetch(`${this.config.apiBase}/models`, {
          headers: this.headers(candidate),
          signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) continue
        const body = await response.json()
        if (Array.isArray(body?.data)) {
          this.catalogueApiSeen = true
          return body.data
        }
      } catch { /* try the next credential or fall back to the cache */ }
    }
    this.catalogueApiSeen = false
    return []
  }

  async catalogueFor(force = false) {
    const now = Date.now()
    if (!force && this.catalogueAt > 0 && now - this.catalogueAt < CATALOGUE_TTL_MS) return this.catalogue
    if (this.cataloguePending !== undefined) return this.cataloguePending
    this.cataloguePending = (async () => {
      const vibeModels = await this.readVibeModels()
      let apiModels = []
      try { apiModels = await this.fetchApiModels() } catch { apiModels = [] }
      let built = buildCatalogue({ apiModels, vibeModels, config: this.config })
      if (built.entries.length === 0) {
        built = buildCatalogue({ apiModels: [], vibeModels: fallbackVibeModels(), config: this.config })
      } else if (vibeModels.length === 0 && this.config.includeModels.length === 0) {
        // Keep the useful Vibe-hosted models visible even when the cache is
        // missing and `/v1/models` only advertises Mistral's own families.
        const fallback = buildCatalogue({ apiModels: [], vibeModels: fallbackVibeModels(), config: this.config })
        for (const entry of fallback.entries) {
          if (built.aliases.has(entry.id.toLowerCase())) continue
          built.entries.push(entry)
          for (const alias of entry.aliases) built.aliases.set(String(alias).toLowerCase(), entry)
        }
      }
      this.catalogue = built
      this.catalogueAt = Date.now()
      return built
    })()
    try {
      return await this.cataloguePending
    } finally {
      this.cataloguePending = undefined
    }
  }

  async listModels(provider) {
    const catalogue = await this.catalogueFor()
    const hasImages = this.attachments() !== undefined
    return catalogue.entries.map(entry => ({
      provider,
      id: entry.id,
      name: entry.name,
      description: entry.description,
      inputModalities: entry.vision && hasImages ? ['text', 'image'] : ['text'],
      badge: {
        text: { en: entry.publisher, vi: entry.publisher },
        tone: entry.publisher === 'Mistral' ? 'neutral' : 'info',
      },
    }))
  }

  async resolveModel(provider, model) {
    const catalogue = await this.catalogueFor()
    const entry = resolveEntry(catalogue, model)
    const vision = entry?.vision === true && this.attachments() !== undefined
    const contextWindow = entry?.contextWindow ?? DEFAULT_MAX_CONTEXT
    const info = {
      provider,
      id: model,
      name: entry?.name ?? model,
      ...entry?.description === undefined ? {} : { description: entry.description },
      inputModalities: vision ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens: Math.min(this.config.maxOutputTokens, contextWindow),
    }
    if (entry !== undefined && entry.efforts.length > 0) {
      info.reasoning = {
        efforts: entry.efforts.map(id => ({ id, name: effortName(id) })),
        defaultEffort: entry.defaultEffort,
      }
    }
    return info
  }

  async prepareCall(provider, model) {
    const info = await this.resolveModel(provider, model)
    return {
      model: info,
      stream: options => this.stream(options),
    }
  }

  readQuota(force = false) {
    return this.quota.read(force)
  }

  nextToolId() {
    this.toolSerial += 1
    const serial = (this.toolSerial % 46656).toString(36).padStart(3, '0')
    return `c${this.toolPrefix}${serial}`.slice(0, 9)
  }

  requestBody(options, entry, modelId) {
    const body = {
      model: modelId,
      stream: true,
    }
    const maxTokens = Number(options.maxTokens)
    const cap = Number.isSafeInteger(maxTokens) && maxTokens > 0
      ? maxTokens
      : entry?.defaultMaxTokens ?? this.config.maxOutputTokens
    body.max_tokens = cap
    if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) body.temperature = options.temperature
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      const tools = []
      for (const tool of options.tools) {
        if (tool === null || typeof tool !== 'object') continue
        if (tool.deferLoading === true) continue
        if (typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) continue
        tools.push({
          type: 'function',
          function: {
            name: tool.name,
            description: typeof tool.description === 'string' ? tool.description : '',
            parameters: tool.parameters ?? { type: 'object', properties: {} },
          },
        })
      }
      if (tools.length > 0) {
        body.tools = tools
        body.tool_choice = 'auto'
      }
    }
    // A level is sent only for a model whose ladder names it. `off` goes out as
    // `none`; an unknown level is dropped rather than guessed.
    if (entry !== undefined && entry.efforts.length > 0) {
      const requested = EFFORT_ALIASES[String(options.reasoningEffort ?? '').toLowerCase()]
      const effort = requested !== undefined && entry.efforts.includes(requested) ? requested : entry.defaultEffort
      if (effort !== undefined && entry.efforts.includes(effort)) body.reasoning_effort = effortWireId(effort)
    }
    if (this.config.mistralHost && this.config.callSource.length > 0) body.metadata = { call_source: this.config.callSource }
    return body
  }

  async openStream(options, body, signal) {
    let candidates = []
    try { candidates = await credentialCandidates(this.ctx, this.config) } catch { candidates = [] }
    if (candidates.length === 0) {
      throw failure(
        'Mistral Vibe: no credential found. Sign in with the Vibe CLI (its key stays in the Keychain), export MISTRAL_API_KEY, or keep the old plugin\'s Mistral account session. The plugin tries all three automatically.',
        'MISSING_CREDENTIAL',
      )
    }
    if (this.preferredCredential !== undefined) {
      const preferred = candidates.find(candidate => candidate.label === this.preferredCredential)
      if (preferred !== undefined) {
        candidates = [preferred, ...candidates.filter(candidate => candidate !== preferred)]
      }
    }
    const extra = {}
    if (this.config.mistralHost && options.sessionId !== undefined) extra['x-affinity'] = String(options.sessionId)
    let lastInfo
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]
      let response
      try {
        response = await fetch(`${this.config.apiBase}/chat/completions`, {
          method: 'POST',
          headers: this.headers(candidate, extra),
          body: JSON.stringify(body),
          signal,
        })
      } catch (error) {
        if (options.signal?.aborted === true) throw failure('Mistral Vibe: request aborted', 'ABORTED')
        if (signal?.aborted === true) throw failure(`Mistral Vibe: no response within ${this.config.timeoutMs} ms`, 'TIMEOUT')
        const reason = error instanceof Error ? error.message : String(error)
        throw failure(`Mistral Vibe: request failed — ${reason}`, 'NETWORK')
      }
      if (response.ok) {
        // Remember that a later candidate worked; the next request starts from
        // it instead of paying for the same rejection again.
        this.preferredCredential = candidate.label
        return response
      }
      const raw = await response.text().catch(() => '')
      lastInfo = errorFromResponse(response.status, raw, response.headers)
      if (RETRYABLE_STATUS.has(response.status) && index < candidates.length - 1) continue
      throw httpFailure({ ...lastInfo, status: response.status }, candidates, index)
    }
    throw httpFailure(lastInfo ?? { message: 'no response', status: 502 }, candidates, candidates.length - 1)
  }

  async * stream(options) {
    const catalogue = await this.catalogueFor()
    const entry = resolveEntry(catalogue, options.model)
    const modelId = entry?.id ?? options.model
    const requestedAttachments = this.attachments()
    const readImage = requestedAttachments !== undefined && typeof requestedAttachments.readImageRequest === 'function'
      ? (ref, target) => requestedAttachments.readImageRequest(ref, target, options.signal)
      : undefined
    const messages = await toMistralMessages(options, {
      readImage,
      imageTarget: ref => this.imageRequestTarget(PROVIDER, modelId, ref),
      allowImages: entry === undefined ? undefined : entry.vision,
      replayReasoning: message => message?.source?.provider === PROVIDER,
    })
    const body = this.requestBody(options, entry, modelId)
    body.messages = messages

    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    const response = await this.openStream(options, body, signal)

    const blocks = new Map()
    let nextIndex = 0
    let finishReason
    let usage
    let sawTool = false
    const blockFor = (key, kind) => {
      const known = blocks.get(key)
      if (known !== undefined) return known
      const block = { index: nextIndex, kind, text: '', args: '', lastArgs: '', id: '', name: '' }
      nextIndex += 1
      blocks.set(key, block)
      return block
    }

    try {
      for await (const event of readSse(response.body)) {
        if (event.done === true) break
        const payload = event.value
        if (payload === undefined || payload === null) continue
        if (payload.object === 'error' || (payload.error !== undefined && payload.error !== null)) {
          const info = errorFromResponse(Number(payload.status ?? 502), JSON.stringify(payload), undefined)
          throw failure(`Mistral Vibe: ${info.message}`, 'PROVIDER_HTTP', { status: info.status })
        }
        if (payload.usage !== undefined && payload.usage !== null) usage = usageFrom(payload.usage) ?? usage
        const choices = Array.isArray(payload.choices) ? payload.choices : []
        for (const choice of choices) {
          const delta = choice?.delta ?? {}
          const { text, reasoning } = deltaContent(delta)
          if (reasoning.length > 0) {
            const block = blockFor('reasoning', 'reasoning')
            if (block.text.length === 0) yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
            block.text += reasoning
            yield { type: 'reasoning-delta', index: block.index, text: reasoning }
          }
          if (text.length > 0) {
            const block = blockFor('text', 'text')
            if (block.text.length === 0) yield { type: 'block-start', index: block.index, blockType: 'text' }
            block.text += text
            yield { type: 'text-delta', index: block.index, text }
          }
          const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
          for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
            const call = calls[callIndex]
            if (call === null || typeof call !== 'object') continue
            const slot = Number.isSafeInteger(call.index) ? call.index : callIndex
            const key = `tool:${slot}`
            const known = blocks.get(key)
            const block = known ?? blockFor(key, 'tool-call')
            if (known === undefined) {
              block.id = this.nextToolId()
              yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            }
            if (typeof call.function?.name === 'string' && call.function.name.length > 0) block.name = call.function.name
            const args = typeof call.function?.arguments === 'string'
              ? call.function.arguments
              : call.function?.arguments !== undefined && call.function?.arguments !== null
                ? JSON.stringify(call.function.arguments)
                : ''
            block.args += args
            if (args.length > 0) block.lastArgs = args
            sawTool = true
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: block.id,
              ...block.name.length > 0 ? { name: block.name } : {},
              argumentsDelta: args,
            }
          }
          if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
        }
      }
    } catch (error) {
      if (options.signal?.aborted === true) throw failure('Mistral Vibe: request aborted', 'ABORTED')
      if (timeout.aborted === true) throw failure(`Mistral Vibe: stream idle for more than ${this.config.timeoutMs} ms`, 'TIMEOUT')
      throw error
    }

    if (options.signal?.aborted === true) throw failure('Mistral Vibe: request aborted', 'ABORTED')
    if (timeout.aborted === true) throw failure(`Mistral Vibe: no response within ${this.config.timeoutMs} ms`, 'TIMEOUT')

    if (blocks.size === 0) {
      const block = blockFor('text', 'text')
      yield { type: 'block-start', index: block.index, blockType: 'text' }
    }
    const ordered = [...blocks.values()].sort((a, b) => a.index - b.index)
    for (const block of ordered) {
      if (block.kind === 'text') {
        yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
      } else if (block.kind === 'reasoning') {
        yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
      } else {
        yield {
          type: 'block-end',
          index: block.index,
          block: {
            type: 'tool-call',
            id: block.id,
            name: block.name.length > 0 ? block.name : 'tool',
            arguments: normalizedArguments(block.args, block.lastArgs),
          },
        }
      }
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    const kind = sawTool || finishReason === 'tool_calls'
      ? 'tool-calls'
      : finishReason === 'length' || finishReason === 'max_tokens'
        ? 'max-tokens'
        : 'stop'
    yield { type: 'finish', reason: { kind } }
  }
}

export const name = 'dsh-vibe-lite'
export const inject = ['llm']

export function apply(ctx, rawConfig = {}) {
  const config = settingsOf(rawConfig)
  const adapter = new VibeAdapter(ctx, config)
  const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
  ctx.effect(() => () => {
    try {
      if (typeof registration === 'function') registration()
      else registration?.dispose?.()
    } catch { /* already disposed */ }
  })

  if (config.showQuota) {
    const route = {
      kind: 'exact',
      path: '/vibe-lite/quota',
      auth: 'required',
      resource: async (request) => {
        let force = false
        try { force = new URL(request.url, 'http://dsh.invalid').searchParams.get('refresh') === '1' } catch { /* default */ }
        let payload
        try {
          payload = await adapter.readQuota(force)
        } catch (error) {
          payload = {
            ok: false,
            primary: config.callSource.length > 0 ? 'vibe' : 'api',
            error: { message: error instanceof Error ? error.message.slice(0, 240) : 'Quota unavailable', code: 'QUOTA_UNAVAILABLE' },
            fetchedAt: Date.now(),
          }
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      },
    }
    // The UI half is optional: a headless composition has no web server, and
    // the route simply never appears there.
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register(route), 'dsh-vibe-lite: quota route')
    })
  }
}
