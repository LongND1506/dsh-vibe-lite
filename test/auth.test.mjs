import test from 'node:test'
import assert from 'node:assert/strict'
import { credentialCandidates } from '../lib/auth.js'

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
