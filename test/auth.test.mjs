import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialCandidates, decodeStoredJson, unsealVibeOidc } from '../lib/auth.js'

function jwt(payload) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.sig`
}

test('an expired account session is refreshed and persisted', async () => {
  const stored = JSON.stringify({
    idToken: jwt({ exp: 1 }),
    refreshToken: 'refresh-token',
    idTokenExpiresAt: 1,
    organizationId: 'org-1',
    workspaceId: 'ws-1',
    email: 'someone@example.com',
  })
  const writes = []
  const ctx = {
    get(name) {
      if (name !== 'credentials') return undefined
      return {
        async resolve(ref) {
          return ref === 'MISTRAL_VIBE_OIDC_SESSION' ? { value: stored, source: 'test' } : undefined
        },
        async set(ref, value) {
          writes.push({ ref, value })
        },
      }
    },
  }
  const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'sub-1', email: 'someone@example.com' })
  const urls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    urls.push(String(url))
    if (String(url).endsWith('/.well-known/openid-configuration')) {
      return new Response(JSON.stringify({ token_endpoint: 'https://auth.test/oauth/token' }), { status: 200 })
    }
    if (String(url) === 'https://auth.test/oauth/token') {
      assert.match(String(init.body), /grant_type=refresh_token/)
      return new Response(JSON.stringify({ id_token: fresh, refresh_token: 'rotated', expires_in: 3600 }), { status: 200 })
    }
    if (String(url).includes('/v1/users/me/workspaces')) {
      return new Response(JSON.stringify({ workspaces: [] }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  try {
    const candidates = await credentialCandidates(ctx, {
      authMode: 'account',
      useKeychain: false,
      accountSessionRef: 'MISTRAL_VIBE_OIDC_SESSION',
      apiKeyEnv: 'MISTRAL_API_KEY',
      issuer: 'https://auth.test',
      clientId: 'client-1',
      audience: 'https://api.test',
      userAgent: 'test-agent/1.0',
      vibeHome: '/nonexistent',
      credentialCommand: '',
      apiKey: '',
    })
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].token, fresh)
    assert.equal(candidates[0].headers['x-external-organization-id'], 'org-1')
    assert.equal(candidates[0].headers['x-external-workspace-id'], 'ws-1')
    assert.equal(writes.length, 1)
    assert.equal(JSON.parse(writes[0].value).refreshToken, 'rotated')
    assert.ok(urls.some(url => url.endsWith('/.well-known/openid-configuration')))
  } finally {
    globalThis.fetch = original
  }
})

test('a missing credential yields no candidates instead of throwing', async () => {
  const candidates = await credentialCandidates({ get: () => undefined }, {
    authMode: 'account',
    useKeychain: false,
    apiKeyEnv: 'MISTRAL_API_KEY',
    accountSessionRef: 'MISTRAL_VIBE_OIDC_SESSION',
    issuer: 'https://auth.test',
    clientId: 'client-1',
    audience: 'https://api.test',
    userAgent: 'test-agent/1.0',
    vibeHome: '/nonexistent',
    credentialCommand: '',
    apiKey: '',
  })
  assert.deepEqual(candidates, [])
})

test('Vibe CLI OIDC Keychain bundle (including hex-encoded macOS output) is refreshed with strict schema writeback', async () => {
  const expired = jwt({ exp: 1, sub: 'sub-oidc', email: 'vibe@example.com' })
  const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'sub-oidc', email: 'vibe@example.com' })
  const originalBundle = {
    version: 1,
    issuer: 'https://auth.vibe.test',
    client_id: 'vibe-client-1',
    audience: 'https://api.vibe.test',
    subject: 'sub-oidc',
    access_token: 'old-access',
    refresh_token: 'old-refresh',
    id_token: expired,
    expires_at: 1,
    nonce: 'nonce-1',
    id_token_expires_at: 1,
    tenant: {
      selection: '',
      organization_id: 'org-vibe',
      workspace_id: 'ws-vibe',
    },
    session_id: 'sess-1',
  }
  const hexEncoded = Buffer.from(JSON.stringify(originalBundle), 'utf8').toString('hex')
  assert.equal(decodeStoredJson(hexEncoded), JSON.stringify(originalBundle))

  const writes = []
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/.well-known/openid-configuration')) {
      return new Response(JSON.stringify({ token_endpoint: 'https://auth.vibe.test/oauth/token' }), { status: 200 })
    }
    if (String(url) === 'https://auth.vibe.test/oauth/token') {
      assert.match(String(init.body), /client_id=vibe-client-1/)
      assert.match(String(init.body), /refresh_token=old-refresh/)
      return new Response(JSON.stringify({
        id_token: fresh,
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
      }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }

  const candidates = await credentialCandidates({ get: () => undefined }, {
    authMode: 'auto',
    apiKeyEnv: 'MISTRAL_API_KEY',
    accountSessionRef: 'MISTRAL_VIBE_OIDC_SESSION',
    issuer: 'https://auth.fallback.test',
    clientId: 'fallback-client',
    audience: 'https://api.fallback.test',
    userAgent: 'test-agent/1.0',
    vibeHome: '/nonexistent',
    credentialCommand: '',
    apiKey: '',
    async readKeychain(service, account) {
      if (service === 'ai.mistral.vibe.oidc' && account === 'cli-oidc:v1:tokens') return hexEncoded
      return undefined
    },
    async writeKeychain(service, account, secret) {
      writes.push({ service, account, secret })
    },
  }, fetchImpl)

  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].label, 'Vibe CLI OIDC')
  assert.equal(candidates[0].token, fresh)
  assert.equal(candidates[0].headers['x-external-organization-id'], 'org-vibe')
  assert.equal(candidates[0].headers['x-external-workspace-id'], 'ws-vibe')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].service, 'ai.mistral.vibe.oidc')
  assert.equal(writes[0].account, 'cli-oidc:v1:tokens')
  const persisted = JSON.parse(writes[0].secret)
  assert.deepEqual(Object.keys(persisted).sort(), Object.keys(originalBundle).sort())
  assert.equal(persisted.id_token, fresh)
  assert.equal(persisted.access_token, 'new-access')
  assert.equal(persisted.refresh_token, 'new-refresh')
  assert.equal(persisted.session_id, 'sess-1')
})

test('Vibe CLI OIDC file store and auth_mechanism.json precedence work offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vibe-oidc-file-'))
  try {
    const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'sub-file' })
    await writeFile(join(dir, 'auth_mechanism.json'), JSON.stringify({ version: 1, mechanism: 'oidc' }))
    await writeFile(join(dir, '.env'), 'MISTRAL_API_KEY=stale-env-key\n')
    await writeFile(join(dir, 'oidc_tokens.json'), JSON.stringify({
      version: 1,
      entries: {
        'cli-oidc:v1:tokens': JSON.stringify({
          version: 1,
          issuer: 'https://auth.mistral.ai',
          client_id: 'client-1',
          audience: 'https://api.mistral.ai',
          subject: 'sub-file',
          access_token: 'acc',
          refresh_token: 'ref',
          id_token: fresh,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          id_token_expires_at: Math.floor(Date.now() / 1000) + 3600,
          tenant: { selection: '', organization_id: 'org-f', workspace_id: 'ws-f' },
        }),
      },
    }))

    const candidates = await credentialCandidates({ get: () => undefined }, {
      authMode: 'auto',
      useKeychain: false,
      apiKeyEnv: 'MISTRAL_API_KEY',
      accountSessionRef: 'MISTRAL_VIBE_OIDC_SESSION',
      issuer: 'https://auth.mistral.ai',
      clientId: 'client-1',
      audience: 'https://api.mistral.ai',
      userAgent: 'test-agent/1.0',
      vibeHome: dir,
      credentialCommand: '',
      apiKey: '',
    })

    assert.equal(candidates.length, 2)
    assert.equal(candidates[0].label, 'Vibe CLI OIDC')
    assert.equal(candidates[0].token, fresh)
    assert.equal(candidates[1].label, '$VIBE_HOME/.env')
    assert.equal(candidates[1].token, 'stale-env-key')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Vibe CLI sealed OIDC store decrypts with AES-256-GCM keyring key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vibe-oidc-sealed-'))
  try {
    const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'sub-sealed' })
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const plaintext = JSON.stringify({
      version: 1,
      issuer: 'https://auth.mistral.ai',
      client_id: 'client-1',
      audience: 'https://api.mistral.ai',
      subject: 'sub-sealed',
      access_token: 'acc',
      refresh_token: 'ref',
      id_token: fresh,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      id_token_expires_at: Math.floor(Date.now() / 1000) + 3600,
      tenant: { selection: '', organization_id: 'org-s', workspace_id: 'ws-s' },
    })
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from('cli-oidc:v1:sealed-tokens', 'utf8'))
    const encrypted = Buffer.concat([nonce, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64')
    const keyB64 = key.toString('base64url')

    assert.equal(unsealVibeOidc(encrypted, keyB64), plaintext)

    await writeFile(join(dir, 'oidc_tokens.sealed.json'), JSON.stringify({
      version: 1,
      entries: { 'cli-oidc:v1:sealed-tokens': encrypted },
    }))

    const candidates = await credentialCandidates({ get: () => undefined }, {
      authMode: 'account',
      apiKeyEnv: 'MISTRAL_API_KEY',
      accountSessionRef: 'MISTRAL_VIBE_OIDC_SESSION',
      issuer: 'https://auth.mistral.ai',
      clientId: 'client-1',
      audience: 'https://api.mistral.ai',
      userAgent: 'test-agent/1.0',
      vibeHome: dir,
      credentialCommand: '',
      apiKey: '',
      async readKeychain(service, account) {
        if (service === 'ai.mistral.vibe.oidc' && account === 'cli-oidc:v1:key') return keyB64
        return undefined
      },
    })

    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].label, 'Vibe CLI OIDC')
    assert.equal(candidates[0].token, fresh)
    assert.equal(candidates[0].headers['x-external-organization-id'], 'org-s')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
