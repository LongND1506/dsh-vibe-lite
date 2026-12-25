/**
 * dsh-vibe-lite — monthly allowance reading.
 *
 * Mistral exposes both buckets of one account from `GET /v1/billing/budget`.
 * A Vibe-attributed completion debits `vibe_budget`; a request without the
 * attribution metadata debits `api_budget`. The plugin reads both, labels the
 * one its own requests spend, and caches the answer so the composer pill never
 * polls Mistral on every tick.
 */
import { credentialCandidates } from './auth.js'

const CACHE_TTL_MS = 5 * 60 * 1000
const ERROR_TTL_MS = 60 * 1000

function number(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function bucketOf(id, label, raw, fallbackCurrency) {
  if (raw === null || typeof raw !== 'object') return undefined
  const window = Array.isArray(raw.windows) && raw.windows.length > 0 ? raw.windows[0] : undefined
  const amount = number(window?.amount ?? raw.initial_budget)
  const used = window?.used === undefined
    ? amount * number(raw.usage_percentage) / 100
    : number(window.used)
  const percent = raw.usage_percentage === undefined
    ? amount > 0 ? used / amount * 100 : 0
    : number(raw.usage_percentage)
  return {
    id,
    label,
    percent: Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10,
    remainingPercent: Math.round(Math.max(0, Math.min(100, 100 - percent)) * 10) / 10,
    used: Math.round(used * 100) / 100,
    amount: Math.round(amount * 100) / 100,
    currency: typeof raw.currency === 'string' && raw.currency.length > 0 ? raw.currency : fallbackCurrency,
    resetAt: typeof raw.reset_at === 'string' && raw.reset_at.length > 0
      ? raw.reset_at
      : typeof window?.resets_at === 'string' ? window.resets_at : undefined,
    included: raw.included !== false,
    paygEnabled: raw.payg_enabled === true,
  }
}

/** Normalize one budget response; `primary` names the bucket this route spends. */
export function normalizeBudget(raw, { callSource = 'vibe_code' } = {}) {
  if (raw === null || typeof raw !== 'object') return undefined
  const currency = typeof raw.currency === 'string' ? raw.currency : 'USD'
  const buckets = [
    bucketOf('vibe', 'Vibe', raw.vibe_budget, currency),
    bucketOf('api', 'API', raw.api_budget, currency),
  ].filter(bucket => bucket !== undefined)
  if (buckets.length === 0) return undefined
  const wanted = typeof callSource === 'string' && callSource.length > 0 ? 'vibe' : 'api'
  const primary = buckets.some(bucket => bucket.id === wanted) ? wanted : buckets[0].id
  return {
    ok: true,
    primary,
    buckets,
    fetchedAt: Date.now(),
  }
}

/**
 * Read the account budget through the first credential the API accepts.
 * Throws only when every credential fails; callers turn that into the pill's
 * error state instead of failing a model turn.
 */
export async function fetchBudget(ctx, config, fetchImpl = globalThis.fetch) {
  let candidates = []
  try { candidates = await credentialCandidates(ctx, config, fetchImpl) } catch { candidates = [] }
  if (candidates.length === 0) {
    return { ok: false, primary: config.callSource.length > 0 ? 'vibe' : 'api', error: { message: 'No Mistral credential found.', code: 'MISSING_CREDENTIAL' }, fetchedAt: Date.now() }
  }
  let lastMessage = 'Budget request failed.'
  for (const candidate of candidates) {
    try {
      const headers = { accept: 'application/json' }
      if (config.userAgent.length > 0) headers['user-agent'] = config.userAgent
      headers.authorization = `Bearer ${candidate.token}`
      for (const [name, value] of Object.entries(candidate.headers ?? {})) headers[name] = value
      const response = await fetchImpl(`${config.apiBase}/billing/budget`, {
        headers,
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) {
        lastMessage = `HTTP ${response.status}`
        continue
      }
      const payload = await response.json()
      const normalized = normalizeBudget(payload, { callSource: config.callSource })
      if (normalized !== undefined) return { ...normalized, credential: candidate.label }
      lastMessage = 'The budget response did not contain a bucket.'
    } catch (error) {
      lastMessage = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    ok: false,
    primary: config.callSource.length > 0 ? 'vibe' : 'api',
    error: { message: lastMessage.slice(0, 240), code: 'QUOTA_UNAVAILABLE' },
    fetchedAt: Date.now(),
  }
}

/** Cache one account's reading for the pill. */
export class QuotaCache {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.at = 0
    this.payload = undefined
    this.pending = undefined
  }

  async read(force = false) {
    const now = Date.now()
    const ttl = this.payload?.ok === true ? CACHE_TTL_MS : ERROR_TTL_MS
    if (!force && this.payload !== undefined && now - this.at < ttl) return this.payload
    if (this.pending !== undefined) return this.pending
    this.pending = (async () => {
      const payload = await fetchBudget(this.ctx, this.config)
      this.payload = payload
      this.at = Date.now()
      return payload
    })()
    try {
      return await this.pending
    } finally {
      this.pending = undefined
    }
  }
}
