import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  confirmCompletePath,
  expiredLinkPath,
  parseConfirmOtpType,
  resolveConfirmNext,
} from './auth-confirm.ts'
import { parseAuthLinkError } from './auth-link-error.ts'

test('parseConfirmOtpType accepts email sign-in types only', () => {
  assert.equal(parseConfirmOtpType('email'), 'email')
  assert.equal(parseConfirmOtpType('magiclink'), 'magiclink')
  assert.equal(parseConfirmOtpType('signup'), 'signup')
  assert.equal(parseConfirmOtpType('recovery'), null)
  assert.equal(parseConfirmOtpType(null), null)
})

test('resolveConfirmNext prefers a safe next', () => {
  assert.equal(resolveConfirmNext({ next: '/drills' }), '/drills')
  assert.equal(resolveConfirmNext({ next: '//evil.com' }), '/')
  assert.equal(resolveConfirmNext({ next: 'https://evil.com' }), '/')
})

test('resolveConfirmNext reads next from redirect_to', () => {
  assert.equal(
    resolveConfirmNext({ redirect: 'https://proselab.io/auth/callback?next=%2Fextract%3Fa%3D1' }),
    '/extract?a=1'
  )
  assert.equal(resolveConfirmNext({ redirect: 'https://proselab.io/auth/callback' }), '/')
  assert.equal(resolveConfirmNext({ redirect: '/library' }), '/library')
  assert.equal(resolveConfirmNext({}), '/')
})

test('confirmCompletePath marks the callback request', () => {
  assert.equal(confirmCompletePath('/'), '/auth/callback?via=confirm')
  assert.equal(confirmCompletePath('/a b'), '/auth/callback?next=%2Fa+b&via=confirm')
})

test('expiredLinkPath is recognised by the existing expired-link handler', () => {
  const err = parseAuthLinkError(new URL(expiredLinkPath(), 'https://proselab.io'))
  assert.equal(err?.errorCode, 'otp_expired')
})
