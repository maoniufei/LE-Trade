// The market goes on after a restart where it stopped: League Day, League Clock, Market Stock and sales log (stock-store.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { buildKey } from '../src/domain/stock-store.ts'

const open = (db: DatabaseSync, opts?: { persist?: boolean }) => new Market(db, new SimulatedInventory(db), new RateSource(), 1, opts)
const generatedIds = (m: Market) => [...m.offers.values()].filter(o => !o.seller).map(o => o.id).sort()

test('League Day and the Market Stock survive a restart', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  a.setPhase('day:12')
  const before = generatedIds(a)
  const some = a.offers.get(before[0])!
  const b = open(db)
  assert.equal(b.phase.leagueDay, 12)
  assert.deepEqual(generatedIds(b), before)
  assert.deepEqual(b.offers.get(some.id)!.price, some.price)
})

test('a named phase comes back by name, the League Clock runs on from the saved day', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  a.setPhase('week4')
  assert.equal(open(db).phase.id, 'week4')
  a.setClock(10, 30)
  const b = open(db)
  assert.equal(b.clock?.minutesPerDay, 10)
  assert.ok(Math.abs(b.phase.leagueDay - 30) < 0.01, `day ${b.phase.leagueDay}`)
})

test('the time the server was off is paused: offer clocks stay put and the same time is left', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  const o = [...a.offers.values()].find(x => !x.seller && x.sellAt !== undefined)!
  const hour = 3_600_000
  const before = { now: a.marketNow(), paused: a.marketPausedMs, indexedAt: o.indexedAt, expiresAt: o.expiresAt, sellAt: o.sellAt, repriceAt: o.repriceAt }
  const realNow = Date.now
  let b: Market
  try {
    // As if the server was off for an hour: the wall clock moved on, the saved state did not change.
    Date.now = () => realNow() + hour
    b = open(db)
    const added = b.marketPausedMs - before.paused
    assert.ok(Math.abs(added - hour) < 5_000, `pausedMs grew by ${added} ms`)
    assert.ok(Math.abs(b.marketNow() - before.now) < 5_000, `market clock moved by ${b.marketNow() - before.now} ms`)
    const p = b.offers.get(o.id)!
    // The whole downtime is in pausedMs: no offer field is moved, in memory or in the database.
    for (const k of ['indexedAt', 'expiresAt', 'sellAt', 'repriceAt'] as const) {
      assert.equal(p[k], before[k], `${k} was rewritten`)
      const leftBefore = before[k]! - before.now
      const leftAfter = p[k]! - b.marketNow()
      assert.ok(Math.abs(leftAfter - leftBefore) < 5_000, `${k}: time left ${leftBefore} -> ${leftAfter}`)
    }
  } finally { Date.now = realNow }
})

test('a restart restores the stock without rewriting the offers (old build state accepted once)', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  const ids = generatedIds(a)
  const row = db.prepare("SELECT value FROM meta WHERE key = 'market'").get() as { value: string }
  // The previous build (before pausedMs): same stock, build fingerprint 5358f82a7c4ec6af, state without pausedMs.
  const { pausedMs: _pausedMs, ...old } = JSON.parse(row.value)
  db.prepare("UPDATE meta SET value = ? WHERE key = 'market'").run(JSON.stringify({ ...old, build: '5358f82a7c4ec6af' }))
  const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
  const before = changes()
  const b = open(db)
  const written = changes() - before
  assert.deepEqual(generatedIds(b), ids, 'the old stock was accepted, not regenerated')
  assert.equal(written, 1, `startup made ${written} SQLite changes for ${ids.length} offers (only meta.market expected)`)
  const saved = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'market'").get() as { value: string }).value)
  assert.equal(saved.build, buildKey())
  assert.equal(typeof saved.pausedMs, 'number')

  // A further restart keeps the accumulated pause and again writes no offer.
  const before2 = changes()
  open(db)
  assert.equal(changes() - before2, 1, 'a second restart also leaves the stock rows alone')
})

test('a bought offer does not come back, the sales log does', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  const id = generatedIds(a)[0]
  a.secureInGame(id, 'Buyer')
  a.completeInGame(id, 'Buyer')
  const b = open(db)
  assert.equal(b.offers.has(id), false)
  assert.equal(b.salesLog.at(-1)?.buyer, 'Buyer')
})

test('LE_FRESH_STOCK=1 makes a new stock but keeps the League Day; persist off keeps nothing', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  a.setPhase('day:20')
  const before = new Set(generatedIds(a))
  process.env.LE_FRESH_STOCK = '1'
  try {
    const b = open(db)
    assert.equal(b.phase.leagueDay, 20)
    assert.equal(generatedIds(b).filter(id => before.has(id)).length, 0)
  } finally { delete process.env.LE_FRESH_STOCK }
  const c = new DatabaseSync(':memory:')
  open(c, { persist: false }).setPhase('day:20')
  assert.notEqual(open(c, { persist: false }).phase.leagueDay, 20)
})

test('maps saved at ordinary merchants move to map sellers on load', () => {
  const db = new DatabaseSync(':memory:')
  const a = open(db)
  const map = [...a.offers.values()].find(o => !o.seller && o.item.category === 'map')!
  // As if saved before map sellers existed.
  const row = db.prepare('SELECT offer FROM stock WHERE id = ?').get(map.id) as { offer: string }
  db.prepare('UPDATE stock SET offer = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.offer), merchant: { account: 'a', character: 'Old', status: 'online' } }), map.id)
  assert.equal(open(db).offers.get(map.id)!.merchant?.kind, 'maps')
})
