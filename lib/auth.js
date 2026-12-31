/**
 * dsh-vibe-lite — credential discovery for the Mistral/Vibe API.
 *
 * The plugin deliberately has no settings page. It finds a credential the same
 * way Mistral's own CLI does: an explicit row value, a credential command, the
 * Harness credential store (`MISTRAL_API_KEY`), `$VIBE_HOME/.env`, the Vibe CLI
 * macOS Keychain API key (`ai.mistral.vibe`), the Vibe CLI OIDC session
 * (`ai.mistral.vibe.oidc` Keychain or `$VIBE_HOME/oidc_tokens*.json`), and the
 * Mistral account session left behind by `dsh-mistral-vibe`
 * (`MISTRAL_VIBE_OIDC_SESSION`). Expired OIDC sessions are refreshed and
 * persisted back in their native format.
 */
import { execFile, exec } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { chmod, readFile, rename, writeFile } from 'node:fs/promises'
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
const OIDC_KEYCHAIN_SERVICE = 'ai.mistral.vibe.oidc'
const OIDC_KEYCHAIN_ENTRY = 'cli-oidc:v1:tokens'
const OIDC_KEY_ENTRY = 'cli-oidc:v1:key'
const OIDC_SEALED_ENTRY = 'cli-oidc:v1:sealed-tokens'
const OIDC_SEALED_AAD = Buffer.from('cli-oidc:v1:sealed-tokens', 'utf8')
const OIDC_KEY_BYTES = 32
const OIDC_NONCE_BYTES = 12
const OIDC_TAG_BYTES = 16
const REFRESH_SKEW_MS = 60 * 1000
const KEYCHAIN_TTL_MS = 60 * 1000
const KEYCHAIN_MAX_BUFFER = 256 * 1024

const keychainCache = { at: 0, value: undefined, pending: undefined }
const oidcKeychainCache = { at: 0, value: undefined, pending: undefined }
const oidcKeyCache = { at: 0, value: undefined, pending: undefined }
const endpointsCache = new Map()

/** Decode macOS `security -w` hex-encoded output when Keychain returns hex UTF-8. */
export function decodeStoredJson(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) return trimmed
  if (trimmed.length >= 2 && trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(trimmed)) {
    try {
      const decoded = Buffer.from(trimmed, 'hex').toString('utf8').trim()
      if (decoded.startsWith('{')) return decoded
    } catch { /* fall through */ }
  }
  return trimmed
}

/** Decrypt Vibe CLI's AES-256-GCM sealed OIDC payload with the keyring key. */
export function unsealVibeOidc(sealedBase64, keyBase64Url) {
  if (typeof sealedBase64 !== 'string' || typeof keyBase64Url !== 'string') return undefined
  try {
    const key = Buffer.from(keyBase64Url.trim(), 'base64url')
    if (key.byteLength !== OIDC_KEY_BYTES) return undefined
    const blob = Buffer.from(sealedBase64.trim(), 'base64')
    if (blob.byteLength < OIDC_NONCE_BYTES + OIDC_TAG_BYTES) return undefined
    const nonce = blob.subarray(0, OIDC_NONCE_BYTES)
    const ciphertext = blob.subarray(OIDC_NONCE_BYTES, blob.byteLength - OIDC_TAG_BYTES)
    const tag = blob.subarray(blob.byteLength - OIDC_TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(OIDC_SEALED_AAD)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}

/** Strip surrounding quotes from a dotenv value. */
function dotenvValue(raw) {
  let value = String(raw).trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1)
  }
  return value
}

function vibeHomeOf(config) {
  return config?.vibeHome ?? process.env.VIBE_HOME ?? join(homedir(), '.vibe')
}

function keychainEnabled(config) {
  if (config?.useKeychain === false) return false
  if (process.platform !== 'darwin') return false
  const disabled = String(process.env.VIBE_TEST_DISABLE_KEYRING ?? '').trim().toLowerCase()
  return !['1', 'true', 'yes', 'on'].includes(disabled)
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

/** Read Vibe CLI's persisted auth mechanism (`oidc` vs `api_key`). */
async function readVibeAuthMechanism(home) {
  try {
    const raw = await readFile(join(home, 'auth_mechanism.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed?.mechanism === 'string' ? parsed.mechanism.trim().toLowerCase() : undefined
  } catch {
    return undefined
  }
}

async function readMacKeychainSecret(service, account, fallbackWithoutAccount = false) {
  const attempts = [
    ['find-generic-password', '-s', service, '-a', account, '-w'],
    ...(fallbackWithoutAccount ? [['find-generic-password', '-s', service, '-w']] : []),
  ]
  for (const args of attempts) {
    try {
      const { stdout } = await execFileAsync('security', args, { timeout: 5000, maxBuffer: KEYCHAIN_MAX_BUFFER })
      const value = String(stdout ?? '').trim()
      if (value.length > 0) return value
    } catch { /* item missing or keychain locked */ }
  }
  return undefined
}

async function writeMacKeychainSecret(service, account, secret) {
  try {
    await execFileAsync('security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w', secret], {
      timeout: 10000,
      maxBuffer: 8192,
    })
    return true
  } catch {
    try {
      await execFileAsync('security', ['delete-generic-password', '-s', service, '-a', account], {
        timeout: 5000,
        maxBuffer: 8192,
      }).catch(() => {})
      await execFileAsync('security', ['add-generic-password', '-s', service, '-a', account, '-w', secret], {
        timeout: 10000,
        maxBuffer: 8192,
      })
      return true
    } catch {
      return false
    }
  }
}

async function cachedKeychain(cache, reader) {
  const now = Date.now()
  if (now - cache.at < KEYCHAIN_TTL_MS && cache.pending === undefined) return cache.value
  if (cache.pending !== undefined) return cache.pending
  cache.pending = reader()
  try {
    cache.value = await cache.pending
    cache.at = Date.now()
    return cache.value
  } finally {
    cache.pending = undefined
  }
}

/** Read the Vibe CLI's legacy API-key Keychain item on macOS; cached for a minute. */
async function readVibeKeychain(config) {
  if (!keychainEnabled(config)) return undefined
  if (typeof config?.readKeychain === 'function') {
    return config.readKeychain(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
  }
  return cachedKeychain(keychainCache, () => readMacKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, true))
}

async function readVibeOidcKeychainRaw(config) {
  if (typeof config?.readKeychain === 'function') {
    return config.readKeychain(OIDC_KEYCHAIN_SERVICE, OIDC_KEYCHAIN_ENTRY)
  }
  if (!keychainEnabled(config)) return undefined
  return cachedKeychain(oidcKeychainCache, () => readMacKeychainSecret(OIDC_KEYCHAIN_SERVICE, OIDC_KEYCHAIN_ENTRY, false))
}

async function readVibeOidcKeyRaw(config) {
  if (typeof config?.readKeychain === 'function') {
    return config.readKeychain(OIDC_KEYCHAIN_SERVICE, OIDC_KEY_ENTRY)
  }
  if (!keychainEnabled(config)) return undefined
  return cachedKeychain(oidcKeyCache, () => readMacKeychainSecret(OIDC_KEYCHAIN_SERVICE, OIDC_KEY_ENTRY, false))
}

async function writeVibeOidcKeychainRaw(config, secret) {
  if (typeof config?.writeKeychain === 'function') {
    await config.writeKeychain(OIDC_KEYCHAIN_SERVICE, OIDC_KEYCHAIN_ENTRY, secret)
    return true
  }
  if (!keychainEnabled(config)) return false
  const ok = await writeMacKeychainSecret(OIDC_KEYCHAIN_SERVICE, OIDC_KEYCHAIN_ENTRY, secret)
  if (ok) {
    oidcKeychainCache.value = secret
    oidcKeychainCache.at = Date.now()
  }
  return ok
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

function epochMs(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return 0
  return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric)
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

function parseSession(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (typeof parsed.idToken !== 'string' || typeof parsed.refreshToken !== 'string') return undefined
    return parsed
  } catch { return undefined }
}

function parseVibeOidcBundle(raw) {
  const decoded = decodeStoredJson(raw)
  if (decoded.length === 0) return undefined
  try {
    const parsed = JSON.parse(decoded)
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (typeof parsed.id_token !== 'string' || parsed.id_token.length === 0) return undefined
    return parsed
  } catch { return undefined }
}

function idTokenExpiresMs(session) {
  const explicit = epochMs(session?.idTokenExpiresAt)
  if (explicit > 0) return explicit
  const claims = decodeJwtPayload(session?.idToken)
  const exp = Number(claims?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function idTokenFresh(session, now = Date.now()) {
  if (typeof session?.idToken !== 'string' || session.idToken.length === 0) return false
  const expiresAt = idTokenExpiresMs(session)
  return expiresAt === 0 || expiresAt - REFRESH_SKEW_MS > now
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
  const issuer = (typeof session.issuer === 'string' && session.issuer.length > 0 ? session.issuer : config.issuer).replace(/\/+$/, '')
  const clientId = typeof session.clientId === 'string' && session.clientId.length > 0 ? session.clientId : config.clientId
  const endpoint = await tokenEndpoint(issuer, fetchImpl)
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: session.refreshToken,
    client_id: clientId,
  })
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  }
  if (typeof config.userAgent === 'string' && config.userAgent.length > 0) headers['user-agent'] = config.userAgent
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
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
    idTokenExpiresAt: tokens.idTokenExpiresAt > 0 ? tokens.idTokenExpiresAt : session.idTokenExpiresAt,
    expiresIn: tokens.expiresIn,
    subject: tokens.subject.length > 0 ? tokens.subject : session.subject,
    email: tokens.email.length > 0 ? tokens.email : session.email,
  }
}

async function discoverTenant(config, session, fetchImpl) {
  try {
    const audience = (typeof session.audience === 'string' && session.audience.length > 0 ? session.audience : config.audience).replace(/\/+$/, '')
    const headers = { authorization: `Bearer ${session.idToken}`, accept: 'application/json' }
    if (typeof config.userAgent === 'string' && config.userAgent.length > 0) headers['user-agent'] = config.userAgent
    const response = await fetchImpl(`${audience}/v1/users/me/workspaces?limit=100&offset=0`, {
      headers,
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

async function readVibeOidcStore(config) {
  // 1. macOS Keychain (`ai.mistral.vibe.oidc` / `cli-oidc:v1:tokens`)
  const keychainRaw = await readVibeOidcKeychainRaw(config)
  if (keychainRaw !== undefined) {
    const bundle = parseVibeOidcBundle(keychainRaw)
    if (bundle !== undefined) return { source: 'keychain', bundle }
  }

  const home = vibeHomeOf(config)

  // 2. Plain file store (`$VIBE_HOME/oidc_tokens.json`)
  const filePath = join(home, 'oidc_tokens.json')
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'))
    if (parsed?.version === 1 && parsed.entries !== null && typeof parsed.entries === 'object') {
      const entryKey = typeof parsed.entries[OIDC_KEYCHAIN_ENTRY] === 'string'
        ? OIDC_KEYCHAIN_ENTRY
        : Object.keys(parsed.entries).find(key => typeof parsed.entries[key] === 'string')
      if (entryKey !== undefined) {
        const bundle = parseVibeOidcBundle(parsed.entries[entryKey])
        if (bundle !== undefined) return { source: 'file', filePath, fileData: parsed, entryKey, bundle }
      }
    }
  } catch { /* absent or unreadable */ }

  // 3. Sealed file store (`$VIBE_HOME/oidc_tokens.sealed.json` + Keychain AES-256-GCM key)
  const sealedPath = join(home, 'oidc_tokens.sealed.json')
  try {
    const parsed = JSON.parse(await readFile(sealedPath, 'utf8'))
    const sealed = parsed?.version === 1 && typeof parsed.entries?.[OIDC_SEALED_ENTRY] === 'string'
      ? parsed.entries[OIDC_SEALED_ENTRY]
      : undefined
    if (sealed !== undefined) {
      const key = await readVibeOidcKeyRaw(config)
      const plaintext = key === undefined ? undefined : unsealVibeOidc(sealed, key)
      const bundle = plaintext === undefined ? undefined : parseVibeOidcBundle(plaintext)
      if (bundle !== undefined) return { source: 'sealed', bundle }
    }
  } catch { /* absent or unreadable */ }

  return undefined
}

/** Rebuild a Vibe CLI `OidcTokens` object using only its strict schema keys (`extra="forbid"`). */
function updatedVibeOidcBundle(original, session) {
  const next = { ...original }
  next.id_token = session.idToken
  if (typeof session.accessToken === 'string' && session.accessToken.length > 0) next.access_token = session.accessToken
  if (typeof session.refreshToken === 'string' && session.refreshToken.length > 0) next.refresh_token = session.refreshToken
  if (session.expiresIn > 0) next.expires_at = Date.now() / 1000 + session.expiresIn
  const idExpMs = idTokenExpiresMs(session)
  if (idExpMs > 0) next.id_token_expires_at = idExpMs / 1000
  if (typeof session.subject === 'string' && session.subject.length > 0) next.subject = session.subject
  if (typeof session.organizationId === 'string' && session.organizationId.length > 0) {
    next.tenant = {
      selection: typeof original.tenant?.selection === 'string' ? original.tenant.selection : '',
      organization_id: session.organizationId,
      workspace_id: typeof session.workspaceId === 'string' ? session.workspaceId : (original.tenant?.workspace_id ?? ''),
    }
  }
  return next
}

async function persistVibeOidcStore(config, store, updatedBundle) {
  const serialized = JSON.stringify(updatedBundle)
  if (store.source === 'keychain') {
    await writeVibeOidcKeychainRaw(config, serialized)
    return
  }
  if (store.source === 'file') {
    const nextFile = {
      version: 1,
      entries: { ...store.fileData.entries, [store.entryKey]: serialized },
    }
    const tmp = `${store.filePath}.tmp-${process.pid}-${Date.now()}`
    try {
      await writeFile(tmp, JSON.stringify(nextFile), { mode: 0o600 })
      await chmod(tmp, 0o600).catch(() => {})
      await rename(tmp, store.filePath)
    } catch { /* read-only store */ }
  }
}

async function vibeOidcCandidate(config, fetchImpl) {
  const store = await readVibeOidcStore(config)
  if (store === undefined) return undefined
  const bundle = store.bundle
  const claims = decodeJwtPayload(bundle.id_token)
  let session = {
    idToken: bundle.id_token,
    accessToken: typeof bundle.access_token === 'string' ? bundle.access_token : '',
    refreshToken: typeof bundle.refresh_token === 'string' ? bundle.refresh_token : '',
    idTokenExpiresAt: epochMs(bundle.id_token_expires_at) || (Number.isFinite(Number(claims?.exp)) ? Number(claims.exp) * 1000 : 0),
    issuer: typeof bundle.issuer === 'string' ? bundle.issuer : config.issuer,
    clientId: typeof bundle.client_id === 'string' ? bundle.client_id : config.clientId,
    audience: typeof bundle.audience === 'string' ? bundle.audience : config.audience,
    organizationId: typeof bundle.tenant?.organization_id === 'string' ? bundle.tenant.organization_id : '',
    workspaceId: typeof bundle.tenant?.workspace_id === 'string' ? bundle.tenant.workspace_id : '',
    subject: typeof bundle.subject === 'string' ? bundle.subject : (typeof claims?.sub === 'string' ? claims.sub : ''),
    email: typeof claims?.email === 'string' ? claims.email : undefined,
    expiresIn: 0,
  }
  let changed = false
  if (!idTokenFresh(session) && session.refreshToken.length > 0) {
    try {
      session = await refreshSession(config, session, fetchImpl)
      changed = true
    } catch {
      return undefined
    }
  }
  if (!idTokenFresh(session)) return undefined
  if (session.organizationId.length === 0) {
    const next = await discoverTenant(config, session, fetchImpl)
    if (next !== session) {
      session = next
      changed = true
    }
  }
  if (changed) {
    try {
      await persistVibeOidcStore(config, store, updatedVibeOidcBundle(bundle, session))
    } catch { /* read-only store */ }
  }
  return {
    label: 'Vibe CLI OIDC',
    kind: 'account',
    token: session.idToken,
    headers: tenantHeaders(session),
    email: session.email,
  }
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
 * working OIDC/account session exists.
 */
export async function credentialCandidates(ctx, config, fetchImpl = globalThis.fetch) {
  const mode = config.authMode ?? 'auto'
  const candidates = []
  const add = candidate => {
    if (candidate === undefined || !usableToken(candidate.token)) return
    if (candidates.some(known => known.token === candidate.token)) return
    candidates.push(candidate)
  }

  const preferVibeOidc = mode === 'auto' && await readVibeAuthMechanism(vibeHomeOf(config)) === 'oidc'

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
  }

  if (preferVibeOidc) {
    add(await vibeOidcCandidate(config, fetchImpl))
  }

  if (mode !== 'account') {
    const envKey = await readVibeEnv(config.vibeHome)
    if (envKey !== undefined) add({ label: '$VIBE_HOME/.env', kind: 'api-key', token: envKey, headers: {} })

    const keychain = await readVibeKeychain(config)
    if (keychain !== undefined) add({ label: 'Vibe CLI Keychain', kind: 'api-key', token: keychain, headers: {} })
  }

  if (mode !== 'api-key') {
    if (!preferVibeOidc) {
      add(await vibeOidcCandidate(config, fetchImpl))
    }
    add(await accountCandidate(ctx, config, fetchImpl))
  }

  return candidates
}

/** Human list of what was tried, without the secret values. */
export function triedLabels(candidates) {
  return candidates.map(candidate => candidate.label).join(', ')
}
