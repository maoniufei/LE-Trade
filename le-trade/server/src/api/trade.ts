// Official-trade-API-compatible endpoints (ADR 0002): /api/trade/data/*, /api/trade/search/:league, /api/trade/fetch/:ids.
import { randomBytes } from 'node:crypto'
import { historyKey } from '../domain/history.ts'
import { farmerLabel } from '../domain/farmers.ts'
import type { FastifyInstance } from 'fastify'
import { currencyTable } from '../domain/data.ts'
import { catalogBases, catalogMods, computeStats, resistanceCounts, searchStats, pseudoIds } from '../domain/catalog.ts'
import { catalogGems, gemByName, gemXpPercent } from '../domain/gems.ts'
import type { Market } from '../domain/market.ts'
import { Exchange } from '../domain/exchange.ts'
import { ninja } from '../domain/ninja.ts'
import { miscData, miscGroup } from '../domain/misc.ts'
import { uniqueMaps } from '../domain/maps.ts'
import type { Item, Offer, Slot } from '../domain/types.ts'
import { itemJson } from './item-json.ts'

export const LEAGUE = 'Allflame'

const SLOT_CATEGORY: Partial<Record<Slot, string>> = {
  boots: 'armour.boots', gloves: 'armour.gloves', helmet: 'armour.helmet', body: 'armour.chest',
  amulet: 'accessory.amulet', ring: 'accessory.ring', belt: 'accessory.belt', weapon: 'weapon',
}

const categoryOf = (it: Item) => it.category ?? SLOT_CATEGORY[it.slot as Slot] ?? 'other'
const rarityOf = (it: Item) => it.rarity ?? 'rare'

type MinMax = { min?: number | null; max?: number | null }
type Opt = { option?: string | null }
interface StatFilter { id: string; value?: MinMax & { weight?: number }; disabled?: boolean }
interface StatGroupQ { type?: string; filters?: StatFilter[]; disabled?: boolean; value?: MinMax }
type FilterValue = MinMax & Opt & { r?: number; g?: number; b?: number; w?: number }
type FilterBlock = { filters?: Record<string, FilterValue | undefined>; disabled?: boolean }
export interface SearchBody {
  query?: {
    type?: string | { option: string; discriminator?: string }
    name?: string | { option: string }
    term?: string
    status?: { option?: string }
    stats?: StatGroupQ[]
    filters?: Record<string, FilterBlock | undefined>
  }
  sort?: Record<string, 'asc' | 'desc'>
}

const MAX_RESULTS = 10_000
const searches = new Map<string, string[]>()
/** The body of each recent search, so /trade/search/<league>/<id> (a link from an API client) can open it. */
const queries = new Map<string, SearchBody>()

const text = (v: string | { option: string } | undefined) => (typeof v === 'string' ? v : v?.option)
/** Item type search: a gem is searched by its base gem plus the transfigured discriminator ("alt_x"), as on the
 *  official site; everything else by base type. */
function typeMatches(it: Item, type: string, disc: string | undefined): boolean {
  if (it.rarity !== 'gem') return it.baseType === type
  const g = gemByName.get(it.name)
  if (!g) return it.baseType === type
  if (g.name === type) return true
  return g.base === type && (disc ? g.disc === disc : !g.transfigured)
}
/** Searchable stats per item. Unidentified items: only their implicits (explicit mods are hidden on the official site too). */
const unidStats = new WeakMap<Item, Record<string, number>>()
function statsOf(it: Item): Record<string, number> {
  // Identified: the saved stats, with the resistance counts redone (offers saved before 0.2.2 had them wrong).
  if (!unidStats.has(it)) unidStats.set(it, it.identified !== false ? { ...it.stats, ...resistanceCounts(it.stats ?? {}) } : computeStats({ ...it, mods: [] }))
  return unidStats.get(it)!
}
const set = (v: number | null | undefined): v is number => v !== undefined && v !== null
const inRange = (v: number | undefined, r: MinMax | undefined) =>
  !r || ((!set(r.min) || (v ?? 0) >= r.min) && (!set(r.max) || (v ?? 0) <= r.max))
const hasRange = (r: MinMax | undefined) => !!r && (set(r.min) || set(r.max))

/** The value of a numeric filter (by official filter id) on an item. */
function numeric(o: Offer, id: string): number {
  const it = o.item, p = it.props ?? {}
  switch (id) {
    case 'ilvl': return it.ilvl
    case 'quality': return it.quality ?? 0
    case 'ar': return p.ar ?? 0
    case 'ev': return p.ev ?? 0
    case 'es': return p.es ?? 0
    case 'ward': return p.ward ?? 0
    case 'block': return p.block ?? 0
    case 'damage': return p.pmax !== undefined ? ((p.pmin ?? 0) + p.pmax) / 2 : 0
    case 'crit': return p.crit ?? 0
    case 'aps': return p.aps ?? 0
    case 'dps': return p.dps ?? 0
    case 'pdps': return p.pdps ?? 0
    case 'edps': return p.edps ?? 0
    case 'lvl': return it.req?.level ?? 0
    case 'str': return it.req?.str ?? 0
    case 'dex': return it.req?.dex ?? 0
    case 'int': return it.req?.int ?? 0
    case 'sockets': return (it.sockets ?? []).join('').length
    case 'links': return Math.max(0, ...(it.sockets ?? []).map(g => g.length))
    // Items without armour bases have no percentile; the old (pre-roll) items rolled at the top of the range.
    case 'base_defence_percentile': return it.props && (p.ar || p.ev || p.es || p.ward) ? it.basePercentile ?? 100 : 0
    case 'gem_level': return it.gem?.level ?? 0
    case 'gem_level_progress': return gemXpPercent(it)
    case 'map_tier': return it.map?.tier ?? 0
    case 'map_iiq': return it.map?.iiq ?? 0
    case 'map_iir': return it.map?.iir ?? 0
    case 'map_packsize': return it.map?.pack ?? 0
  }
  return 0
}
const NUMERIC = new Set(['ilvl', 'quality', 'ar', 'ev', 'es', 'ward', 'block', 'damage', 'crit', 'aps', 'dps', 'pdps', 'edps', 'lvl', 'str', 'dex', 'int', 'sockets', 'links', 'base_defence_percentile', 'gem_level', 'gem_level_progress', 'map_tier', 'map_iiq', 'map_iir', 'map_packsize'])

/** Yes/no misc filters: corrupted, mirrored, split, fractured, crafted, synthesised, veiled, enchanted, eldritch, alternate art and the influences are modelled; the rest are always "No". */
const BOOLEAN = new Set(['corrupted', 'mirrored', 'fractured_item', 'synthesised_item', 'crafted', 'enchanted', 'veiled', 'split',
  'shaper_item', 'elder_item', 'crusader_item', 'redeemer_item', 'hunter_item', 'warlord_item', 'searing_item', 'tangled_item', 'alternate_art', 'foil_variation',
  'map_blighted', 'map_uberblighted', 'map_originator', 'map_nightmare'])

const ONE = ['onesword', 'oneaxe', 'onemace', 'claw', 'dagger', 'runedagger', 'sceptre']
const GROUPS: Record<string, string[]> = {
  'weapon.one': [...ONE, 'wand'].map(w => 'weapon.' + w), 'weapon.onemelee': ONE.map(w => 'weapon.' + w),
  'weapon.twomelee': ['twosword', 'twoaxe', 'twomace', 'staff', 'warstaff'].map(w => 'weapon.' + w),
  'weapon.dagger': ['weapon.dagger', 'weapon.runedagger'], 'weapon.basedagger': ['weapon.dagger'],
  'weapon.staff': ['weapon.staff', 'weapon.warstaff'], 'weapon.basestaff': ['weapon.staff'], 'jewel.base': ['jewel'],
}
/** Official category filter: a group ("weapon.one"), a parent ("armour") or an exact category. */
const categoryMatches = (cat: string, filter: string) =>
  GROUPS[filter] ? GROUPS[filter].includes(cat) : cat === filter || cat.startsWith(filter + '.')

const INFLUENCE_FILTER: Record<string, string> = {
  shaper_item: 'shaper', elder_item: 'elder', crusader_item: 'crusader', redeemer_item: 'redeemer', hunter_item: 'hunter', warlord_item: 'warlord',
}
/** Yes/no property of an item for a misc filter. */
function flag(it: Item, id: string): boolean {
  if (id === 'corrupted') return !!it.corrupted
  if (id === 'fractured_item') return !!it.fractured
  if (id === 'crafted') return (it.mods ?? []).some(m => m.crafted)
  if (id === 'synthesised_item') return !!it.synthesised
  if (id === 'veiled') return !!it.veiled
  if (id === 'mirrored') return !!it.mirrored
  if (id === 'split') return !!it.split
  if (id === 'alternate_art') return !!it.altArt
  if (id === 'foil_variation' || id === 'foil_unique') return !!it.foil
  if (id === 'map_blighted') return it.map?.blight === 'blighted'
  if (id === 'map_uberblighted') return it.map?.blight === 'ravaged'
  if (id === 'map_originator') return !!it.map?.originator
  if (id === 'map_nightmare') return it.baseType === 'Nightmare Map'
  // Lab enchants count; a cluster jewel's passive count/theme is part of the base, as on the official site.
  if (id === 'enchanted') return !!it.enchants?.length && it.category !== 'jewel.cluster'
  // Eldritch implicits: generation 28 = Searing Exarch, 29 = Eater of Worlds.
  if (id === 'searing_item' || id === 'tangled_item') return !!it.eldritch && (it.implicits ?? []).some(m => catalogMods.get(m.id)?.generation === (id === 'searing_item' ? 28 : 29))
  if (INFLUENCE_FILTER[id]) return !!it.influences?.[INFLUENCE_FILTER[id]]
  return false
}

const INDEXED_MS: Record<string, number> = { '1hour': 3_600_000, '3hours': 3 * 3_600_000, '12hours': 12 * 3_600_000, '1day': 86_400_000, '3days': 3 * 86_400_000, '1week': 7 * 86_400_000, '2weeks': 14 * 86_400_000, '1month': 30 * 86_400_000, '2months': 60 * 86_400_000 }

/** Seller shown for an offer: the simulated merchant, or the Profile for a player's Listing (always online). */
export function sellerOf(o: Offer): { account: string; character: string; status: 'online' | 'afk' | 'offline' } {
  if (o.seller) return { account: o.seller, character: o.seller, status: 'online' }
  return o.merchant ?? { account: 'LE.trade', character: 'Merchant', status: 'online' }
}

/** The official "online" object: null when offline, with status "afk" when away. */
const onlineOf = (s: { status: string }) => s.status === 'offline' ? null : s.status === 'afk' ? { league: LEAGUE, status: 'afk' } : { league: LEAGUE }

const colourCount = (s: string, c: string) => [...s].filter(x => x === c).length

export function search(market: Market, body: SearchBody): string[] {
  const q = body.query ?? {}
  const type = text(q.type), name = text(q.name)
  const disc = typeof q.type === 'object' ? q.type?.discriminator : undefined
  const terms = (q.term ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const blocks = Object.values(q.filters ?? {}).filter((b): b is FilterBlock => !!b && !b.disabled)
  const f: Record<string, FilterValue | undefined> = Object.assign({}, ...blocks.map(b => b.filters ?? {}))
  const category = f.category?.option ?? undefined
  const rarity = f.rarity?.option ?? undefined
  const price = f.price
  const priceMinChaos = set(price?.min) ? price.min * market.toChaos({ amount: 1, currency: price.option ?? 'chaos' }) : undefined
  const priceMaxChaos = set(price?.max) ? price.max * market.toChaos({ amount: 1, currency: price.option ?? 'chaos' }) : undefined
  const numericFilters = Object.entries(f).filter(([id, v]) => NUMERIC.has(id) && hasRange(v))
  const colourFilters = (['sockets', 'links'] as const).map(id => [id, f[id]] as const).filter(([, v]) => v && (v.r || v.g || v.b || v.w))
  const boolFilters = Object.entries(f).filter(([id, v]) => BOOLEAN.has(id) && v?.option != null)
  const identified = f.identified?.option
  const groups = (q.stats ?? []).filter(g => !g.disabled)
  // Seller status: "any" shows everyone; the other options (online, onlineleague, available, securable) hide offline sellers.
  const onlineOnly = (q.status?.option ?? 'online') !== 'any'
  const maxAge = INDEXED_MS[f.indexed?.option ?? '']
  const now = market.marketNow()
  // Every offer has a fixed price; "unpriced" (offers without a buyout) therefore finds nothing.
  if (f.sale_type?.option === 'unpriced') return []
  // "Character Class" finds class-restricted items only; none of the listed items carries a class requirement.
  if (f.class?.option) return []

  const hits: Offer[] = []
  for (const o of market.offers.values()) {
    const it = o.item
    if (onlineOnly && sellerOf(o).status === 'offline') continue
    if (maxAge !== undefined && now - o.indexedAt > maxAge) continue
    if (type && !typeMatches(it, type, disc)) continue
    if (name && it.name !== name) continue
    if (terms.length) {
      const hay = `${it.name} ${it.baseType}`.toLowerCase()
      if (!terms.every(t => hay.includes(t))) continue
    }
    if (category && !categoryMatches(categoryOf(it), category)) continue
    if (rarity && (rarity === 'nonunique' ? rarityOf(it) === 'unique'
      : rarity === 'uniquefoil' ? rarityOf(it) !== 'unique' || !it.foil : rarityOf(it) !== rarity)) continue
    if (priceMinChaos !== undefined && o.priceChaos < priceMinChaos) continue
    if (priceMaxChaos !== undefined && o.priceChaos > priceMaxChaos) continue
    if (identified && (identified === 'false') !== (it.identified === false)) continue
    if (numericFilters.some(([id, r]) => !inRange(numeric(o, id), r))) continue
    if (boolFilters.some(([id, v]) => (v!.option === 'true') !== flag(it, id))) continue
    if (colourFilters.some(([id, v]) => {
      const sockets = it.sockets ?? []
      const s = id === 'links' ? sockets.reduce((a, g) => (g.length > a.length ? g : a), '') : sockets.join('')
      return colourCount(s, 'R') < (v!.r ?? 0) || colourCount(s, 'G') < (v!.g ?? 0) || colourCount(s, 'B') < (v!.b ?? 0) || colourCount(s, 'W') < (v!.w ?? 0)
    })) continue

    const stats = statsOf(it)
    let ok = true
    for (const g of groups) {
      const filters = (g.filters ?? []).filter(x => !x.disabled)
      if (!filters.length) continue
      const matches = filters.map(x => x.id in stats && inRange(stats[x.id], x.value))
      const t = g.type ?? 'and'
      if (t === 'and' && !matches.every(Boolean)) ok = false
      else if (t === 'not' && matches.some(Boolean)) ok = false
      else if (t === 'if' && filters.some((x, i) => x.id in stats && !matches[i])) ok = false
      else if (t === 'count' && !inRange(matches.filter(Boolean).length, hasRange(g.value) ? g.value : { min: 1 })) ok = false
      else if (t === 'weight' || t === 'weight2') {
        const total = filters.reduce((s, x) => s + (stats[x.id] ?? 0) * (x.value?.weight ?? 1), 0)
        if (!inRange(total, g.value)) ok = false
      }
      if (!ok) break
    }
    if (ok) hits.push(o)
  }
  // Sort: price (default), or a numeric property / "stat.<id>" as on the official site.
  const [key, dirName] = Object.entries(body.sort ?? {})[0] ?? ['price', 'asc']
  const dir = dirName === 'desc' ? -1 : 1
  const val = (o: Offer) => key === 'price' ? o.priceChaos
    : NUMERIC.has(key) ? numeric(o, key)
    : key.startsWith('stat.') ? statsOf(o.item)[key.slice(5)] ?? -1e9 : o.priceChaos
  hits.sort((a, b) => dir * (val(a) - val(b)))
  return hits.slice(0, MAX_RESULTS).map(o => o.id)
}

/** Runs a search and keeps it, so /trade/search/<league>/<id> opens it (the trade page, the price-check overlay). */
export function storedSearch(market: Market, body: SearchBody): { id: string; ids: string[] } {
  const ids = search(market, body)
  const id = randomBytes(5).toString('hex')
  searches.set(id, ids)
  queries.set(id, body)
  if (searches.size > 1000) { const old = searches.keys().next().value!; searches.delete(old); queries.delete(old) }
  return { id, ids }
}

/**
 * The listing's hideout_token as the game's Trade Market reads it (Ghidra 0x140892ba0 / 0x14088daf0): a JWT whose middle
 * part is base64 JSON with "exp" (unix seconds); an expired one shows "Token expired! Please refresh the item." and sends
 * nothing. Unsigned: LE.trade only needs the offer id back. The JSON is padded with spaces until its base64 is plain
 * (no padding, no "+" or "/"), so standard and URL-safe decoders read it alike.
 */
export function hideoutToken(offerId: string, now = Date.now(), validMs = 3_600_000): string {
  let json = JSON.stringify({ exp: Math.floor((now + validMs) / 1000), offer: offerId })
  for (let i = 0; i < 64; i++) {
    const b = Buffer.from(json).toString('base64')
    if (!/[+/=]/.test(b)) return `eyJhbGciOiJub25lIn0.${b}.le`
    json = json.slice(0, -1) + ' }'
  }
  return `eyJhbGciOiJub25lIn0.${Buffer.from(json).toString('base64url')}.le`
}

/** The offer id inside a hideout_token (or the token itself when it is a bare id). */
export function offerOfToken(token: string): string {
  const part = token.split('.')[1]
  if (!part) return token
  try { return String(JSON.parse(Buffer.from(part, 'base64').toString('utf8')).offer ?? '') } catch { return '' }
}

/** `reserved`: who holds the offer since their Travel to Hideout (Market.reservation), shown as "Reserved". */
/** `wallShift`: Market.marketPausedMs, for callers that want wall-clock timestamps (the API does; tests can omit it). */
export function toTradeResult(o: Offer, reserved?: { buyer: string; until: number }, wallShift = 0) {
  const it = o.item, s = sellerOf(o)
  return {
    id: o.id,
    listing: {
      method: 'psapi',
      indexed: new Date(o.indexedAt + wallShift).toISOString(),
      account: { name: s.account, online: onlineOf(s), lastCharacterName: s.character },
      price: { type: '~price', amount: o.price.amount, currency: o.price.currency },
      whisper: `@${s.character} Hi, I would like to buy your ${it.name} ${it.baseType} listed for ${o.price.amount} ${o.price.currency} in ${LEAGUE}`,
      // Async trade (ADR 0006): the game's Trade Market shows "Travel to Hideout" for a listing with this token; the mod
      // resolves it (offer id) to the seller's hideout or the Market Hideout.
      hideout_token: hideoutToken(o.id),
    },
    item: itemJson(it, LEAGUE),
    // LE.trade extension, ignored by official clients
    le: {
      fairValueChaos: o.fairValueChaos, priceChaos: o.priceChaos, seller: o.seller, ...(o.seller ? { player: true } : {}), slot: it.slot, rarity: rarityOf(it), historyKey: historyKey(it), ...(o.farmer ? { farmer: farmerLabel(o.farmer) } : {}), ...(it.special ? { special: it.special.label } : {}),
      // Heist trinkets are untested in the game: the site says so instead of offering Travel to Hideout.
      ...(it.category === 'accessory.trinket' ? { notInGame: true } : {}),
      ...(reserved ? { reserved: { by: reserved.buyer, until: new Date(reserved.until + wallShift).toISOString() } } : {}),
    },
  }
}

interface ExchangeBody { query?: { have?: string[]; want?: string[]; minimum?: number } }

/** The trade site's Item Category options (also the price menu's class names). */
export const itemCategoryOptions: { id: string; text: string }[] = [
    { id: 'weapon', text: 'Any Weapon' }, { id: 'weapon.one', text: 'One-Handed Weapon' }, { id: 'weapon.onemelee', text: 'One-Handed Melee Weapon' },
    { id: 'weapon.twomelee', text: 'Two-Handed Melee Weapon' }, { id: 'weapon.bow', text: 'Bow' }, { id: 'weapon.claw', text: 'Claw' },
    { id: 'weapon.dagger', text: 'Any Dagger' }, { id: 'weapon.basedagger', text: 'Base Dagger' }, { id: 'weapon.runedagger', text: 'Rune Dagger' },
    { id: 'weapon.oneaxe', text: 'One-Handed Axe' }, { id: 'weapon.onemace', text: 'One-Handed Mace' }, { id: 'weapon.onesword', text: 'One-Handed Sword' },
    { id: 'weapon.sceptre', text: 'Sceptre' }, { id: 'weapon.staff', text: 'Any Staff' }, { id: 'weapon.basestaff', text: 'Base Staff' },
    { id: 'weapon.warstaff', text: 'Warstaff' }, { id: 'weapon.twoaxe', text: 'Two-Handed Axe' }, { id: 'weapon.twomace', text: 'Two-Handed Mace' },
    { id: 'weapon.twosword', text: 'Two-Handed Sword' }, { id: 'weapon.wand', text: 'Wand' }, { id: 'weapon.rod', text: 'Fishing Rod' },
    { id: 'armour', text: 'Any Armour' }, { id: 'armour.chest', text: 'Body Armour' }, { id: 'armour.boots', text: 'Boots' },
    { id: 'armour.gloves', text: 'Gloves' }, { id: 'armour.helmet', text: 'Helmet' }, { id: 'armour.shield', text: 'Shield' },
    { id: 'armour.quiver', text: 'Quiver' },
    { id: 'accessory', text: 'Any Accessory' }, { id: 'accessory.amulet', text: 'Amulet' }, { id: 'accessory.belt', text: 'Belt' },
    { id: 'accessory.ring', text: 'Ring' }, { id: 'accessory.trinket', text: 'Trinket' },
    { id: 'jewel', text: 'Any Jewel' }, { id: 'jewel.base', text: 'Base Jewel' }, { id: 'jewel.abyss', text: 'Abyss Jewel' }, { id: 'jewel.cluster', text: 'Cluster Jewel' },
    { id: 'flask', text: 'Any Flask' }, { id: 'tincture', text: 'Tincture' }, { id: 'map', text: 'Map' },
    { id: 'gem', text: 'Any Gem' }, { id: 'gem.activegem', text: 'Skill Gem' }, { id: 'gem.supportgem', text: 'Support Gem' },
    { id: 'gem.supportgemplus', text: 'Awakened Support Gem' },
    // Non-equipment items (misc.ts), one option per category.
    ...[...new Map(miscData.groups.map(g => [g.category, g.category === 'fragment' ? 'Map Fragment' : g.label])).entries()].map(([id, text]) => ({ id, text })),
]

export function registerTradeApi(app: FastifyInstance, market: Market, exchange: Exchange): void {
  // Bulk Item Exchange: offers of simulated traders for each wanted/offered currency pair, cheapest first.
  app.post<{ Params: { league: string }; Body: ExchangeBody }>('/api/trade/exchange/:league', async (req) => {
    const q = req.body?.query ?? {}
    const want = q.want ?? [], have = q.have ?? []
    const offers = want.flatMap(w => (have.length ? have : ['chaos', 'divine']).flatMap(h => exchange.offers(w, h)))
      .filter(o => !q.minimum || o.stock >= q.minimum)
      .sort((a, b) => a.exchangeAmount / a.itemAmount - b.exchangeAmount / b.itemAmount)
      .slice(0, 100)
    const result: Record<string, unknown> = {}
    for (const o of offers) {
      result[o.id] = {
        id: o.id, item: null,
        listing: {
          method: 'psapi', indexed: new Date(o.indexedAt).toISOString(),
          account: { name: o.seller, online: { league: LEAGUE }, lastCharacterName: o.seller },
          offers: [{
            exchange: { currency: o.have, amount: o.exchangeAmount, whisper: `{0} ${o.have}` },
            item: { currency: o.want, amount: o.itemAmount, stock: o.stock, id: o.id, whisper: `{0} ${o.want}` },
          }],
          whisper: `@${o.seller} Hi, I'd like to buy your {0} for my {1} in ${LEAGUE}.`,
        },
      }
    }
    return { id: randomBytes(5).toString('hex'), complexity: null, result, total: offers.length }
  })

  app.get('/api/trade/data/leagues', async () => ({ result: [{ id: LEAGUE, realm: 'pc', text: LEAGUE }] }))

  // Pseudo group: only the totals computeStats fills in (the rest would never match), so explicit stats show up in the list too.
  const statsResult = { result: searchStats.map(g => (g.id === 'pseudo' ? { ...g, entries: g.entries.filter(e => pseudoIds.has(e.id)) } : g)) }
  app.get('/api/trade/data/stats', async () => statsResult)

  // Bases (catalog) and uniques (poe.ninja), grouped like the official list.
  const itemsResult = (() => {
    type Entry = { type: string; text?: string; name?: string; disc?: string; flags?: { unique: boolean } }
    const LABELS: Record<string, string> = { corpse: 'Corpses', ember: 'Allflame Embers', incubator: 'Incubators', wombgift: 'Wombgifts', charm: 'Wildwood Charms', chart: 'Deepwater Charts', fragment: 'Map Fragments', memoryline: 'Memories', heistmission: 'Heist', logbook: 'Expedition Logbooks', sanctum: 'Sanctum', accessory: 'Accessories', armour: 'Armour', flask: 'Flasks', gem: 'Gems', jewel: 'Jewels', weapon: 'Weapons', tincture: 'Tinctures', map: 'Maps' }
    const groups = new Map<string, Entry[]>()
    const add = (cat: string, e: Entry) => {
      const id = cat.split('.')[0]
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)!.push(e)
    }
    for (const b of catalogBases) add(b.category, { type: b.name })
    for (const e of miscData.items) add(miscGroup(e.group)!.category, e.unique ? { name: e.unique, type: e.name, text: `${e.unique} ${e.name}`, flags: { unique: true } } : { type: e.name })
    // Gems: transfigured ones under their base gem with a discriminator, as on the official site.
    for (const u of uniqueMaps) add('map', { name: u.name, type: `Map (Tier ${Math.min(16, u.tier)})`, text: `${u.name} Map (Tier ${Math.min(16, u.tier)})`, flags: { unique: true } })
    for (const g of catalogGems) add('gem', g.transfigured ? { type: g.base, text: g.name, ...(g.disc ? { disc: g.disc } : {}) } : { type: g.name })
    const seen = new Set<string>()
    for (const u of ninja?.uniques ?? []) {
      const k = u.name + '|' + u.base
      if (seen.has(k)) continue
      seen.add(k)
      add(u.category, { name: u.name, type: u.base, text: `${u.name} ${u.base}`, flags: { unique: true } })
    }
    return { result: [...groups].map(([id, entries]) => ({ id, label: LABELS[id] ?? id[0].toUpperCase() + id.slice(1), entries })) }
  })()
  app.get('/api/trade/data/items', async () => itemsResult)

  const yesNo = { options: [{ id: null, text: 'Any' }, { id: 'true', text: 'Yes' }, { id: 'false', text: 'No' }] }
  const range = (id: string, text: string, extra: Record<string, unknown> = {}) => ({ id, text, minMax: true, ...extra })
  const option = (id: string, text: string, opts = yesNo) => ({ id, text, option: opts })
  const filtersResult = {
    result: [
      {
        id: 'type_filters', title: 'Type Filters',
        filters: [
          { id: 'category', text: 'Item Category', fullSpan: true, option: { options: [
            { id: null, text: 'Any' },
            ...itemCategoryOptions,
          ] } },
          { id: 'rarity', text: 'Item Rarity', fullSpan: true, option: { options: [
            { id: null, text: 'Any' }, { id: 'normal', text: 'Normal' }, { id: 'magic', text: 'Magic' }, { id: 'rare', text: 'Rare' },
            { id: 'unique', text: 'Unique' }, { id: 'uniquefoil', text: 'Unique (Relic)' }, { id: 'nonunique', text: 'Any Non-Unique' },
          ] } },
        ],
      },
      {
        id: 'weapon_filters', title: 'Weapon Filters', hidden: true,
        filters: [range('damage', 'Damage'), range('crit', 'Critical Chance'), range('pdps', 'Physical DPS'),
          range('aps', 'Attacks per Second'), range('dps', 'Damage per Second'), range('edps', 'Elemental DPS')],
      },
      {
        id: 'armour_filters', title: 'Armour Filters', hidden: true,
        filters: [range('ar', 'Armour'), range('ev', 'Evasion'), range('es', 'Energy Shield'), range('block', 'Block'), range('ward', 'Ward'),
          range('base_defence_percentile', 'Base Percentile')],
      },
      {
        id: 'socket_filters', title: 'Socket Filters', hidden: true,
        filters: [range('sockets', 'Sockets', { sockets: true }), range('links', 'Links', { sockets: true })],
      },
      {
        id: 'req_filters', title: 'Requirements', hidden: true,
        filters: [range('lvl', 'Level'), range('str', 'Strength'), range('dex', 'Dexterity'), range('int', 'Intelligence'),
          option('class', 'Character Class', { options: [{ id: null, text: 'Any' }, ...['Scion', 'Marauder', 'Ranger', 'Witch', 'Duelist', 'Templar', 'Shadow'].map(c => ({ id: c, text: c }))] as never })],
      },
      { id: 'map_filters', title: 'Map Filters', hidden: true, filters: [range('map_tier', 'Map Tier'), range('map_packsize', 'Map Packsize'), range('map_iiq', 'Map IIQ'), range('map_iir', 'Map IIR'), option('map_blighted', 'Blighted Map'), option('map_uberblighted', 'Blight-ravaged Map'), option('map_originator', 'Originator Influenced'), option('map_nightmare', 'Nightmare Map')] },
      {
        id: 'misc_filters', title: 'Miscellaneous', hidden: true,
        filters: [
          range('quality', 'Quality'), range('ilvl', 'Item Level'), range('gem_level', 'Gem Level'), range('gem_level_progress', 'Gem Experience %'),
          option('fractured_item', 'Fractured'), option('synthesised_item', 'Synthesised'), option('searing_item', 'Searing Exarch Item'),
          option('tangled_item', 'Eater of Worlds Item'), option('shaper_item', 'Shaper Item'), option('elder_item', 'Elder Item'),
          option('crusader_item', 'Crusader Item'), option('redeemer_item', 'Redeemer Item'), option('hunter_item', 'Hunter Item'),
          option('warlord_item', 'Warlord Item'), option('alternate_art', 'Alternate Art'), option('identified', 'Identified'),
          option('corrupted', 'Corrupted'), option('mirrored', 'Mirrored'), option('split', 'Split'), option('crafted', 'Crafted'),
          option('veiled', 'Veiled'), option('enchanted', 'Enchanted'), option('foil_variation', 'Foil Variation'),
        ],
      },
      {
        id: 'trade_filters', title: 'Trade Filters', hidden: true,
        filters: [
          option('indexed', 'Listed', { options: [{ id: null, text: 'Any Time' }, { id: '1hour', text: 'Up to an Hour Ago' }, { id: '3hours', text: 'Up to 3 Hours Ago' }, { id: '12hours', text: 'Up to 12 Hours Ago' }, { id: '1day', text: 'Up to a Day Ago' }, { id: '3days', text: 'Up to 3 Days Ago' }, { id: '1week', text: 'Up to a Week Ago' }] as never }),
          option('sale_type', 'Sale Type', { options: [{ id: null, text: 'Any' }, { id: 'priced', text: 'Buyout or Fixed Price' }, { id: 'unpriced', text: 'No Listed Price' }] as never }),
          range('price', 'Buyout Price', { option: { options: [
            { id: null, text: 'Chaos Orb Equivalent' },
            ...currencyTable.currencies.map(c => ({ id: c.id, text: c.text })),
          ] } }),
        ],
      },
    ],
  }
  app.get('/api/trade/data/filters', async () => filtersResult)

  app.get('/api/trade/data/static', async () => ({
    result: [{ id: 'Currency', label: 'Currency', entries: currencyTable.currencies.map(c => ({ id: c.id, text: c.text, ...(c.image ? { image: c.image } : {}) })) }],
  }))

  app.post<{ Params: { league: string }; Body: SearchBody }>('/api/trade/search/:league', async (req) => {
    const { id, ids } = storedSearch(market, req.body ?? {})
    return { id, complexity: 1, result: ids.slice(0, 100), total: ids.length }
  })

  // LE.trade: the stored body of a recent search (the web UI opens /trade/search/<league>/<id> with it).
  app.get<{ Params: { id: string } }>('/api/le/query/:id', async (req, reply) => {
    const q = queries.get(req.params.id)
    return q ? q : reply.code(404).send({ error: 'search expired' })
  })

  app.get<{ Params: { ids: string } }>('/api/trade/fetch/:ids', async (req) => {
    const ids = req.params.ids.split(',').slice(0, 10)
    return { result: ids.map(id => market.offers.get(id)).map(o => (o ? toTradeResult(o, market.reservation(o.id), market.marketPausedMs) : null)) }
  })
}
