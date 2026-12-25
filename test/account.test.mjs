/**
 * Live probe for the Mistral account (OIDC) path. It reuses the session the
 * old `dsh-mistral-vibe` plugin stored in the Harness credential file, without
 * printing any token. Not part of `npm test`.
 *
 *   node test/account.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply } from '../index.js'

const credentialsFile = process.env.DSH_CREDENTIALS_FILE
if (credentialsFile === undefined) {
  console.log('SKIP account.test.mjs: set DSH_CREDENTIALS_FILE to a Harness credentials file that contains the old Mistral account session')
  process.exit(0)
}
const text = readFileSync(credentialsFile, 'utf8')
const match = /MISTRAL_VIBE_OIDC_SESSION:\s*'((?:[^']|'')*)'/.exec(text)
assert.ok(match, 'the old plugin account session exists')
const session = JSON.parse(match[1].replace(/\n\s*/g, ' ').replaceAll("''", "'"))
assert.ok(typeof session.idToken === 'string' && session.idToken.length > 0)
assert.ok(Number(session.idTokenExpiresAt) > Date.now(), 'the stored ID token is still fresh')

const writes = []
const credentials = {
  async resolve(ref) {
    return ref === 'MISTRAL_VIBE_OIDC_SESSION'
      ? { value: JSON.stringify(session), source: 'test' }
      : undefined
  },
  async set(ref, value) { writes.push({ ref, bytes: value.length }) },
}
const holder = {}
const ctx = {
  get(name) { return name === 'credentials' ? credentials : undefined },
  llm: { registerAdapter(_providers, adapter) { holder.adapter = adapter; return () => {} } },
  effect(fn) { fn() },
  inject() {},
}

apply(ctx, { authMode: 'account' })

const chunks = []
for await (const chunk of holder.adapter.stream({
  provider: 'mistral-vibe',
  model: 'deepseek-v4-1-flash-1017',
  reasoningEffort: 'none',
  maxTokens: 16,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: account-ok' }] }],
})) chunks.push(chunk)

const reply = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
console.log('account reply:', JSON.stringify(reply), 'writes:', writes.length)
assert.ok(reply.toLowerCase().includes('account-ok'))
console.log('ACCOUNT OK')
