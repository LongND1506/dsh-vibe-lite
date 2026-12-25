/**
 * dsh-vibe-lite — credential discovery for the Mistral/Vibe API.
 *
 * The plugin deliberately has no settings page. It finds a credential the same
 * way Mistral's own CLI does, in this order: an explicit row value, a credential
 * command, the Harness credential store (`MISTRAL_API_KEY`), `$VIBE_HOME/.env`,
 * the Vibe CLI's macOS Keychain item, then the Mistral account session the old
 * `dsh-mistral-vibe` plugin left behind (refreshed when it is about to expire).
 */
import { execFile, exec } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const execAsync = promisify(exec)

export const DEFAULT_ISSUER = 'https://auth.mistral.ai'
export const DEFAULT_CLIENT_ID = '829da7e7-628f-4795-829a-8cca609c76d4'
export const DEFAULT_AUDIENCE = 'https://api.mistral.ai'
const KEYCHAIN_SERVICE = 'ai.mistral.vibe'
const KEYCHAIN_ACCOUNT = 'MISTRAL_API_KEY'
const REFRESH_SKEW_MS = 60 * 1000
const KEYCHAIN_TTL_MS = 60 * 1000

const keychainCache = { at: 0, value: undefined, pending: undefined }
const endpointsCache = new Map()

/** Strip surrounding quotes from a dotenv value. */
function dotenvValue(raw) {
  let value = String(raw).trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1)
  }
  return value
}

/** Read `MISTRAL_API_KEY` from `$VIBE_HOME/.env` (Vibe's own dotenv file). */
async function readVibeEnv(home) {
  const path = join(home ?? process.env.VIBE_HOME ?? join(homedir(), '.vibe'), '.env')
  let text
  try { text = await readFile(path, 'utf8') } catch { return undefined }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    if (trimmed.slice(0, index).trim() !== 'MISTRAL_API_KEY') continue
    const value = dotenvValue(trimmed.slice(index + 1))
    if (value.length > 0) return value
  }
  return undefined
}

/** Read the Vibe CLI's Keychain item on macOS; cached for a minute. */
async function readVibeKeychain() {
  if (process.platform !== 'darwin') return undefined
  const now = Date.now()
  if (now - keychainCache.at < KEYCHAIN_TTL_MS && keychainCache.pending === undefined) return keychainCache.value
  if (keychainCache.pending !== undefined) return keychainCache.pending
  keychainCache.pending = (async () => {
    for (const args of [
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
    ]) {
      try {
        const { stdout } = await execFileAsync('security', args, { timeout: 5000, maxBuffer: 8192 })
        const value = String(stdout ?? '').trim()
        if (value.length > 0) return value
      } catch { /* item missing or keychain locked */ }
    }
    return undefined
  })()
  try {
    keychainCache.value = await keychainCache.pending
    keychainCache.at = Date.now()
    return keychainCache.value
  } finally {
    keychainCache.pending = undefined
  }
}

/** Run a command and use its first non-empty line as a bearer token. */
async function readCredentialCommand(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  try {
    const { stdout } = await execAsync(command, { timeout: 15000, maxBuffer: 65536, shell: '/bin/sh' })
    const line = String(stdout ?? '').split(/\r?\n/).map(part => part.trim()).find(part => part.length > 0)
    return line
  } catch { return undefined }
}

function usableToken(token) {
  return typeof token === 'string' && token.length > 0 && /^[\x21-\x7E]+$/.test(token)
}

function credentialService(ctx) {
  try { return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined } catch { return undefined }
}

async function resolveRef(credentials, ref) {
  if (credentials === undefined || typeof credentials.resolve !== 'function') return undefined
  try {
    const hit = await credentials.resolve(ref)
    return typeof hit?.value === 'string' && hit.value.length > 0 ? hit : undefined
  } catch { return undefined }
}

function parseSession(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (typeof parsed.idToken !== 'string' || typeof parsed.refreshToken !== 'string') return undefined
    return parsed
  } catch { return undefined }
}

function idTokenFresh(session, now = Date.now()) {
  if (typeof session?.idToken !== 'string' || session.idToken.length === 0) return false
  const expiresAt = Number(session.idTokenExpiresAt)
  return !Number.isFinite(expiresAt) || expiresAt - REFRESH_SKEW_MS > now
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return undefined
  const part = token.split('.')[1]
  if (part === undefined) return undefined
  try {
    const text = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const claims = JSON.parse(text)
    return claims !== null && typeof claims === 'object' ? claims : undefined
  } catch { return undefined }
}

async function tokenEndpoint(issuer, fetchImpl) {
  const key = issuer.replace(/\/+$/, '')
  const cached = endpointsCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < 60 * 60 * 1000) return cached.url
  try {
    const response = await fetchImpl(`${key}/.well-known/openid-configuration`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (response.ok) {
      const body = await response.json()
      if (typeof body?.token_endpoint === 'string' && body.token_endpoint.length > 0) {
        endpointsCache.set(key, { at: Date.now(), url: body.token_endpoint })
        return body.token_endpoint
      }
    }
  } catch { /* fall through to the conventional path */ }
  return `${key}/oauth/token`
}

function normalizeTokens(raw) {
  const idToken = typeof raw?.id_token === 'string' ? raw.id_token : ''
  const claims = decodeJwtPayload(idToken)
  const expiresIn = Number(raw?.expires_in)
  return {
    idToken,
    accessToken: typeof raw?.access_token === 'string' ? raw.access_token : '',
    refreshToken: typeof raw?.refresh_token === 'string' ? raw.refresh_token : '',
    idTokenExpiresAt: Number.isFinite(Number(claims?.exp)) ? Number(claims.exp) * 1000 : 0,
    subject: typeof claims?.sub === 'string' ? claims.sub : '',
    email: typeof claims?.email === 'string' ? claims.email : '',
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 0,
  }
}

async function refreshSession(config, session, fetchImpl) {
  const endpoint = await tokenEndpoint(config.issuer, fetchImpl)
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: session.refreshToken,
    client_id: config.clientId,
  })
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': config.userAgent,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`token refresh failed with HTTP ${response.status}`)
  const tokens = normalizeTokens(await response.json())
  return {
    ...session,
    idToken: tokens.idToken.length > 0 ? tokens.idToken : session.idToken,
    accessToken: tokens.accessToken.length > 0 ? tokens.accessToken : session.accessToken,
    refreshToken: tokens.refreshToken.length > 0 ? tokens.refreshToken : session.refreshToken,
    idTokenExpiresAt: tokens.idTokenExpiresAt,
    subject: tokens.subject.length > 0 ? tokens.subject : session.subject,
    email: tokens.email.length > 0 ? tokens.email : session.email,
  }
}

async function discoverTenant(config, session, fetchImpl) {
  try {
    const response = await fetchImpl(`${config.audience.replace(/\/+$/, '')}/v1/users/me/workspaces?page=1&page_size=100`, {
      headers: { authorization: `Bearer ${session.idToken}`, accept: 'application/json', 'user-agent': config.userAgent },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return session
    const body = await response.json()
    const rows = Array.isArray(body?.workspaces) ? body.workspaces : []
    const first = rows.find(row => typeof row?.organization_id === 'string' && row.organization_id.length > 0) ?? rows[0]
    if (first === undefined) return session
    return {
      ...session,
      organizationId: typeof first.organization_id === 'string' ? first.organization_id : session.organizationId,
      workspaceId: typeof first.id === 'string' ? first.id : session.workspaceId,
    }
  } catch { return session }
}

function tenantHeaders(session) {
  const headers = {}
  if (typeof session?.organizationId === 'string' && session.organizationId.length > 0) {
    headers['x-external-organization-id'] = session.organizationId
  }
  if (typeof session?.workspaceId === 'string' && session.workspaceId.length > 0) {
    headers['x-external-workspace-id'] = session.workspaceId
  }
  return headers
}

async function accountCandidate(ctx, config, fetchImpl) {
  const credentials = credentialService(ctx)
  const ref = config.accountSessionRef
  const stored = await resolveRef(credentials, ref)
  if (stored === undefined) return undefined
  let session = parseSession(stored.value)
  if (session === undefined) return undefined
  let changed = false
  if (!idTokenFresh(session) && typeof session.refreshToken === 'string' && session.refreshToken.length > 0) {
    try {
      session = await refreshSession(config, session, fetchImpl)
      changed = true
    } catch {
      return undefined
    }
  }
  if (!idTokenFresh(session)) return undefined
  if (typeof session.organizationId !== 'string' || session.organizationId.length === 0) {
    const next = await discoverTenant(config, session, fetchImpl)
    if (next !== session) {
      session = next
      changed = true
    }
  }
  if (changed && credentials !== undefined && typeof credentials.set === 'function') {
    try { await credentials.set(ref, JSON.stringify(session)) } catch { /* read-only store */ }
  }
  return {
    label: 'Mistral account',
    kind: 'account',
    token: session.idToken,
    headers: tenantHeaders(session),
    email: typeof session.email === 'string' ? session.email : undefined,
  }
}

/**
 * Every credential worth trying, best first. A candidate is tried until one
 * request is accepted, so a stale key cannot make the route unusable while a
 * working account session exists.
 */
export async function credentialCandidates(ctx, config, fetchImpl = globalThis.fetch) {
  const mode = config.authMode ?? 'auto'
  const candidates = []
  const add = candidate => {
    if (!usableToken(candidate.token)) return
    if (candidates.some(known => known.token === candidate.token)) return
    candidates.push(candidate)
  }

  if (mode !== 'account') {
    if (typeof config.apiKey === 'string' && config.apiKey.trim().length > 0) {
      add({ label: 'row apiKey', kind: 'api-key', token: config.apiKey.trim(), headers: {} })
    }
    const command = await readCredentialCommand(config.credentialCommand)
    if (command !== undefined) add({ label: 'credentialCommand', kind: 'api-key', token: command, headers: {} })

    const credentials = credentialService(ctx)
    const ref = config.apiKeyEnv
    const hit = await resolveRef(credentials, ref)
    if (hit !== undefined) add({ label: ref, kind: 'api-key', token: hit.value.trim(), headers: {} })

    const envKey = await readVibeEnv(config.vibeHome)
    if (envKey !== undefined) add({ label: '$VIBE_HOME/.env', kind: 'api-key', token: envKey, headers: {} })

    const keychain = await readVibeKeychain()
    if (keychain !== undefined) add({ label: 'Vibe CLI Keychain', kind: 'api-key', token: keychain, headers: {} })
  }

  if (mode !== 'api-key') {
    const account = await accountCandidate(ctx, config, fetchImpl)
    if (account !== undefined) add(account)
  }

  return candidates
}

/** Human list of what was tried, without the secret values. */
export function triedLabels(candidates) {
  return candidates.map(candidate => candidate.label).join(', ')
}
