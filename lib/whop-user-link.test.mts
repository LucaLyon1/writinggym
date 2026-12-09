import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  canWhopOverwriteSubscription,
  findOrCreateUserForWhopMember,
  linkWhopUser,
  normalizeEmail,
  type WhopUserLinkDeps,
} from './whop-user-link.ts'

/** In-memory accounts + links, recording every write. */
function fakeDeps(init: {
  users?: Record<string, string> // email -> userId
  links?: Record<string, string> // userId -> whopUserId
} = {}) {
  const users = new Map(Object.entries(init.users ?? {}))
  const links = new Map(Object.entries(init.links ?? {}))
  const created: string[] = []
  const saved: Array<{ userId: string; whopUserId: string; source: string }> = []
  let nextId = 1

  const deps: WhopUserLinkDeps = {
    async findUserIdByWhopUserId(whopUserId) {
      for (const [userId, w] of links) if (w === whopUserId) return userId
      return null
    },
    async findWhopUserIdForUser(userId) {
      return links.get(userId) ?? null
    },
    async findUserIdByEmail(email) {
      return users.get(email) ?? null
    },
    async createUser({ email }) {
      const id = `new-${nextId++}`
      users.set(email, id)
      created.push(email)
      return id
    },
    async saveLink(input) {
      links.set(input.userId, input.whopUserId)
      saved.push(input)
    },
  }
  return { deps, created, saved, links }
}

const member = { whopUserId: 'user_abc123', email: 'Writer@Example.com ', name: 'Writer' }

describe('findOrCreateUserForWhopMember', () => {
  test('follows an existing Whop link without touching anything', async () => {
    const f = fakeDeps({ links: { 'u-1': 'user_abc123' } })
    const outcome = await findOrCreateUserForWhopMember(member, f.deps)
    assert.deepEqual(outcome, { userId: 'u-1', matchedBy: 'whop_user_id', linked: true })
    assert.equal(f.created.length, 0)
    assert.equal(f.saved.length, 0)
  })

  test('matches an existing account by normalised email and links it', async () => {
    const f = fakeDeps({ users: { 'writer@example.com': 'u-2' } })
    const outcome = await findOrCreateUserForWhopMember(member, f.deps)
    assert.deepEqual(outcome, { userId: 'u-2', matchedBy: 'email', linked: true })
    assert.deepEqual(f.saved, [{ userId: 'u-2', whopUserId: 'user_abc123', source: 'webhook' }])
    assert.equal(f.created.length, 0)
  })

  test('creates an account when nothing matches, then links it', async () => {
    const f = fakeDeps()
    const outcome = await findOrCreateUserForWhopMember(member, f.deps)
    assert.deepEqual(outcome, { userId: 'new-1', matchedBy: 'created', linked: true })
    assert.deepEqual(f.created, ['writer@example.com'])
    assert.equal(f.links.get('new-1'), 'user_abc123')
  })

  test('does not re-point an account already linked to another Whop user', async () => {
    const f = fakeDeps({
      users: { 'writer@example.com': 'u-3' },
      links: { 'u-3': 'user_someoneelse' },
    })
    const outcome = await findOrCreateUserForWhopMember(member, f.deps)
    assert.deepEqual(outcome, { userId: 'u-3', matchedBy: 'email', linked: false })
    assert.equal(f.saved.length, 0)
    assert.equal(f.links.get('u-3'), 'user_someoneelse')
  })

  test('gives up without an email instead of creating a nameless account', async () => {
    const f = fakeDeps()
    const outcome = await findOrCreateUserForWhopMember({ ...member, email: null }, f.deps)
    assert.deepEqual(outcome, { userId: null, reason: 'no_email' })
    assert.equal(f.created.length, 0)
  })

  test('rejects ids that are not Whop user ids', async () => {
    const f = fakeDeps()
    const outcome = await findOrCreateUserForWhopMember({ ...member, whopUserId: 'mber_x' }, f.deps)
    assert.deepEqual(outcome, { userId: null, reason: 'invalid_whop_user_id' })
  })

  test('records the given source', async () => {
    const f = fakeDeps({ users: { 'writer@example.com': 'u-4' } })
    await findOrCreateUserForWhopMember(member, f.deps, 'admin')
    assert.equal(f.saved[0].source, 'admin')
  })
})

describe('linkWhopUser', () => {
  test('is a no-op when the same link already exists', async () => {
    const f = fakeDeps({ links: { 'u-1': 'user_abc123' } })
    assert.equal(await linkWhopUser('u-1', 'user_abc123', f.deps, 'checkout'), true)
    assert.equal(f.saved.length, 0)
  })
})

describe('canWhopOverwriteSubscription', () => {
  test('allows no row, Whop rows, and dead rows from other providers', () => {
    assert.equal(canWhopOverwriteSubscription(null), true)
    assert.equal(canWhopOverwriteSubscription({ billing_provider: 'whop', status: 'active' }), true)
    assert.equal(canWhopOverwriteSubscription({ billing_provider: 'stripe', status: 'canceled' }), true)
  })

  test('protects live Stripe subscriptions, including past_due', () => {
    for (const status of ['active', 'trialing', 'past_due']) {
      assert.equal(canWhopOverwriteSubscription({ billing_provider: 'stripe', status }), false, status)
    }
  })
})

describe('normalizeEmail', () => {
  test('trims, lowercases and rejects junk', () => {
    assert.equal(normalizeEmail('  A@B.co '), 'a@b.co')
    assert.equal(normalizeEmail(''), null)
    assert.equal(normalizeEmail('not-an-email'), null)
    assert.equal(normalizeEmail(null), null)
  })
})
