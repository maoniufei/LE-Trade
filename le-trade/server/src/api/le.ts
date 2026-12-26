// LE.trade's own endpoints: Profiles, Simulated Inventory, Purchase, Listings, League Phase, rates.
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { InventoryBridge } from '../domain/bridge.ts'
import { phaseTable } from '../domain/data.ts'
import { explicitLines, implicitLines } from '../domain/catalog.ts'
import { itemJson } from './item-json.ts'
import { MarketError, PRICE_ROUNDING, type Market } from '../domain/market.ts'
import { SpecError, toGiveSpec } from '../domain/item-spec.ts'
import type { RateSource } from '../domain/rates.ts'
import type { Item, Offer, Price } from '../domain/types.ts'
import { fairValueChaos } from '../domain/valuation.ts'
import { historyLabel } from '../domain/history.ts'
import { EquipError, compareEquip, equip, slotsFor } from '../domain/equipment.ts'
import { itemCategoryOptions, LEAGUE, offerOfToken, toTradeResult } from './trade.ts'
import { pack } from './character-window.ts'
import { ExchangeError, type Exchange } from '../domain/exchange.ts'
import { openMarketConsole } from '../dev/open-console.ts'
import type { BridgeClient } from '../domain/localexile.ts'
import { buildRates } from '../domain/faustus.ts'
import { league } from '../domain/league.ts'
import { listingsOf, priceCheck, PriceCheckError } from '../domain/price-check.ts'
import type { MirrorService } from '../domain/mirror-service.ts'
import { catalogBases, catalogUniques } from '../domain/catalog.ts'
import { catalogGems } from '../domain/gems.ts'
import { miscData } from '../domain/misc.ts'
import { parsePriceAdjust, priceAdjust, setPriceAdjust } from '../domain/price-adjust.ts'
import { fromGameItem, GameItemError, type GameItem } from '../domain/game-item.ts'
import { isProfileName } from '../domain/profile-name.ts'

const lines = (item: Item) => [...implicitLines(item), ...explicitLines(item)]

function fail(reply: FastifyReply, e: unknown) {
  if (e instanceof MarketError) return reply.code(e.status).send({ error: e.message })
  throw e
}

export function registerLeApi(app: FastifyInstance, market: Market, bridge: InventoryBridge, rates: RateSource, exchange: Exchange, mod: BridgeClient | null = null, mirrorService: MirrorService | null = null): void {
  // The item as the official item JSON (sections, tiers, flags) plus LE.trade's valuation and equip slots.
  // Manual price factors (the in-game price menu): every item group to pick from (each category and its top level).
  const cats = [...catalogBases.map(b => b.category), ...miscData.groups.map(g => g.category), 'map', 'gem.activegem', 'gem.supportgem', 'gem.supportgemplus']
  const priceGroups = [...new Set(cats.flatMap(c => c ? [c, c.split('.')[0]] : []))].sort()
  // The item classes by the trade site's names (only those items carry); every item name to search: uniques, gems,
  // misc items and bases (a base's factor covers every item on it that has no factor of its own).
  const groupSet = new Set(priceGroups)
  const classes = itemCategoryOptions.filter(o => groupSet.has(o.id))
  const names = [...new Map([
    ...catalogUniques.map(u => [u.name, 'unique'] as const), ...catalogGems.map(g => [g.name, 'gem'] as const),
    ...miscData.items.map(e => [e.unique ?? e.name, 'misc'] as const), ...catalogBases.map(b => [b.name, 'base'] as const),
  ]).entries()].map(([name, kind]) => ({ name, kind, low: name.toLowerCase() }))
  app.get('/api/price-adjust', async () => ({ ...priceAdjust(), classes }))
  app.get<{ Querystring: { q?: string } }>('/api/price-adjust/items', async req => {
    const q = (req.query.q ?? '').trim().toLowerCase()
    if (q.length < 2) return []
    // Names starting with the text first, then those containing it.
    const hits = names.filter(n => n.low.includes(q)).sort((a, b) => Number(!a.low.startsWith(q)) - Number(!b.low.startsWith(q)) || a.name.localeCompare(b.name))
    return hits.slice(0, 50).map(({ name, kind }) => ({ name, kind }))
  })
  // Preview for the menu: the average listing price (chaos) of the offers on the market a class or an item covers, now
  // and with `factor` set for it. Listings follow the Fair Value, so the new average is the current one times the change
  // of their average Fair Value; on at most 300 offers.
  app.get<{ Querystring: { group?: string; item?: string; factor?: string } }>('/api/price-adjust/preview', async (req, reply) => {
    const { group, item } = req.query, factor = Number(req.query.factor)
    if (!group === !item || !(factor >= 0.05 && factor <= 20)) return reply.code(400).send({ error: 'group or item, and factor 0.05..20' })
    const covers = (it: Item) => group ? it.category === group || !!it.category?.startsWith(group + '.')
      : it.name.replace(/^Foulborn /, '') === item || it.baseType === item
    const offers: Offer[] = []
    for (const o of market.offers.values()) if (covers(o.item) && offers.push(o) >= 300) break
    if (!offers.length) return { count: 0, current: null, next: null }
    const now = priceAdjust(), fair = () => offers.reduce((t, o) => t + fairValueChaos(o.item, market.phase), 0)
    const before = fair()
    const table = group ? 'groups' : 'items'
    setPriceAdjust({ ...now, [table]: { ...now[table], [(group ?? item)!]: factor } })
    let after: number
    try { after = fair() } finally { setPriceAdjust(now) }
    const current = offers.reduce((t, o) => t + o.priceChaos, 0) / offers.length
    return { count: offers.length, current: Math.round(current), next: Math.round(current * after / Math.max(before, 1e-9)) }
  })
  app.put<{ Body: unknown }>('/api/price-adjust', async (req, reply) => {
    const a = parsePriceAdjust(req.body)
    if (!a) return reply.code(400).send({ error: 'groups/items: name -> factor 0.05..20, at most 2000 each' })
    market.savePriceAdjust(a)
    return a
  })
  const view = (item: Item) => ({ ...itemJson(item, LEAGUE), fairValueChaos: fairValueChaos(item, market.phase), slots: slotsFor(item) })
  const profileOf = (p: string, reply: FastifyReply) => {
    if (!isProfileName(p)) { reply.code(400).send({ error: 'invalid profile name' }); return null }
    bridge.ensureProfile(p)
    return p
  }

  // Faustus's Currency Exchange (faustus.ts): the 3.29 economy at the League Clock's day, rolled per league. The bridge
  // mod publishes it to LocalExile's exchange (ExchangeRateStore.Publish) in place of live rates.
  app.get('/api/le/exchange-rates', async (_req, reply) => {
    const rates = buildRates(market.marketNow(), t => market.leagueDayAt(t), league().seed)
    return rates ?? reply.code(404).send({ error: 'no exchange data (data/ninja/<league>-exchange.json)' })
  })

  // The price check (PLAN-OVERLAY.md; in game Ctrl+D, in the browser /overlay): the game's item text -> Fair Value, breakdown, filters, cheapest offers.
  app.post<{ Body: { rawText?: string } }>('/api/le/price-check', async (req, reply) => {
    try { return priceCheck(req.body?.rawText ?? '', market) } catch (e) {
      if (e instanceof PriceCheckError) return reply.code(400).send({ error: e.message })
      throw e
    }
  })
  // The price check's filter changes: the cheapest offers of an edited search (and its id for "Open on LE.trade").
  app.post<{ Body: { query?: object } }>('/api/le/price-check/listings', async (req, reply) => {
    if (!req.body?.query || typeof req.body.query !== 'object') return reply.code(400).send({ error: 'query: a trade search body' })
    return listingsOf(market, req.body.query)
  })

  app.get('/api/le/state', async () => ({
    game: market.giver ? { connected: await market.giver.available(), bridge: mod ? await mod.ping() : null } : null,
    // day: the league day now (fractional, moves with the League Clock); phases: the named ones to jump to, with their day.
    phase: market.phase, day: market.leagueDayAt(market.marketNow()), phases: phaseTable.phases.map(p => ({ id: p.id, label: p.label, leagueDay: p.leagueDay })),
    rates: rates.all(), ratesSource: rates.source, ratesLeague: rates.league,
    offers: market.offers.size, profiles: bridge.listProfiles(),
    // A background fill's progress (0-1); absent when the market is filled.
    ...(market.filling ? { filling: market.filling.done / market.filling.total } : {}),
  }))

  // New offline league: a new roll of meta prices, luck, retention and first appearances; the market is regenerated.
  app.post('/api/le/league', async () => { market.newLeague(); exchange.reset(); return { seed: market.leagueSeed, phase: market.phase } })
  app.put<{ Body: { phase: string } }>('/api/le/phase', async (req, reply) => {
    try { market.setPhase(req.body.phase); exchange.reset(); return { phase: market.phase } } catch (e) { return fail(reply, e) }
  })

  // ---- dev: sales log and League Clock (npm run le -w server -- help) ----
  // The Market console polls every 2 s: its requests stay out of the log.
  app.get<{ Querystring: { limit?: string; kind?: string; since?: string } }>('/api/le/dev/sales', { logLevel: 'warn' }, async req => {
    const limit = Number(req.query.limit ?? 50), since = Number(req.query.since ?? 0)
    // The sales log is kept in market time; the dev console compares and prints wall time.
    const rows = market.salesLog.filter(s => (!req.query.kind || s.kind === req.query.kind) && market.toWallTime(s.at) > since)
    return { leagueDay: market.phase.leagueDay, total: market.salesLog.length, sales: rows.slice(-limit).map(s => ({ ...s, at: market.toWallTime(s.at) })) }
  })
  // ---- price history and market events (the site's charts and news) ----
  app.get<{ Querystring: { key?: string; hours?: string } }>('/api/le/history', { logLevel: 'warn' }, async (req, reply) => {
    const key = req.query.key ?? ''
    if (!/^(unique|gem|rare|class|base):.{1,80}$/.test(key)) return reply.code(400).send({ error: 'invalid key' })
    const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours ?? 168) || 168))
    return { key, label: historyLabel(key), points: market.history.series(key, hours, market.marketNow()).map(p => ({ ...p, t: market.toWallTime(p.t) })) }
  })
  app.get('/api/le/events', { logLevel: 'warn' }, async () => {
    const now = market.marketNow()
    return { now: market.toWallTime(now), events: market.events.recent(now).map(e => ({ ...e, start: market.toWallTime(e.start), end: market.toWallTime(e.end), active: e.start <= now && e.end > now })) }
  })
  // Dev: start a market event now (kind: streamer, gemSpike, nerf, flood, meta; empty: any).
  app.post<{ Body: { kind?: string } }>('/api/le/dev/events', async (req, reply) => {
    const e = market.startEvent(req.body?.kind || undefined)
    return e ?? reply.code(409).send({ error: 'no event could start (unknown kind, or no target fits)' })
  })
  app.post('/api/le/dev/console', async () => ({ message: openMarketConsole(Number(process.env.PORT ?? 3000)) }))
  // Market time (the mod's /letrade day, speed, pause, time reset): the league day moves on at `speed` x real time.
  app.get('/api/le/time', { logLevel: 'warn' }, async () => market.timeNow())
  // rebuild: the market built again at today's day (/letrade rebuild); league: a new league from day 1 (/letrade reset),
  // new roll, market, sales log, price history and events; Profiles' items, wallets and listings stay.
  app.put<{ Body: { day?: number; fresh?: boolean; speed?: number; reset?: boolean; rebuild?: boolean; league?: boolean } }>('/api/le/time', async (req, reply) => {
    try {
      const b = req.body ?? {}
      if (b.speed !== undefined) market.setSpeed(Number(b.speed))
      if (b.league) market.newLeague(undefined, 1, true)
      else if (b.rebuild) market.rebuild()
      else if (b.reset) market.setDay(1, !!b.fresh)
      else if (b.day !== undefined) market.setDay(Number(b.day), !!b.fresh)
      exchange.reset()
      return market.timeNow()
    } catch (e) { return fail(reply, e) }
  })
  app.get('/api/le/dev/clock', { logLevel: 'warn' }, async () => ({ phase: market.phase.id, leagueDay: market.phase.leagueDay, clock: market.clock }))
  app.put<{ Body: { minutesPerDay?: number | null; day?: number } }>('/api/le/dev/clock', async (req, reply) => {
    try { market.setClock(req.body.minutesPerDay ?? null, req.body.day); exchange.reset(); return { phase: market.phase.id, leagueDay: market.phase.leagueDay, clock: market.clock } }
    catch (e) { return fail(reply, e) }
  })

  app.get<{ Params: { profile: string } }>('/api/le/profiles/:profile', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    return {
      name: p, wallet: bridge.getWallet(p), items: bridge.getItems(p).map(view),
      listings: market.listingsOf(p).map(o => ({ ...toTradeResult(o, undefined, market.marketPausedMs), sellAt: o.sellAt === undefined ? undefined : market.toWallTime(o.sellAt), expiresAt: market.toWallTime(o.expiresAt), indexedAt: market.toWallTime(o.indexedAt), fairValueChaos: o.fairValueChaos, game: o.game ?? null })),
      sales: market.salesOf(p, 20).map(s => ({ ...s, at: market.toWallTime(s.at) })),
    }
  })

  app.post<{ Params: { profile: string }; Body: { offerId: string } }>('/api/le/profiles/:profile/purchase', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try {
      const { offer, message } = await market.purchaseAsync(p, req.body.offerId)
      return { bought: toTradeResult(offer, undefined, market.marketPausedMs), wallet: bridge.getWallet(p), inGame: !!market.giver, message }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string }; Body: { itemId: string; price: Price } }>('/api/le/profiles/:profile/listings', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try {
      const o = market.list(p, req.body.itemId, req.body.price)
      return { listing: toTradeResult(o, undefined, market.marketPausedMs), expectedMinutes: market.expectedSaleMinutes(o.item, o.priceChaos, o.fairValueChaos) }
    } catch (e) { return fail(reply, e) }
  })

  app.delete<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/listings/:id', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try { market.cancelListing(p, req.params.id); return { ok: true } } catch (e) { return fail(reply, e) }
  })

  // Auto-Price (Merchant Tab, option B): an item placed without a price gets LE.trade's Fair Value as its Price Note,
  // written the way the game writes a player's own price (with the price menu's factors).
  app.post<{ Body: { items?: { itemId: number; item: GameItem }[] } }>('/api/le/game/autoprice', async (req, reply) => {
    const list = req.body?.items
    if (!Array.isArray(list) || list.length > 500) return reply.code(400).send({ error: 'items: an array of at most 500' })
    return { notes: autoPriceNotes(market, list) }
  })

  // ---- Buying in the game (ADR 0006, phase C) ----
  // The mod asks what a simulated merchant sells (Faustus "Purchase Items" in the Market Hideout) and secures, completes or
  // releases an offer around the native purchase.
  app.get<{ Params: { character: string }; Querystring: { buyer?: string } }>('/api/le/game/merchant/:character', async (req, reply) => {
    const w = market.merchantWindow(req.params.character, market.marketNow(), req.query.buyer ?? '')
      ?? mirrorService?.merchantWindow(req.params.character)
      ?? null
    return w ?? reply.code(404).send({ error: 'no such merchant (or nothing left to sell)' })
  })
  // Trade Market panel (phase D): "Travel to Hideout" sends the listing's hideout_token (the offer id); the mod asks where it
  // leads and travels like the web's button.
  // With ?buyer= the item is reserved for that character from here on (Travel to Hideout, ADR 0006).
  app.get<{ Params: { token: string }; Querystring: { buyer?: string } }>('/api/le/game/travel/:token', async (req, reply) => {
    const o = market.offers.get(offerOfToken(req.params.token))
    if (!o) return reply.code(404).send({ error: 'offer no longer available' })
    if (req.query.buyer) { try { market.secureInGame(o.id, req.query.buyer) } catch (e) { return fail(reply, e) } }
    return travelTarget(o)
  })
  // Trade Market panel (phase D): the game items behind fetched results, as /item_give specs the mod builds (0x01e5 payloads).
  app.get<{ Querystring: { ids?: string } }>('/api/le/game/offers', async (req) => {
    const ids = (req.query.ids ?? '').split(',').filter(Boolean).slice(0, 20)
    return {
      result: ids.map(id => {
        const o = market.offers.get(id)
        if (!o) return { offerId: id, error: 'gone' }
        try { return { offerId: id, spec: toGiveSpec(o.item), price: o.price } } catch (e) {
          if (e instanceof SpecError) return { offerId: id, error: e.message }
          throw e
        }
      }),
    }
  })
  app.post<{ Body: { offerId: string; buyer: string; holdMs?: number } }>('/api/le/game/secure', async (req, reply) => {
    try { const o = market.secureInGame(req.body.offerId, req.body.buyer, req.body.holdMs); return { ok: true, price: o.price } } catch (e) { return fail(reply, e) }
  })
  app.post<{ Body: { offerId: string; buyer: string } }>('/api/le/game/complete', async (req, reply) => {
    try {
      if (mirrorService && req.body.offerId.startsWith('ms:')) {
        const ms = mirrorService.completeInGame(req.body.offerId)
        if (!ms) return reply.code(404).send({ error: 'mirror service offer no longer in rotation' })
        app.log.info(`mirror service copy: ${ms.item.name} ${ms.item.baseType} by ${req.body.buyer} from ${ms.shop} (1 Mirror + ${ms.feeDivines} Div)`)
        return { ok: true }
      }
      const o = market.completeInGame(req.body.offerId, req.body.buyer)
      app.log.info(`bought in game: ${o.item.name} by ${req.body.buyer} from ${o.merchant?.character}`)
      return { ok: true }
    } catch (e) { return fail(reply, e) }
  })
  // Without offerId: every reservation of the buyer ends (they left the hideout without buying).
  app.post<{ Body: { offerId?: string; buyer: string } }>('/api/le/game/release', async (req) => {
    if (req.body.offerId) { market.releaseInGame(req.body.offerId, req.body.buyer); return { ok: true, released: 1 } }
    return { ok: true, released: market.releaseAllOf(req.body.buyer) }
  })
  // "Travel to Hideout" (LE mode): the character goes to the seller's hideout - a player's own, or the Market Hideout for a
  // simulated merchant - where Faustus sells the item ("Purchase Items").
  app.post<{ Params: { profile: string }; Body: { offerId: string } }>('/api/le/profiles/:profile/travel', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    if (!mod) return reply.code(409).send({ error: 'not connected to the game' })
    const o = market.offers.get(req.body.offerId)
    if (!o) return reply.code(404).send({ error: 'offer no longer available' })
    // Reserved for the traveller from the click on (ADR 0006); the mod names the character it moves (the profile may be
    // the account name), and the reservation follows it there.
    try { market.secureInGame(o.id, p) } catch (e) { return fail(reply, e) }
    const r = await mod.request<{ character?: string }>('travel', { who: p, ...travelTarget(o) })
    if (!r.ok) { market.releaseInGame(o.id, p); return reply.code(409).send({ error: r.message }) }
    const character = r.data?.character
    if (character && character.toLowerCase() !== p.toLowerCase()) { market.releaseInGame(o.id, p); try { market.secureInGame(o.id, character) } catch { /* taken meanwhile */ } }
    const held = market.reservation(o.id)
    return { ok: true, message: r.message, reservedUntil: held ? new Date(market.toWallTime(held.until)).toISOString() : null }
  })

  // Bulk exchange purchase: buys whole lots of an exchange offer.
  app.post<{ Params: { profile: string }; Body: { offerId: string; lots?: number | 'max' } }>('/api/le/profiles/:profile/exchange', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try {
      const lots = req.body.lots === 'max' ? 'max' : Math.max(1, Math.floor(Number(req.body.lots ?? 1)))
      const o = exchange.buy(p, req.body.offerId, lots)
      return { offer: o, wallet: bridge.getWallet(p) }
    } catch (e) {
      if (e instanceof ExchangeError) return reply.code(400).send({ error: e.message })
      throw e
    }
  })

  // Equip (slot = official inventoryId, omitted = first fitting) or unequip (slot = null) an owned item.
  app.post<{ Params: { profile: string }; Body: { itemId: string; slot?: string | null } }>('/api/le/profiles/:profile/equip', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try { return { item: view(equip(bridge, p, req.body.itemId, req.body.slot)) } } catch (e) {
      if (e instanceof EquipError) return reply.code(400).send({ error: e.message })
      throw e
    }
  })

  // Drag & drop in the viewer: move a bag item to cell x/y of the Main Inventory (12x5), if it fits there.
  app.post<{ Params: { profile: string; itemId: string }; Body: { x: number; y: number } }>('/api/le/profiles/:profile/items/:itemId/move', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const all = bridge.getItems(p)
    const item = all.find(i => i.id === req.params.itemId)
    if (!item || item.equipped) return reply.code(404).send({ error: 'item not in inventory' })
    const x = Math.floor(Number(req.body?.x)), y = Math.floor(Number(req.body?.y))
    if (!(x >= 0 && y >= 0 && x + item.w <= 12 && y + item.h <= 5)) return reply.code(400).send({ error: 'does not fit there' })
    // Current layout of the other bag items; the target cells must be free.
    const placed = pack(all.filter(i => !i.equipped), 12, 5, true).placed.filter(o => o.item.id !== item.id)
    const hit = placed.some(o => x < o.x + o.item.w && o.x < x + item.w && y < o.y + o.item.h && o.y < y + item.h)
    if (hit) return reply.code(400).send({ error: 'cell is occupied' })
    // Pin the current layout so the others stay where they are.
    for (const o of placed) if (o.item.invX !== o.x || o.item.invY !== o.y) bridge.updateItem(p, { ...o.item, invX: o.x, invY: o.y })
    bridge.updateItem(p, { ...item, invX: x, invY: y })
    return { ok: true }
  })

  // ---- Mirror Service (Step 5: rotating perfect mirror-tier rares, 1 Mirror + shop fee in Divines) ----
  app.get('/api/le/mirror-service', async (_req, reply) => {
    if (!mirrorService) return reply.code(404).send({ error: 'mirror service not enabled' })
    const rot = mirrorService.current()
    return {
      ...rot,
      items: rot.items.map(l => ({
        id: l.id,
        templateId: l.templateId,
        title: l.title,
        build: l.build,
        slot: l.slot,
        shop: l.shop,
        crafter: l.crafter,
        owner: l.owner,
        status: l.status,
        feeDivines: l.feeDivines,
        totalChaos: l.totalChaos,
        copiesMirrored: l.copiesMirrored,
        item: itemJson(l.item, LEAGUE),
      })),
    }
  })

  app.post<{ Params: { profile: string }; Body: { serviceId: string } }>('/api/le/profiles/:profile/mirror-service', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    if (!mirrorService) return reply.code(404).send({ error: 'mirror service not enabled' })
    try {
      const { listing, copy, copiesMirrored } = mirrorService.mirrorCopy(p, req.body?.serviceId ?? '')
      return {
        copy: view(copy),
        wallet: bridge.getWallet(p),
        feeDivines: listing.feeDivines,
        copiesMirrored,
        message: `Mirrored ${copy.name} ${copy.baseType} for 1 Mirror + ${listing.feeDivines} Divines`,
      }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string }; Body: { serviceId: string } }>('/api/le/profiles/:profile/mirror-service/travel', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    if (!mirrorService) return reply.code(404).send({ error: 'mirror service not enabled' })
    if (!mod) return reply.code(409).send({ error: 'not connected to the game' })
    const listing = mirrorService.get(req.body?.serviceId ?? '')
    if (!listing) return reply.code(404).send({ error: 'mirror service item has rotated out' })
    if (listing.status === 'afk') return reply.code(409).send({ error: `${listing.shop} is AFK: try again after the full hour` })
    const r = await mod.request<{ character?: string }>('travel', {
      who: p,
      kind: 'market',
      owner: listing.crafter,
      offerId: listing.id,
    })
    if (!r.ok) return reply.code(409).send({ error: r.message })
    return { ok: true, message: r.message, feeDivines: listing.feeDivines }
  })

  // Price hint for the sell dialog: Fair Value of an owned item.
  app.get<{ Params: { profile: string; itemId: string } }>('/api/le/profiles/:profile/items/:itemId/value', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const item = bridge.getItems(p).find(i => i.id === req.params.itemId)
    if (!item) return reply.code(404).send({ error: 'item not found' })
    return { fairValueChaos: fairValueChaos(item, market.phase), price: market.toPrice(fairValueChaos(item, market.phase)), slots: slotsFor(item), equipped: item.equipped ?? null, mods: lines(item),
      compare: item.equipped ? [] : compareEquip(bridge, p, item) }
  })
}

/** Where "Travel to Hideout" leads for an offer: a player's hideout (Merchant Tab listing) or the Market Hideout. */
function travelTarget(o: Offer) {
  return o.game
    ? { kind: 'player', owner: o.game.character, account: o.game.account, league: o.game.league, itemId: o.game.itemId }
    : { kind: 'market', owner: o.merchant?.character ?? '', offerId: o.id }
}

/** The Price Notes for Merchant Tab items priced "Autoprice", by item id: Fair Value in whole Mirrors from 1 Mirror, in
 *  whole Divines from 5 Divines; between 1 and 5 Divines whole Divines only when within 5% (as Market.toPrice), else
 *  Chaos (user, 2026-12-10); none below 1 chaos or for items LE.trade cannot read. */
export function autoPriceNotes(market: Pick<Market, 'fairValue' | 'toChaos'>, list: { itemId: number; item: GameItem }[], toItem = fromGameItem): Record<string, string> {
  const notes: Record<string, string> = {}
  for (const e of list) {
    let fair: number
    try { fair = market.fairValue(toItem(e.item, `auto:${e.itemId}`)) }
    catch (err) { if (err instanceof GameItemError || err instanceof TypeError) continue; throw err }
    if (!(fair >= 1)) continue
    const unit = (['mirror', 'divine'] as const).find(c => { const each = market.toChaos({ amount: 1, currency: c }); return each > 0 && fair >= each })
    const each = unit ? market.toChaos({ amount: 1, currency: unit }) : 1
    const whole = Math.max(1, Math.round(fair / each))
    // 1-5 Div: 1.5 div stays 315c instead of jumping to 1 or 2 div
    const exact = unit !== 'divine' || fair >= 5 * each || Math.abs(whole * each - fair) <= fair * PRICE_ROUNDING
    notes[e.itemId] = unit && exact ? `~price ${whole} ${unit}` : `~price ${Math.round(fair)} chaos`
  }
  return notes
}
