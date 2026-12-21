#!/usr/bin/env node
// Run from the checkout with --apply. With no flag, prints the proposed policy.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { isDeepStrictEqual } = require('node:util')

const RULE_ID = 'shopnship-browser-documents'
const ORIGINS = [
  'https://shopnship.in',
  'https://www.shopnship.in',
  'https://app.shopnship.in',
  'https://admin.shopnship.in',
]

function desiredRules(existing = []) {
  return [...existing.filter((rule) => rule.ID !== RULE_ID), {
    ID: RULE_ID,
    AllowedOrigins: ORIGINS,
    AllowedMethods: ['GET', 'HEAD', 'PUT'],
    AllowedHeaders: ['*'],
    ExposeHeaders: ['ETag', 'Content-Disposition', 'Content-Type', 'Content-Length'],
    MaxAgeSeconds: 3600,
  }]
}

async function main() {
  const root = path.resolve(__dirname, '../..')
  const backendRequire = createRequire(path.join(root, 'apps/backend/package.json'))
  backendRequire('dotenv').config({ path: path.join(root, 'apps/backend/.env.production'), quiet: true })
  const { S3Client, GetBucketCorsCommand, PutBucketCorsCommand } = backendRequire('@aws-sdk/client-s3')
  const env = process.env
  if (!env.PROD_BUCKET || !env.R2_ENDPOINT || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw new Error('Production document storage configuration is incomplete.')
  }
  const client = new S3Client({
    region: 'auto', endpoint: env.R2_ENDPOINT,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  })
  let existing = []
  try {
    existing = (await client.send(new GetBucketCorsCommand({ Bucket: env.PROD_BUCKET }))).CORSRules || []
  } catch (error) {
    if (error.name !== 'NoSuchCORSConfiguration') throw error
  }
  const rules = desiredRules(existing)
  console.log(JSON.stringify({ origins: ORIGINS, methods: ['GET', 'HEAD', 'PUT'], preservedRules: existing.filter((r) => r.ID !== RULE_ID).length }))
  if (!process.argv.includes('--apply')) { console.log('Preview only. Pass --apply to configure the production bucket.'); return }
  if (isDeepStrictEqual(rules, existing)) { console.log('Storage CORS already configured.'); return }
  const backupIndex = process.argv.indexOf('--backup')
  const backup = backupIndex >= 0 ? process.argv[backupIndex + 1] : null
  if (backup) fs.writeFileSync(backup, JSON.stringify({ bucket: env.PROD_BUCKET, rules: existing }, null, 2), { mode: 0o600, flag: 'wx' })
  await client.send(new PutBucketCorsCommand({ Bucket: env.PROD_BUCKET, CORSConfiguration: { CORSRules: rules } }))
  console.log('Shopnship storage CORS configured; object access still requires valid signed requests.')
}

module.exports = { desiredRules, ORIGINS, RULE_ID }
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1 })
