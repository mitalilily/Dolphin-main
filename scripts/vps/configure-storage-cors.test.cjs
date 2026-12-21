const { test } = require('node:test')
const assert = require('node:assert/strict')
const { desiredRules, ORIGINS, RULE_ID } = require('./configure-storage-cors.cjs')

test('preserves existing bucket rules and makes configuration idempotent', () => {
  const unrelated = { ID: 'existing', AllowedOrigins: ['https://existing.example.test'], AllowedMethods: ['GET'] }
  const rules = desiredRules([unrelated])
  assert.deepEqual(rules[0], unrelated)
  assert.deepEqual(desiredRules(rules), rules)
  assert.equal(rules.filter((r) => r.ID === RULE_ID).length, 1)
})

test('allows browser upload/download only from the four Shopnship origins', () => {
  const rule = desiredRules()[0]
  assert.deepEqual(rule.AllowedOrigins, ORIGINS)
  assert.ok(rule.AllowedOrigins.every((origin) => new URL(origin).hostname === 'shopnship.in' || new URL(origin).hostname.endsWith('.shopnship.in')))
  assert.deepEqual(rule.AllowedMethods, ['GET', 'HEAD', 'PUT'])
  assert.equal(rule.AllowedOrigins.includes('*'), false)
})
