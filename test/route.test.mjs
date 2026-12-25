import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

test('apply registers the authenticated quota resource and it answers with both buckets', async () => {
  const routes = []
  const ctx = {
    get() { return undefined },
    llm: { registerAdapter() { return () => {} } },
    effect(fn) { fn() },
    inject(deps, callback) {
      if (deps.includes('webServer')) {
        callback({
          effect(fn) { fn() },
          webServer: {
            register(route) {
              routes.push(route)
              return () => {}
            },
          },
        })
      }
    },
  }
  apply(ctx, {})
  const route = routes.find(entry => entry.path === '/vibe-lite/quota')
  assert.ok(route, 'quota route registered')
  assert.equal(route.kind, 'exact')
  assert.equal(route.auth, 'required')

  const response = await route.resource(new Request('http://localhost/vibe-lite/quota?refresh=1'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  const payload = await response.json()
  console.log('route payload:', JSON.stringify({ ok: payload.ok, primary: payload.primary, buckets: payload.buckets?.map(bucket => ({ id: bucket.id, remaining: bucket.remainingPercent })) }))
  assert.equal(payload.ok, true)
  assert.equal(payload.primary, 'vibe')
  assert.ok(payload.buckets.some(bucket => bucket.id === 'api'))
})

test('showQuota false keeps the route out of the composition', () => {
  const routes = []
  apply({
    get() { return undefined },
    llm: { registerAdapter() { return () => {} } },
    effect(fn) { fn() },
    inject(_deps, callback) {
      callback({ effect(fn) { fn() }, webServer: { register(route) { routes.push(route); return () => {} } } })
    },
  }, { showQuota: false })
  assert.equal(routes.length, 0)
})
