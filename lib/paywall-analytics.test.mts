import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isFreeUserGateExcludedPath, paywallFeatureFromPath, shouldCapturePaywallShown, whopReceiptIdFromParams } from './paywall-analytics.ts'

test('paywallFeatureFromPath uses the first path segment', () => {
  assert.equal(paywallFeatureFromPath('/extract/woolf-dalloway-open'), 'extract')
  assert.equal(paywallFeatureFromPath('/playground'), 'playground')
  assert.equal(paywallFeatureFromPath('/'), 'home')
  assert.equal(paywallFeatureFromPath(''), 'home')
  assert.equal(paywallFeatureFromPath(null), 'home')
})

test('whopReceiptIdFromParams reads Elements and legacy return params', () => {
  assert.equal(whopReceiptIdFromParams({ receipt: 'pay_legacy1' }), 'pay_legacy1')
  assert.equal(
    whopReceiptIdFromParams({ receipt_id: 'pay_elements1', payment_id: 'pay_elements1' }),
    'pay_elements1'
  )
  assert.equal(whopReceiptIdFromParams({ payment_id: 'pay_only1' }), 'pay_only1')
  assert.equal(whopReceiptIdFromParams({ receipt_id: ['pay_first1', 'pay_second1'] }), 'pay_first1')
})

test('whopReceiptIdFromParams ignores missing or malformed ids', () => {
  assert.equal(whopReceiptIdFromParams({}), undefined)
  assert.equal(whopReceiptIdFromParams({ receipt_id: 'chs_notapayment' }), undefined)
  assert.equal(whopReceiptIdFromParams({ receipt: 'pay_bad id' }), undefined)
})

test('isFreeUserGateExcludedPath hides the gate on free and checkout routes', () => {
  assert.equal(isFreeUserGateExcludedPath('/'), true)
  assert.equal(isFreeUserGateExcludedPath('/drills'), true)
  assert.equal(isFreeUserGateExcludedPath('/drills/warmup'), true)
  assert.equal(isFreeUserGateExcludedPath('/pricing'), true)
  assert.equal(isFreeUserGateExcludedPath('/pricing/success'), true)
  assert.equal(isFreeUserGateExcludedPath('/checkout/complete'), true)
  assert.equal(isFreeUserGateExcludedPath('/login'), true)
  assert.equal(isFreeUserGateExcludedPath('/signup'), true)
  assert.equal(isFreeUserGateExcludedPath('/profile'), false)
  assert.equal(isFreeUserGateExcludedPath('/exercises'), false)
  assert.equal(isFreeUserGateExcludedPath('/extract/woolf-dalloway-open'), false)
})

test('shouldCapturePaywallShown fires once when both overlays mount on a gated page', () => {
  for (const pathname of ['/profile', '/exercises', '/extract/woolf-dalloway-open']) {
    assert.equal(shouldCapturePaywallShown('free_user_gate', pathname), true)
    assert.equal(shouldCapturePaywallShown('post_trial_paywall', pathname), false)
  }
})

test('shouldCapturePaywallShown still lets the post-trial paywall fire where the gate is hidden', () => {
  for (const pathname of ['/', '/drills', '/login', '/signup']) {
    assert.equal(shouldCapturePaywallShown('post_trial_paywall', pathname), true)
  }
})

test('shouldCapturePaywallShown does not fire on checkout routes or for paying users', () => {
  assert.equal(shouldCapturePaywallShown('post_trial_paywall', '/checkout/complete'), false)
  assert.equal(shouldCapturePaywallShown('post_trial_paywall', '/checkout'), false)
  assert.equal(shouldCapturePaywallShown('free_user_gate', '/checkout/complete'), false)
  assert.equal(shouldCapturePaywallShown('post_trial_paywall', '/', { isPaying: true }), false)
  assert.equal(shouldCapturePaywallShown('free_user_gate', '/profile', { isPaying: true }), false)
  assert.equal(shouldCapturePaywallShown('post_trial_paywall', '/', { isPaying: false }), true)
})
