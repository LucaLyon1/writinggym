import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { normalizeWhopVisitorId, readWhopVisitorId } from './whop-visitor.ts'

const valid = 'wuid_k3j9x2m1p8q4r7s0t5u6'

describe('normalizeWhopVisitorId', () => {
  test('accepts the pixel id format', () => {
    assert.equal(normalizeWhopVisitorId(valid), valid)
    assert.equal(normalizeWhopVisitorId(`  ${valid}  `), valid)
  })

  test('rejects anything that is not a wuid', () => {
    assert.equal(normalizeWhopVisitorId(null), null)
    assert.equal(normalizeWhopVisitorId(''), null)
    assert.equal(normalizeWhopVisitorId('anon_123'), null)
    assert.equal(normalizeWhopVisitorId('wuid_'), null)
    assert.equal(normalizeWhopVisitorId(`wuid_${'a'.repeat(200)}`), null)
    // No injection into the cookie/metadata path.
    assert.equal(normalizeWhopVisitorId('wuid_abc; other=1'), null)
  })
})

describe('readWhopVisitorId', () => {
  test('reads _wuid from the cookie header', () => {
    assert.equal(readWhopVisitorId(`locale=en; _wuid=${valid}; theme=dark`), valid)
  })

  test('decodes a URL-encoded cookie value', () => {
    assert.equal(readWhopVisitorId(`_wuid=${encodeURIComponent(valid)}`), valid)
  })

  test('falls back to the localStorage mirror when the cookie is missing or junk', () => {
    assert.equal(readWhopVisitorId('locale=en', valid), valid)
    assert.equal(readWhopVisitorId('_wuid=not-a-wuid', valid), valid)
  })

  test('returns null when neither source holds a valid id', () => {
    assert.equal(readWhopVisitorId(null, null), null)
    assert.equal(readWhopVisitorId('_wuid=garbage', 'also-garbage'), null)
  })

  test('prefers the cookie when both are present and valid', () => {
    assert.equal(readWhopVisitorId(`_wuid=${valid}`, 'wuid_other999'), valid)
  })
})
