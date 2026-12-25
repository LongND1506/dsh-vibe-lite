import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchBudget, normalizeBudget } from '../lib/quota.js'

const SAMPLE = {
  vibe_budget: {
    usage_percentage: 25,
    initial_budget: 100,
    included: true,
    currency: 'USD',
    reset_at: '2027-01-01T00:00:00Z',
    windows: [{ amount: 100, used: 25, usage_percentage: 25, resets_at: '2027-01-01T00:00:00Z' }],
  },
  api_budget: {
    usage_percentage: 100,
    initial_budget: 10,
    included: true,
    currency: 'USD',
    reset_at: '2027-01-01T00:00:00Z',
    windows: [{ amount: 10, used: 10, usage_percentage: 100, resets_at: '2027-01-01T00:00:00Z' }],
  },
}

test('normalizeBudget keeps both buckets and picks the spent one', () => {
  const vibe = normalizeBudget(SAMPLE, { callSource: 'vibe_code' })
  assert.equal(vibe.ok, true)
  assert.equal(vibe.primary, 'vibe')
  assert.equal(vibe.buckets.length, 2)
  assert.equal(vibe.buckets[0].remainingPercent, 75)
  assert.equal(vibe.buckets[1].remainingPercent, 0)
  assert.equal(vibe.buckets[0].used, 25)
  assert.equal(normalizeBudget(SAMPLE, { callSource: '' }).primary, 'api')
  assert.equal(normalizeBudget({}, {}), undefined)
})

test('a live budget read hits the real account through the discovered key', async () => {
  const config = {
    apiBase: 'https://api.mistral.ai/v1',
    userAgent: 'mistral-client-python/Mistral-Vibe/3.2.3',
    callSource: 'vibe_code',
    authMode: 'auto',
    apiKey: '',
    apiKeyEnv: 'MISTRAL_API_KEY',
    accountSessionRef: 'MISTRAL_VIBE_OIDC_SESSION',
    issuer: 'https://auth.mistral.ai',
    clientId: 'unused',
    audience: 'https://api.mistral.ai',
    vibeHome: '/nonexistent',
    credentialCommand: '',
  }
  const payload = await fetchBudget({ get: () => undefined }, config)
  console.log('live quota:', JSON.stringify({ ok: payload.ok, primary: payload.primary, buckets: payload.buckets?.map(bucket => ({ id: bucket.id, percent: bucket.percent, remaining: bucket.remainingPercent })) }))
  assert.equal(payload.ok, true)
  assert.ok(payload.buckets.some(bucket => bucket.id === 'vibe'))
  assert.ok(payload.buckets.some(bucket => bucket.id === 'api'))
})
