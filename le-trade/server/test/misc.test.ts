// Non-equipment items (misc.ts, items/misc.json): every one priced, listed, sent to the game and read back from it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { phaseAt } from '../src/domain/phase-at.ts'
import { Rng } from '../src/domain/rng.ts'
import { generateMisc, miscData, miscItem, pointsAt } from '../src/domain/misc.ts'
import { fairValueChaos } from '../src/domain/valuation.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'
import { fromGameItem, type GameItem } from '../src/domain/game-item.ts'
import { priceCheck } from '../src/domain/price-check.ts'

const game = (base: string, rarity: GameItem['rarity'] = 'normal', name: string | null = null): GameItem => ({
  base, baseName: null, name, rarity, ilvl: 83, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
  synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [], mods: [],
})

test('every misc item has a price above zero on every league day', () => {
  assert.ok(miscData.items.length >= 250)
  for (const e of miscData.items) for (const d of [0, 10, 50, miscData.days - 1]) assert.ok(pointsAt(e.price, d) > 0, `${e.unique ?? e.name} day ${d}`)
  for (const list of [miscData.blight.blighted, miscData.blight.ravaged]) {
    assert.equal(list.length, 16)
    for (const p of list) assert.ok(pointsAt(p, 20) > 0)
  }
})

test('the groups the user asked for are all there: corpses, embers, logbooks, blueprints, Sanctum, fragments', () => {
  const groups = new Set(miscData.items.map(e => e.group))
  for (const g of ['corpse', 'ember', 'incubator', 'wombgift', 'charm', 'chart', 'fragment', 'maven', 'memory', 'blueprint', 'logbook', 'chronicle', 'ultimatum', 'sanctum', 'relic', 'uniquerelic'])
    assert.ok(groups.has(g), g)
  assert.ok(miscData.items.filter(e => e.group === 'ember').length >= 70)
  assert.ok(miscData.items.filter(e => e.group === 'corpse').length >= 100)
})

test('listed misc items: valued, sent to the game by kind and seed, read back from a Merchant Tab at the same price', () => {
  const phase = phaseAt(15), rng = new Rng(5)
  const seen = new Set<string>()
  for (let i = 0; i < 1500; i++) {
    const it = generateMisc(rng, phase)!
    seen.add(it.misc!.group)
    const v = fairValueChaos(it, phase)
    assert.ok(v >= 1, it.name)
    const spec = toGiveSpec(it)
    assert.equal(spec.base, it.misc!.base)
    assert.ok(spec.misc && spec.misc.seed >= 0, it.name)
    assert.equal(toGiveSpec(it).misc!.seed, spec.misc!.seed) // the same listing makes the same item
    if (it.rarity === 'unique') assert.equal(spec.unique, it.name)
    const back = fromGameItem(game(spec.base, it.rarity === 'unique' ? 'unique' : 'normal', it.rarity === 'unique' ? it.name : null), 'x')
    assert.equal(fairValueChaos(back, phase), v, it.name)
  }
  assert.equal(seen.size, miscData.groups.length)
})

test('price check names a misc item by its name', () => {
  const e = miscData.items.find(x => x.name === 'Expedition Logbook')!
  const market = { leagueDayAt: () => 10, marketNow: () => Date.now(), toChaos: ({ amount }: { amount: number }) => amount * 200 } as never
  const text = 'Item Class: Expedition Logbooks\nRarity: Normal\nExpedition Logbook\n--------\nItem Level: 83\n'
  const r = priceCheck(text, market)
  assert.equal(r.kind, 'currency')
  assert.ok(r.fairValueChaos! > 0)
  assert.equal(miscItem(e).category, 'logbook')
})
