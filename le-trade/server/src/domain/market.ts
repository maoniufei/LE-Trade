// Market Stock: generated Offers plus Profiles' Listings, with Purchase, restock, expiry and simulated buyers.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { currencyTable, envInt, generation, phaseTable, selling } from './data.ts'
import { League, league, poisson, setLeague } from './league.ts'

const randomSeed = () => (Math.random() * 0x7fffffff) | 0
import { rollUnique, setGenerationBias } from './generator.ts'
import { catalogUniques } from './catalog.ts'
import type { InventoryBridge } from './bridge.ts'
import type { ItemGiver } from './localexile.ts'
import type { RateSource } from './rates.ts'
import { Rng } from './rng.ts'
import type { Item, Offer, Phase, Price, Sale, Wallet } from './types.ts'
import { MAP_TABS, MerchantPool, mapTabOf } from './merchants.ts'
import { phaseAt, resolvePhase } from './phase-at.ts'
import { buildKey, STOCK_VERSION, StockStore, type MarketState } from './stock-store.ts'
import { fairValueChaos } from './valuation.ts'
import { expectedMinutes, pickBuyer, playerMinutes, samplePlayerSale, sampleSale, setDemandHook } from './agents/buyers.ts'
import { MarketEvents, type EventState, type MarketEvent } from './events.ts'
import { PriceHistory } from './history.ts'
import { farmerLabel } from './farmers.ts'
import { askingFactor, demandMarkup, pickSeller, repricedChaos, sellerType } from './agents/sellers.ts'
import { buildListings, buildListingsAsync, extrasShare, fairValueIn, makeListing, type GenCtx, type Made } from './listing-gen.ts'
import { SupplyFeedback, type FeedbackState } from './agents/feedback.ts'
import { pay, receive } from './wallet.ts'
import { fromGameItem, GameItemError, type GameItem } from './game-item.ts'
import { SpecError, toGiveSpec, type GiveSpec } from './item-spec.ts'
import { setPriceAdjust, type PriceAdjust } from './price-adjust.ts'

const HOUR = 3_600_000
/** One completed sale for the dev sales log. kind: simulated buyer of a generated offer, of a Listing, a Profile on the
 *  site, a character in the game. */
export interface SaleLogEntry {
  at: number; kind: 'simulated' | 'listing' | 'profile' | 'game'; item: string; rarity: string; slot: string
  price: Price; priceChaos: number; fairValueChaos: number; buyer: string; seller: string; listedMinutes: number; leagueDay: number
}
/** One offer in a Market Hideout merchant window: its cell, price and the item as an /item_give spec. */
export interface MerchantWindowItem { offerId: string; x: number; y: number; w: number; h: number; price: Price; spec: GiveSpec; name: string }
/** What a simulated merchant sells, as Merchant Tabs (phase C). */
export interface MerchantWindow { character: string; account: string; tabs: { name: string; items: MerchantWindowItem[] }[]; skipped: string[] }
/** Answer of the game to a Merchant Tab sale (the mod's "sold"). */
export interface GameSaleAnswer { ok: boolean; message: string; code?: string }
/** When the game did not answer a sale (Gateway busy or down), the next try. */
const GAME_SALE_RETRY_MS = 60_000
/** expiresAt of a Listing that never expires (JSON has no Infinity). */
const NEVER = Number.MAX_SAFE_INTEGER

/** One account's Merchant Tab in one league, as the le-trade-bridge mod writes it (data/mods/le-trade-bridge/merchant/). */
export interface MerchantSnapshot {
  account: string; league: string; character: string
  /** The visible tabs in button order (older mod versions sent none). */
  tabs?: MerchantTab[]
  items: { itemId: number; tab: number; x: number; y: number; note: string | null; price: Price | null; item: GameItem }[]
}
export interface MerchantTab { tab: number; name: string; position: number; type: number; colour: { r: number; g: number; b: number }; width: number; height: number }
/** One account's Merchant Tabs in one league as the game lays them out: every tab and every item in its cell, listed or not. */
export interface MerchantShop {
  account: string; league: string; character: string
  tabs: MerchantTab[]
  /** `offerId` when the item is listed; `item` null when LE.trade cannot show it (not equipment). */
  items: { itemId: number; tab: number; x: number; y: number; note: string | null; offerId: string | null; item: Item | null }[]
}
/** How far a whole-divine price may be off the value before the price is given in chaos instead. */
export const PRICE_ROUNDING = 0.05

export class MarketError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

/** The offers by id; tells the Market Stock's store which generated Offers were listed or left. */
class OfferMap extends Map<string, Offer> {
  onSet: ((o: Offer) => void) | null = null
  onDelete: ((o: Offer) => void) | null = null
  override set(id: string, o: Offer): this { super.set(id, o); this.onSet?.(o); return this }
  /** Puts an Offer read from the store into the map without onSet: it is already persisted and must not be rewritten. */
  restore(id: string, o: Offer): void { super.set(id, o) }
  override delete(id: string): boolean {
    const o = super.get(id)
    if (!super.delete(id)) return false
    this.onDelete?.(o!)
    return true
  }
}
const generated = (o: Offer) => !o.seller && !o.game
/** The last sales kept in memory for the sales feed. */
const SALES_CAP = 500
/** Mod setting "Max market offers" (LE_MAX_OFFERS): caps every phase's Market Stock target; unset: the phase's. */
const maxOffers = () => envInt('LE_MAX_OFFERS', 500, 1_000_000) ?? Infinity
/** Mod setting "Max new listings per minute" (LE_MAX_RESTOCK): caps the restock; unset or 0: the phase's. */
const maxRestock = () => envInt('LE_MAX_RESTOCK', 0, 100_000) ?? 0

export class Market {
  readonly offers: Map<string, Offer> = new OfferMap()
  /** Writes the Market Stock, League Day / Clock and sales log to the database (null: in memory only, simulation). */
  private store: StockStore | null
  phase: Phase
  private rng: Rng
  private restockCarry = 0
  /** Real time the market was stopped (downtime of past restarts), in ms. Offer clocks stay in the market clock:
   *  `Date.now() - pausedMs`. Kept in meta.market (MarketState.pausedMs) and never baked into the offers. */
  private pausedMs = 0
  private merchants: MerchantPool
  /** A background fill's progress (listings made of the fill's total); null when the market is filled. */
  filling: { done: number; total: number } | null = null
  /** True only while the first background slice is still listing unique copies. */
  private uniqueFilling = false
  /** Next catalogUniques index while uniqueFilling; this is what makes a background fill resumable. */
  private uniqueCursor: number | undefined
  /** Counts fills: a new fill (setPhase) stops a background fill still running. */
  private fillJob = 0
  private readonly background: boolean
  /** Set when purchases go into the game (LE_BRIDGE=localexile, P5 step 2); else into the Simulated Inventory. */
  giver: ItemGiver | null = null
  /** Offers being delivered to the game right now: nobody else can buy them meanwhile. */
  private delivering = new Set<string>()
  /**
   * Carries out the sale of a Merchant Tab Listing in the game (ASYNC-TRADE.md phase B, the mod's "sold"): the item leaves
   * the tab and its price goes to the seller's Earnings. Set in LE mode; without it such Listings wait.
   */
  sellInGame: ((o: Offer, buyer: string) => Promise<GameSaleAnswer>) | null = null
  /** Merchant Tab Listings whose sale the game is carrying out now. */
  private sellingInGame = new Set<string>()
  /** Offers held for a buyer in the game (ADR 0006: "secure"), by offer id, until `until` (ms). Nobody else can buy them. */
  private securedInGame = new Map<string, { buyer: string; until: number }>()
  /** The Merchant Tabs as the game lays them out, by "account@league" (from the snapshots; not saved, the mod rewrites them). */
  readonly merchantShops = new Map<string, MerchantShop>()
  /** Supply feedback (ADR 0008 stage 2): what simulated buyers bought steers generation and scarcity. */
  readonly feedback: SupplyFeedback
  /** Market events (events.json): news that moves part of the market for a while. */
  readonly events: MarketEvents
  /** Called when a market event starts (the server logs it). */
  onEvent: ((e: MarketEvent) => void) | null = null
  private floodCarry = new Map<string, number>()
  /** What sold for how much, per item kind and hour (the site's price history). */
  readonly history: PriceHistory
  /** Simulated sales of generated Offers by Buyer Type since start (simulation, diagnostics). */
  readonly soldByBuyer = new Map<string, number>()
  /** Called on each simulated sale of a generated Offer (the offline simulation measures with it). */
  onSimulatedSale: ((o: Offer, buyer: string) => void) | null = null

  /**
   * `seed`: a fixed league seed (LE_SEED); without one the league seed is kept in the database and rolled on New League.
   * `persist` (default on): after a restart the market goes on where it stopped (stock-store.ts): League Day, League
   * Clock, Market Stock and sales log. Off: every start is a fresh market at the default phase (offline simulation).
   * `background` (the server): a fill lists the uniques at once and the rest while the server serves (`filling`).
   */
  constructor(private db: DatabaseSync, private bridge: InventoryBridge, private rates: RateSource, private seed?: number, opts: { persist?: boolean; background?: boolean } = {}) {
    this.background = !!opts.background
    this.phase = phaseTable.phases.find(p => p.id === phaseTable.default) ?? phaseTable.phases[0]
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const stored = db.prepare("SELECT value FROM meta WHERE key = 'leagueSeed'").get() as { value: string } | undefined
    this.seed = seed ?? (stored ? Number(stored.value) : this.storeSeed(randomSeed()))
    setLeague(new League(this.seed))
    const pa = db.prepare("SELECT value FROM meta WHERE key = 'priceAdjust'").get() as { value: string } | undefined
    if (pa) setPriceAdjust(JSON.parse(pa.value) as PriceAdjust)
    this.rng = new Rng(this.seed)
    this.merchants = new MerchantPool(new Rng(this.seed ^ 0x5eed), 2500)
    this.store = opts.persist === false ? null : new StockStore(db, SALES_CAP)
    const state = this.store?.loadState()
    const wallNow = Date.now()
    // The market clock stands still while the server is off. Total downtime is one number in the state; the restored
    // offers stay in the market clock and are neither moved nor rewritten at startup.
    this.pausedMs = state ? (state.pausedMs ?? 0) + Math.max(0, wallNow - state.savedAt) : 0
    const now = wallNow - this.pausedMs
    this.now = now
    if (state) this.restorePhase(state, now)
    this.rates.setDay(this.phase.leagueDay)
    const fb = db.prepare("SELECT value FROM meta WHERE key = 'feedback'").get() as { value: string } | undefined
    this.feedback = new SupplyFeedback(undefined, fb ? JSON.parse(fb.value) as FeedbackState : SupplyFeedback.empty(now))
    setGenerationBias(this.feedback)
    const ev = opts.persist === false ? undefined : db.prepare("SELECT value FROM meta WHERE key = 'events'").get() as { value: string } | undefined
    this.events = new MarketEvents(ev ? JSON.parse(ev.value) as EventState : undefined)
    setDemandHook(item => this.events.demandFactor(item, this.now))
    this.history = new PriceHistory(db)
    db.exec('CREATE TABLE IF NOT EXISTS listings (id TEXT PRIMARY KEY, offer TEXT NOT NULL)')
    db.exec('CREATE TABLE IF NOT EXISTS sales (id TEXT PRIMARY KEY, profile TEXT NOT NULL, sale TEXT NOT NULL, at INTEGER NOT NULL)')
    for (const row of db.prepare('SELECT offer FROM listings').all() as { offer: string }[]) {
      const o = JSON.parse(row.offer) as Offer
      this.offers.set(o.id, o)
    }
    const store = this.store
    if (store) {
      const offers = this.offers as OfferMap
      offers.onSet = o => { if (generated(o)) store.changed(o) }
      offers.onDelete = o => { if (generated(o)) store.removed(o.id) }
      this.salesLog.push(...store.loadSales())
    }
    if (state && this.restoreStock(state)) {
      this.trimStock()
      // Stopped during a background fill: regular listings resume; a saved unique cursor resumes that slice too.
      // Far below the target (a higher Performance level was chosen): filled up now, the restock alone takes hours.
      const missing = this.offerTarget() - this.generatedCount()
      if (state.filling !== undefined || state.uniqueCursor !== undefined)
        this.fillStock(now, state.filling ?? 0, state.uniqueCursor)
      else if (missing > this.offerTarget() * 0.1) this.fillStock(now, missing)
    } else {
      // No stock of this league and build: a fresh one for the phase (as setPhase makes it).
      if (state) this.rng = new Rng(this.seed ^ Math.imul(this.phase.leagueDay, 0x9e3779b1))
      store?.clear()
      this.fillStock(now)
    }
    // Saved as of now, not as of the start: filling a big market takes a while, and a restart moves the clocks on by
    // the time since this save.
    this.save()
  }

  // ---- persistence (stock-store.ts) ----
  /** League Day and League Clock as they were. The Clock goes on from that day: the time the server was off does not count. */
  private restorePhase(s: MarketState, now: number): void {
    const named = phaseTable.phases.find(p => p.id === s.phaseId && p.leagueDay === s.day)
    this.phase = named ?? (Number.isFinite(s.day) && s.day > 0 ? phaseAt(s.day) : this.phase)
    this.clock = s.clock ? { minutesPerDay: s.clock.minutesPerDay, day0: this.phase.leagueDay, t0: now } : null
  }

  /** The saved Market Stock, if it is this league's and this build's. Its clocks (listed, expiry, next buyer, reprice) are
   *  in market time; the constructor already accounts for the time the server was off in pausedMs, so nothing is moved.
   *  Rows go straight into the map (OfferMap.restore): the store does not see them as changed and does not rewrite them. */
  private restoreStock(s: MarketState): boolean {
    // 5358f82a7c4ec6af is the build before pausedMs: it saved its clocks in wall time, which is the same market clock
    // with pausedMs = 0. Accept its stock once (the generator and data did not change), then save under the new build.
    const compatible = s.build === buildKey() || s.build === '5358f82a7c4ec6af'
    if (!this.store || s.seed !== this.seed || !compatible || process.env.LE_FRESH_STOCK === '1') return false
    const rows = this.store.loadStock()
    if (!rows.length) return false
    for (const { offer: o, buyer } of rows) {
      if (buyer) this.nextBuyer.set(o.id, buyer)
      // Maps listed before map sellers existed move to one (only map sellers sell maps).
      if (o.item.category === 'map' && o.merchant?.kind !== 'maps') { const pool: MerchantPool = this.merchants; o.merchant = pool.pickFor(o.item) }
      (this.offers as OfferMap).restore(o.id, o) // already stored: no onSet / changed, so the first save writes no offer row
    }
    this.rng = new Rng(s.rng)
    this.logWait = s.logWait
    this.restockCarry = s.restockCarry
    for (const [id, buyer, until] of s.reservations ?? []) if (this.offers.has(id)) this.securedInGame.set(id, { buyer, until })
    return true
  }

  /** The market clock now: wall time minus all the time the market was stopped while the server was off. */
  marketNow(): number { return Date.now() - this.pausedMs }
  /** How far the market clock is behind wall time (ms): total downtime. */
  get marketPausedMs(): number { return this.pausedMs }
  /** Wall-clock ms of a timestamp kept in the market clock (offer indexedAt/expiresAt/sellAt, reservations, sales). */
  toWallTime(marketMs: number): number { return marketMs + this.pausedMs }

  /** The exact league day at a time (the League Clock runs on between ticks; earlier times count back along it). */
  leagueDayAt(now: number): number { return Math.max(0, this.dayNow(now)) }

  /** The exact league day now (the League Clock runs on between ticks). */
  private dayNow(now: number): number {
    return this.clock ? this.clock.day0 + (now - this.clock.t0) / (this.clock.minutesPerDay * 60_000) : this.phase.leagueDay
  }

  /** Writes what changed since the last save in one transaction; called every tick and after every purchase. */
  save(now = this.marketNow()): void {
    this.history.flush()
    if (!this.store) return
    const named = !this.clock && phaseTable.phases.some(p => p.id === this.phase.id)
    const day = this.dayNow(now)
    const state: MarketState = {
      v: STOCK_VERSION, build: buildKey(), seed: this.seed!, phaseId: named ? this.phase.id : `day:${day}`, day,
      clock: this.clock ? { minutesPerDay: this.clock.minutesPerDay } : null,
      // savedAt is real wall time (market now + pausedMs); the market clock itself is never shifted on restore.
      savedAt: now + this.pausedMs, pausedMs: this.pausedMs, rng: this.rng.state, logWait: this.logWait, restockCarry: this.restockCarry,
      reservations: [...this.securedInGame].filter(([, r]) => r.until > now).map(([id, r]) => [id, r.buyer, r.until]),
      ...(this.filling ? { filling: this.filling.total - this.filling.done } : {}),
      ...(this.uniqueFilling ? { uniqueCursor: this.uniqueCursor ?? 0 } : {}),
    }
    this.store.flush(state, id => this.nextBuyer.get(id))
  }

  // ---- pricing helpers ----
  /** A price as players write it: whole numbers only. Divines when whole divines are within 5% of the value
   *  (so 1.5 div stays 183c instead of jumping to 2 div), otherwise chaos. */
  toPrice(chaos: number): Price {
    const div = this.rates.chaosPer('divine')
    if (chaos >= currencyTable.divineDisplayThresholdChaos && div > 0) {
      const d = Math.round(chaos / div)
      if (d >= 1 && Math.abs(d * div - chaos) <= chaos * PRICE_ROUNDING) return { amount: d, currency: 'divine' }
    }
    return { amount: Math.max(1, Math.round(chaos)), currency: 'chaos' }
  }
  toChaos(p: Price): number { return p.amount * this.rates.chaosPer(p.currency) }

  /** Fair Value with the supply feedback's scarcity factor (ADR 0008), as of the market's time (the last tick). */
  fairValue(item: Item): number { return fairValueIn(this.genCtx(), item) }

  /** An offer's Fair Value now: the model's value is kept on the offer for its league day (it moves only with the day's
   *  prices), so revaluing it costs no valuation until the day changes; scarcity, events and floors apply anew. */
  private offerFair(o: Offer): number {
    const day = this.phase.leagueDay
    if (o.baseFair === undefined || o.baseFairDay !== day) { o.baseFair = fairValueChaos(o.item, this.phase); o.baseFairDay = day }
    return fairValueIn(this.genCtx(), o.item, o.baseFair)
  }

  /** What valuing a new listing reads from this market (listing-gen.ts; worker threads get a copy). */
  private genCtx(): GenCtx { return { phase: this.phase, now: this.now, divChaos: this.rates.chaosPer('divine'), feedback: this.feedback, events: this.events } }

  /** Starts a market event now (dev, or forced by kind); null when no target fits. */
  startEvent(kind?: string, now = this.marketNow()): MarketEvent | null {
    const e = this.events.maybeStart(this.rng, now, this.phase.leagueDay, kind)
    if (e) { this.saveEvents(); this.onEvent?.(e) }
    return e
  }
  private saveEvents(): void {
    if (!this.store) return
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('events', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(this.events.state))
  }

  /** A flooding event lists extra copies of its unique, in proportion to the restock and its strength. */
  private floodSupply(now: number, elapsedMs: number): void {
    for (const { e, extra } of this.events.floods(now)) {
      if (e.target.type !== 'unique') continue
      const u = catalogUniques.find(x => x.name === e.target.name && (!e.target.base || x.base === e.target.base)) ?? catalogUniques.find(x => x.name === e.target.name)
      if (!u) continue
      // A unique's usual share of the restock is tiny; a flood lists about one copy per few minutes at its peak.
      let carry = (this.floodCarry.get(e.id) ?? 0) + extra * 0.25 * elapsedMs / 60_000
      while (carry >= 1) { carry -= 1; this.addGenerated(now, rollUnique(this.rng, u, this.phase)) }
      this.floodCarry.set(e.id, carry)
    }
  }
  /** The market's time: the last tick's (the offline simulation runs its own clock). */
  private now = 0

  /** When a simulated buyer takes the offer at its current price (sellAt), and which Buyer Type; none: it only waits. */
  private scheduleSale(o: Offer, now: number): void {
    const s = sampleSale(this.rng, o.item, o.priceChaos, o.fairValueChaos, this.phase)
    if (s) { o.sellAt = now + s.waitMs; this.nextBuyer.set(o.id, s.buyer) } else { delete o.sellAt; this.nextBuyer.delete(o.id) }
    if (generated(o) && this.offers.has(o.id)) this.store?.changed(o)
  }
  /** The Buyer Type that takes each offer at its sellAt. */
  private nextBuyer = new Map<string, string>()

  // ---- stock ----
  private generatedCount(): number { let n = 0; for (const o of this.offers.values()) if (!o.seller) n++; return n }
  /** The Market Stock target in items: the phase's, capped by the mod's "Max market offers". */
  stockTarget(): number { return Math.min(this.phase.stockSize, maxOffers()) }
  /** The target in offers: maps, fragments, embers ... come on top of the items. */
  offerTarget(): number { return Math.round(this.stockTarget() / (1 - extrasShare(this.phase))) }
  /** How much smaller the capped market is than the phase's (1: not capped): restock and unique copies shrink with it,
   *  so a smaller market turns over at the same pace and keeps the phase's mix. */
  private stockRatio(): number { return this.phase.stockSize > 0 ? this.stockTarget() / this.phase.stockSize : 1 }

  /** New generated offers a minute: the phase's, shrunk with a capped market, at most the mod's "Max new listings per
   *  minute" (LE_MAX_RESTOCK; unset or 0: no limit). Fewer: the market's stock moves more slowly and each tick does less. */
  restockPerMinute(): number {
    const r = this.phase.restockPerMinute * this.stockRatio() / (1 - extrasShare(this.phase))
    const cap = maxRestock()
    return cap > 0 ? Math.min(r, cap) : r
  }

  /** A saved stock above a (newly lowered) cap: the offers that would expire first leave at once, so a lower cap helps
   *  right after the restart instead of after the offers' lifetime. */
  private trimStock(): void {
    // Not capped: a filled market lists its uniques on top of the target (listUniques), which must stay.
    if (this.stockRatio() >= 1) return
    const cap = Math.round(this.offerTarget() * 1.1)
    const gen = [...this.offers.values()].filter(o => generated(o) && !this.securedInGame.has(o.id))
    if (gen.length <= cap) return
    gen.sort((a, b) => a.expiresAt - b.expiresAt)
    for (const o of gen.slice(0, gen.length - cap)) { this.offers.delete(o.id); this.nextBuyer.delete(o.id) }
  }

  /** `initial`: part of a freshly filled market, so already listed for a while (spread over the offer lifetime). */
  private addGenerated(now: number, forced?: Item, initial = false): void {
    this.listMade(now, makeListing(this.rng, this.genCtx(), initial, forced), initial)
  }

  /** Lists a made listing (listing-gen.ts): seller, asking price, merchant, age. */
  private listMade(now: number, made: Made, initial: boolean): void {
    const { item, fair, farmed } = made
    // Seller Types (ADR 0008) price around Fair Value: undercutters, fair, greedy and clueless sellers.
    const st = pickSeller(this.rng, this.phase.leagueDay)
    // Sellers also read the market: what sells fast is asked higher, what waits lower (sellers.json demandPricing).
    const minutes = expectedMinutes(item, fair, fair, this.phase)
    // A crafter's markup is its asking factor, not on top of it (was up to ~10x FV); drawn anyway so the rng stream stays.
    const asking = askingFactor(this.rng, st, item)
    const price = this.toPrice(Math.max(1, fair * (farmed?.markup ?? asking) * demandMarkup(minutes, this.marketMinutes(minutes)), this.farmedFloor(farmed)))
    const lifetime = this.phase.offerLifetimeHours * HOUR
    // Ages skew young (most items sell or get repriced soon), with a tail up to the lifetime.
    const age = initial ? lifetime * Math.pow(this.rng.next(), 1.6) : 0
    const o: Offer = {
      id: item.id, item, price, priceChaos: this.toChaos(price), fairValueChaos: fair, baseFair: made.base, baseFairDay: this.phase.leagueDay, seller: null,
      indexedAt: now - age, expiresAt: now - age + lifetime, merchant: this.merchants.pickFor(item), sellerType: st.id, ...(farmed ? { farmer: farmed.farmer } : {}),
      ...(st.reprice ? { repriceAt: now + st.reprice.afterHours * HOUR * (initial ? this.rng.next() : 1) } : {}),
    }
    this.scheduleSale(o, now)
    this.offers.set(item.id, o)
    // Bulk (a farmer's unidentified gambles): the same seller lists more copies at the same price.
    for (const x of made.extra ?? []) {
      const b: Offer = { ...o, id: x.item.id, item: x.item, fairValueChaos: x.fair, baseFair: x.base }
      delete b.sellAt
      this.scheduleSale(b, now)
      this.offers.set(x.item.id, b)
    }
  }

  /** A mirror-tier crafter's least asking price: minDivines, toward upToMirrors Mirrors of Kalandra by `towardTop`. */
  private farmedFloor(f: { minDivines?: number; upToMirrors?: number; towardTop?: number } | null): number {
    if (!f?.minDivines) return 0
    const low = f.minDivines * this.rates.chaosPer('divine'), high = (f.upToMirrors ?? 0) * this.rates.chaosPer('mirror')
    return high > low ? low * Math.pow(high / low, f.towardTop ?? 0) : low
  }

  /** Lists a given item as a generated Offer (offline simulation: supply shocks). */
  addGeneratedItem(item: Item, now = this.marketNow()): void { this.addGenerated(now, item) }

  /** Typical wait (geometric mean, running) of what is listed now: the reference sellers compare an item against. */
  private logWait = { mean: 0, n: 0 }
  private marketMinutes(minutes: number): number | undefined {
    if (Number.isFinite(minutes)) {
      const x = Math.log(Math.max(minutes, 1e-6)), w = this.logWait
      w.n++
      w.mean += (x - w.mean) / Math.min(w.n, 2000) // running mean, then a slow EMA as the league moves on
    }
    return this.logWait.n >= 20 ? Math.exp(this.logWait.mean) : undefined
  }

  /** A simulated buyer takes a generated Offer: it leaves the stock, a new one is listed in its place. */
  private sellGenerated(o: Offer): void {
    this.offers.delete(o.id)
    this.feedback.recordSale(o.item)
    this.restockCarry += 1
    const b = this.nextBuyer.get(o.id) ?? '?'
    this.nextBuyer.delete(o.id)
    this.logSale(o, `${b} (simulated)`, 'simulated')
    this.soldByBuyer.set(b, (this.soldByBuyer.get(b) ?? 0) + 1)
    this.onSimulatedSale?.(o, b)
  }

  /** The Seller Type lowers an unsold generated Offer's price; buyers see the new price. */
  private reprice(o: Offer, now: number): void {
    const st = sellerType(o.sellerType)
    // Oversupplied (scarcity < 1): the item is worth less now, and sellers lower sooner.
    const s = this.feedback.scarcity(o.item), over = this.feedback.cfg.oversupply
    const next = repricedChaos(st, o.priceChaos, o.fairValueChaos * Math.min(1, s))
    if (next === undefined || !st?.reprice) { delete o.repriceAt; return }
    o.price = this.toPrice(next); o.priceChaos = this.toChaos(o.price)
    o.repriceAt = now + st.reprice.afterHours * HOUR * (over && s < 1 ? Math.pow(s, over.repriceSpeedExponent) : 1)
    this.scheduleSale(o, now)
  }

  /** One supply feedback cycle, saved with the Market Stock. */
  private feedbackCycle(now: number): void {
    const listed: Item[] = []
    for (const o of this.offers.values()) if (!o.seller) listed.push(o.item)
    this.feedback.cycle(listed, now)
    // Seller exit: on an oversupplied slot some sellers give up and vendor what does not sell.
    const over = this.feedback.cfg.oversupply
    if (over) for (const [id, o] of this.offers) {
      if (o.seller || o.item.rarity === 'unique' || o.item.rarity === 'gem' || this.reservation(id, now)) continue
      const w = this.feedback.slotWeight(o.item.slot)
      if (w < over.exitBelowWeight && this.rng.next() < over.exitRate * (1 - w)) { this.offers.delete(id); this.nextBuyer.delete(id) }
    }
    this.saveFeedback()
  }
  private saveFeedback(): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('feedback', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(this.feedback.state))
  }

  /** `resume`: regular listings still missing after a restart; `uniqueFrom`: catalogUniques cursor for a saved unique fill. */
  fillStock(now = this.marketNow(), resume?: number, uniqueFrom?: number): void {
    // The listings are made in chunks of their own random stream (listing-gen.ts), on worker threads when the fill is big,
    // and listed here in chunk order: the same market however many threads made it.
    const job = ++this.fillJob
    this.filling = null
    this.uniqueFilling = false
    this.uniqueCursor = undefined
    const uniques = resume === undefined || uniqueFrom !== undefined
    const n = resume ?? this.offerTarget() - this.generatedCount()
    if (!this.background) {
      if (n > 0) for (const made of buildListings(this.rng.int(0, 0x7fffffff), n, this.genCtx(), this.seed!)) this.listMade(now, made, true)
      if (uniques) this.listUniques(now)
      return
    }
    // Background: serve HTTP while both the unique copies and the remaining stock are made.
    // Listing ~10k unique copies used to block the event loop for 150+ seconds before listen,
    // so the bridge killed a healthy rebuild at its readiness timeout. Slice uniques too.
    if (n <= 0 && !uniques) return
    const filling = this.filling = { done: 0, total: n }
    const startRegular = (): void => {
      if (job !== this.fillJob) return
      if (n <= 0) { this.filling = null; this.save(); return }
      void buildListingsAsync(this.rng.int(0, 0x7fffffff), n, this.genCtx(), this.seed!, made => {
        if (job !== this.fillJob) return false
        const t = this.marketNow()
        for (const m of made) this.listMade(t, m, true)
        filling.done += made.length
        return true
      }).catch(e => console.warn(`[le-trade] market fill: ${(e as Error).message}`))
        .finally(() => { if (job === this.fillJob) { this.filling = null; this.save() } })
    }
    if (uniques) {
      this.uniqueFilling = true
      this.uniqueCursor = uniqueFrom ?? 0
      void this.listUniquesAsync(now, job, filling, this.uniqueCursor).then(() => {
        if (job !== this.fillJob) return
        this.uniqueFilling = false
        this.uniqueCursor = undefined
        this.save() // persist the complete unique set before any regular-fill resume point
        startRegular()
      }).catch(e => {
        console.warn(`[le-trade] market unique fill: ${(e as Error).message}`)
        if (job !== this.fillJob) return
        this.uniqueFilling = false
        this.uniqueCursor = undefined
        startRegular()
      })
    } else startRegular()
  }

  /** Background version of listUniques: same RNG order, yields in short slices, and is resumable. */
  private async listUniquesAsync(now: number, job: number, filling: { done: number; total: number }, from: number): Promise<void> {
    const L = league()
    let sliceStart = Date.now()
    for (let i = from; i < catalogUniques.length; i++) {
      if (job !== this.fillJob) return
      const u = catalogUniques[i]!
      const copies = poisson(this.rng, this.phase.uniqueCopies * this.stockRatio() * L.uniqueAvailability(u.name, u.weight, this.phase.leagueDay))
      for (let j = 0; j < copies; j++) this.addGenerated(now, rollUnique(this.rng, u, this.phase), true)
      // During this phase filling.done/total shows unique progress; total-done stays the regular listings left.
      filling.total += copies
      filling.done += copies
      this.uniqueCursor = i + 1
      if (Date.now() - sliceStart >= 8) {
        this.save()
        await new Promise<void>(resolve => setImmediate(resolve))
        if (job !== this.fillJob) return
        sliceStart = Date.now()
      }
    }
  }

  /** Copies of each unique on a freshly filled market: Poisson around the phase's uniqueCopies times the chance it has
   *  turned up by now (league.ts), so no Mageblood on day 1 but a few after a week. */
  private listUniques(now: number): void {
    const L = league()
    for (const u of catalogUniques) {
      const n = poisson(this.rng, this.phase.uniqueCopies * this.stockRatio() * L.uniqueAvailability(u.name, u.weight, this.phase.leagueDay))
      for (let i = 0; i < n; i++) this.addGenerated(now, rollUnique(this.rng, u, this.phase), true)
    }
  }

  /** Sets and keeps the manual price factors (price-adjust.ts); new listings and repricing use them. Listed offers drop
   *  their kept model value, so the living revalue prices them with the new factors on their next turn. */
  savePriceAdjust(a: PriceAdjust): void {
    setPriceAdjust(a)
    for (const o of this.offers.values()) o.baseFair = undefined
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('priceAdjust', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(a))
  }

  /** The league seed (league.ts roll). */
  get leagueSeed(): number { return this.seed! }
  private storeSeed(seed: number): number {
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('leagueSeed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(seed))
    return seed
  }

  /** A new offline league: a new roll (meta, luck, retention, first appearances) and a fresh market at this phase, or at
   *  `day` (the mod's /letrade reset: day 1, with the market time running on at its speed). `clean` also forgets the old
   *  league's sales log, price history and market events. Profiles' items, wallets and own listings stay. */
  newLeague(seed = randomSeed(), day?: number, clean = false): void {
    this.seed = this.storeSeed(seed)
    setLeague(new League(seed))
    this.merchants = new MerchantPool(new Rng(seed ^ 0x5eed), 2500)
    this.feedback.reset(this.marketNow())
    this.saveFeedback()
    if (clean) {
      this.salesLog.length = 0
      this.store?.clearSales()
      this.history.clear()
      this.events.state = { events: [], nextAt: this.events.state.nextAt } // the next event comes when it was due
      this.floodCarry.clear()
      this.saveEvents()
    }
    if (day === undefined) { this.setPhase(this.phase.id); return }
    const minutesPerDay = this.clock?.minutesPerDay ?? null
    this.setPhase(`day:${day}`)
    this.setClock(minutesPerDay, day, this.marketNow())
  }

  /** The Market Stock built again from scratch at the current league day (the mod's /letrade rebuild). */
  rebuild(now = this.marketNow()): void { this.setDay(Math.max(1, this.leagueDayAt(now)), true, now) }

  /** A named phase (phases.json) or any league day ("day:12", "12"): the market is regenerated for it. */
  setPhase(id: string): void {
    const p = resolvePhase(id)
    if (!p) throw new MarketError(`unknown phase ${id} (use ${phaseTable.phases.map(x => x.id).join(', ')} or day:N)`)
    this.phase = p
    this.logWait = { mean: 0, n: 0 }
    if (this.clock) this.clock = { ...this.clock, day0: p.leagueDay, t0: this.marketNow() } // the League Clock runs on from here
    this.rates.setDay(p.leagueDay)
    this.store?.clear()
    for (const [id, o] of this.offers) if (!o.seller) this.offers.delete(id)
    this.rng = new Rng(this.seed! ^ Math.imul(p.leagueDay, 0x9e3779b1))
    this.fillStock()
    this.save()
  }

  /** League Clock (dev): the league day runs on, `minutesPerDay` real minutes per league day from `day0` at `t0`. */
  clock: { minutesPerDay: number; day0: number; t0: number } | null = null
  setClock(minutesPerDay: number | null, day = this.phase.leagueDay, now = this.marketNow()): void {
    this.clock = minutesPerDay && minutesPerDay > 0 ? { minutesPerDay, day0: day, t0: now } : null
    if (Math.abs(day - this.phase.leagueDay) > 1e-9) this.advanceTo(day)
    this.save(now)
  }

  // ---- market time (the League Clock for players: /letrade day, speed, time reset) ----
  /** Market time now: the league day, its phase, and how fast it runs (x real time; 0 = stopped). */
  timeNow(now = this.marketNow()): { day: number; phase: string; label: string; speed: number; filling?: number } {
    return { day: this.leagueDayAt(now), phase: this.phase.id, label: this.phase.label, speed: this.clock ? 1440 / this.clock.minutesPerDay : 0,
      ...(this.filling ? { filling: this.filling.done / this.filling.total } : {}) }
  }
  /** Market time runs `speed` times real time from the current day (1 = a league day per real day; 0 stops it). */
  setSpeed(speed: number, now = this.marketNow()): void {
    if (!(speed >= 0) || speed > 100000) throw new MarketError('speed must be 0 (stopped) or more')
    this.setClock(speed > 0 ? 1440 / speed : null, this.leagueDayAt(now), now)
  }
  /** Moves market time to a league day at the same speed. `fresh` builds a new market for that day (slow on a big one);
   *  otherwise the listed items age out on their own and new listings follow the day. */
  setDay(day: number, fresh = false, now = this.marketNow()): void {
    if (!(day >= 1) || day > 365) throw new MarketError('the day must be 1 to 365')
    const minutesPerDay = this.clock?.minutesPerDay ?? null
    if (fresh) { this.setPhase(`day:${day}`); this.setClock(minutesPerDay, day, this.marketNow()) } else this.setClock(minutesPerDay, day, now)
  }
  /** A small key/value the server keeps beside the market (meta table). */
  metaGet(key: string): string | undefined {
    if (!this.db) return undefined
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value
  }
  metaSet(key: string, value: string): void {
    this.db?.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /** Moves the league to another day without regenerating the stock (League Clock): new offers, prices and buyers
   *  follow the new day, the listed ones age out on their own. */
  advanceTo(day: number): void {
    this.phase = phaseAt(day)
    this.rates.setDay(day) // poe.ninja rates between two days are interpolated (ninja.ts seriesAt)
  }

  // ---- living market ----
  /** Where the revaluation goes on next (insertion order of the offers; restarts at the end). */
  private revalueCursor: Iterator<Offer> | null = null
  /** Offers valued again since start, and how many of them the seller repriced (diagnostics, tests). */
  readonly living = { revalued: 0, repriced: 0 }

  /**
   * One slice of the living market (selling.json living): listed generated offers are valued again at today's market,
   * so that over revalueMinutes each one is. A Fair Value that moved past the threshold makes its seller react: a
   * falling market is followed, a rising one only sometimes (the rest are deals); the next simulated buyer is drawn
   * again at the new price and value.
   */
  /** A player's Listing whose Fair Value moved past selling.json player.revalueThreshold (event, league day): the price
   *  stays the player's, the wait follows the new value and keeps the progress made (rest x new mean / old mean). */
  private revaluePlayer(o: Offer, now: number): void {
    const fair = this.offerFair(o)
    const r = fair / o.fairValueChaos
    if (!(Number.isFinite(r) && r > 0) || Math.abs(Math.log(r)) < Math.log(1 + selling.player.revalueThreshold)) return
    const before = playerMinutes(o.item, o.priceChaos, o.fairValueChaos, this.phase)
    o.fairValueChaos = fair
    const after = playerMinutes(o.item, o.priceChaos, fair, this.phase)
    if (!Number.isFinite(after)) delete o.sellAt
    else if (o.sellAt === undefined || !Number.isFinite(before)) {
      const wait = this.playerWait(o.item, o.priceChaos, fair)
      if (wait !== undefined) o.sellAt = now + wait
    } else o.sellAt = now + Math.max(0, o.sellAt - now) * (after / before)
    this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(o.id, JSON.stringify(o))
  }

  private revalue(now: number, elapsedMs: number): void {
    const cfg = selling.living
    if (!cfg || cfg.revalueMinutes <= 0) return
    const generatedNow = this.offers.size // close enough: Listings are few
    let n = Math.ceil(generatedNow * elapsedMs / (cfg.revalueMinutes * 60_000))
    let restarted = false
    while (n > 0) {
      this.revalueCursor ??= this.offers.values()
      const next = this.revalueCursor.next()
      if (next.done) { this.revalueCursor = null; if (restarted) break; restarted = true; continue }
      const o = next.value
      if (!this.offers.has(o.id) || this.reservation(o.id, now) || this.delivering.has(o.id)) continue
      if (o.seller) { this.revaluePlayer(o, now); continue }
      n--
      this.living.revalued++
      const fair = this.offerFair(o)
      const r = fair / o.fairValueChaos
      if (!(Number.isFinite(r) && r > 0) || Math.abs(Math.log(r)) < Math.log(1 + cfg.threshold)) continue
      o.fairValueChaos = fair
      if (r < 1 || this.rng.next() < cfg.raiseChance) {
        const price = this.toPrice(Math.max(1, o.priceChaos * r))
        if (price.amount !== o.price.amount || price.currency !== o.price.currency) {
          o.price = price; o.priceChaos = this.toChaos(price)
          this.living.repriced++
        }
      }
      this.scheduleSale(o, now) // also saves it (stock store)
    }
  }

  // ---- sales log (dev: who bought what at which price) ----
  /** The last sales of every kind, newest last (in memory, the last SALES_CAP). */
  readonly salesLog: SaleLogEntry[] = []
  private logSale(o: Offer, buyer: string, kind: SaleLogEntry['kind'], now = this.marketNow()): void {
    const it = o.item
    this.salesLog.push({
      at: now, kind, item: [it.name, it.baseType].filter((x, i, a) => x && a.indexOf(x) === i).join(' '), rarity: it.rarity ?? 'rare', slot: it.slot,
      price: o.price, priceChaos: o.priceChaos, fairValueChaos: o.fairValueChaos, buyer,
      seller: o.seller ?? (o.merchant ? `${o.merchant.character} (${farmerLabel(o.farmer) ?? o.sellerType ?? 'generated'})` : o.sellerType ?? 'generated'),
      listedMinutes: Math.round((now - o.indexedAt) / 60_000), leagueDay: this.phase.leagueDay,
    })
    this.store?.sale(this.salesLog[this.salesLog.length - 1])
    this.history.record(it, o.priceChaos, now)
    const cap = SALES_CAP
    if (this.salesLog.length > cap) this.salesLog.splice(0, this.salesLog.length - cap)
  }

  /** Called every few seconds: expire, restock, simulated buyers. */
  tick(now = this.marketNow(), elapsedMs = selling.tickSeconds * 1000): void {
    this.now = now
    for (const [id, o] of this.offers) {
      // Merchant Tab Listings never expire; a simulated buyer's sale goes through the game (ASYNC-TRADE.md phase B).
      // A reserved offer (Travel to Hideout) waits for its buyer: no simulated buyer, no expiry meanwhile.
      const reserved = this.securedInGame.size > 0 && !!this.reservation(id, now)
      if (o.game) { if (o.sellAt !== undefined && o.sellAt <= now && !reserved) void this.sellGameListing(o, now); continue }
      if (reserved) continue
      if (o.sellAt !== undefined && o.sellAt <= now && !this.delivering.has(id)) {
        if (o.seller) { this.logSale(o, `${pickBuyer(this.rng, o.item, o.priceChaos, o.fairValueChaos, this.phase)} (simulated)`, 'listing', now); this.completeSale(o, now) }
        else this.sellGenerated(o)
      } else if (o.expiresAt <= now) {
        this.offers.delete(id)
        if (o.seller) { this.bridge.deliverItem(o.seller, o.item); this.db.prepare('DELETE FROM listings WHERE id = ?').run(id) }
      } else if (!o.seller && o.repriceAt !== undefined && o.repriceAt <= now) this.reprice(o, now)
    }
    if (this.feedback.due(now)) this.feedbackCycle(now)
    if (this.store) { const e = this.events.maybeStart(this.rng, now, this.phase.leagueDay); if (e) { this.saveEvents(); this.onEvent?.(e) } }
    this.floodSupply(now, elapsedMs)
    if (this.clock) {
      const day = this.clock.day0 + (now - this.clock.t0) / (this.clock.minutesPerDay * 60_000)
      if (day - this.phase.leagueDay >= 0.05) this.advanceTo(day)
    }
    this.restockCarry += (this.restockPerMinute() * elapsedMs) / 60_000
    const cap = Math.round(this.offerTarget() * 1.1)
    // Count once per tick (each added offer is one more), not once per restocked offer: O(n) instead of O(n x k).
    let count = this.restockCarry >= 1 ? this.generatedCount() : 0
    while (this.restockCarry >= 1) {
      this.restockCarry -= 1
      if (count < cap) { this.addGenerated(now); count++ }
    }
    this.revalue(now, elapsedMs)
    this.save(now)
  }

  // ---- Purchase ----
  /** Checks an offer can be bought by the profile; returns it and the wallet after paying. */
  private checkPurchase(profile: string, offerId: string): { o: Offer; wallet: Wallet } {
    const o = this.offers.get(offerId)
    if (!o || this.delivering.has(offerId) || this.sellingInGame.has(offerId) || this.securedBySomeoneElse(offerId, profile)) throw new MarketError('offer no longer available', 404)
    if (o.game) throw new MarketError(`this item lies in ${o.game.character}'s Merchant Tab: buy it in game (The Market / their hideout)`, 409)
    if (o.seller === profile) throw new MarketError('cannot buy your own listing')
    const wallet = pay(this.bridge.getWallet(profile), o.priceChaos, this.rates)
    if (!wallet) throw new MarketError('not enough currency', 402)
    return { o, wallet }
  }

  /** Simulated Inventory: the item goes into the profile's simulated inventory. */
  purchase(profile: string, offerId: string): Offer {
    const { o, wallet } = this.checkPurchase(profile, offerId)
    this.offers.delete(offerId)
    this.bridge.setWallet(profile, wallet)
    this.bridge.deliverItem(profile, o.item)
    this.logSale(o, profile, 'profile')
    if (o.seller) this.completeSale(o)
    this.save() // at once: a bought offer must not come back after a crash
    return o
  }

  /**
   * With a game connection the item is given to the character (profile = character name) first, and only when the
   * game confirms it the offer is taken and paid; a refused give (not in game, inventory full) changes nothing.
   */
  async purchaseAsync(profile: string, offerId: string): Promise<{ offer: Offer; message?: string }> {
    if (!this.giver) return { offer: this.purchase(profile, offerId) }
    const { o } = this.checkPurchase(profile, offerId)
    this.delivering.add(offerId)
    try {
      const r = await this.giver.give(profile, o.item)
      if (!r.ok) throw new MarketError(`not delivered: ${r.message}`, 409)
      // Pay with the wallet as it is now (it may have changed while the game answered).
      const wallet = pay(this.bridge.getWallet(profile), o.priceChaos, this.rates)
      if (wallet) this.bridge.setWallet(profile, wallet)
      this.offers.delete(offerId)
      this.logSale(o, profile, 'profile')
      if (o.seller) this.completeSale(o)
      this.save()
      return { offer: o, message: r.message }
    } finally { this.delivering.delete(offerId) }
  }

  // ---- Listings ----
  /** Mean time until a simulated buyer takes a player's Listing (selling.json player). */
  expectedSaleMinutes(item: Item, priceChaos: number, fair: number): number {
    return playerMinutes(item, priceChaos, fair, this.phase)
  }
  /** When a simulated buyer takes a player's Listing, in ms from now; undefined: none expected, it only waits. */
  private playerWait(item: Item, priceChaos: number, fair: number): number | undefined {
    return samplePlayerSale(this.rng, item, priceChaos, fair, this.phase)
  }

  list(profile: string, itemId: string, price: Price, now = this.marketNow()): Offer {
    if (!Number.isInteger(price.amount)) throw new MarketError('prices are whole numbers (e.g. 3 divine or 450 chaos)')
    const priceChaos = this.toChaos(price)
    if (!(price.amount > 0) || priceChaos < selling.minPriceChaos) throw new MarketError(`minimum price is ${selling.minPriceChaos} chaos`)
    if (!currencyTable.currencies.some(c => c.id === price.currency)) throw new MarketError(`unknown currency ${price.currency}`)
    const item = this.bridge.takeItem(profile, itemId)
    if (!item) throw new MarketError('item not in inventory', 404)
    delete item.equipped; delete item.equippedX // a listed item leaves the character
    const fair = this.fairValue(item)
    // No buyer expected at this price and league stage: the listing only expires.
    const wait = this.playerWait(item, priceChaos, fair)
    const offer: Offer = {
      id: randomUUID(), item, price, priceChaos, fairValueChaos: fair, seller: profile,
      indexedAt: now, expiresAt: now + selling.expiryHours * HOUR, ...(wait !== undefined ? { sellAt: now + wait } : {}),
    }
    this.offers.set(offer.id, offer)
    this.db.prepare('INSERT INTO listings (id, offer) VALUES (?, ?)').run(offer.id, JSON.stringify(offer))
    return offer
  }

  // ---- Merchant Tab Listings (LE mode, ADR 0005, ASYNC-TRADE.md phase A) ----
  /**
   * Makes the Listings of one account's Merchant Tab in one league match its snapshot: priced items are listed (seller =
   * the character), repriced ones get the new price, the ones that left the tab or lost their price are dropped. They never
   * expire and stay while the character is offline. Returns what could not be listed, with why.
   */
  syncMerchantTab(s: MerchantSnapshot, now = this.marketNow()): { listed: number; skipped: string[] } {
    const skipped: string[] = []
    const prefix = `game:${s.account}@${s.league}:`
    const wanted = new Map<string, MerchantSnapshot['items'][number]>()
    for (const e of s.items) if (e.price) wanted.set(prefix + e.itemId, e)
    for (const [id, o] of this.offers) {
      if (o.game && o.game.account === s.account && o.game.league === s.league && !wanted.has(id)) this.dropListing(id)
    }
    for (const [id, e] of wanted) {
      const price = e.price!
      const known = this.offers.get(id)
      if (!Number.isInteger(price.amount) || price.amount <= 0) { skipped.push(`${e.item.name ?? e.item.baseName}: prices are whole numbers`); continue }
      const priceChaos = this.toChaos(price)
      if (priceChaos < selling.minPriceChaos) { if (known) this.dropListing(id); skipped.push(`${e.item.name ?? e.item.baseName}: minimum price is ${selling.minPriceChaos} chaos`); continue }
      const game = { account: s.account, league: s.league, character: s.character, itemId: e.itemId, tab: e.tab, note: e.note ?? '' }
      if (known) {
        if (known.price.amount === price.amount && known.price.currency === price.currency && known.seller === s.character && known.game?.tab === e.tab) continue
        const wait = this.playerWait(known.item, priceChaos, known.fairValueChaos)
        const { sellAt: _old, ...rest } = known
        const updated: Offer = { ...rest, price, priceChaos, seller: s.character, game, ...(wait !== undefined ? { sellAt: now + wait } : {}) }
        this.offers.set(id, updated)
        this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(id, JSON.stringify(updated))
        continue
      }
      let item: Item
      try { item = fromGameItem(e.item, id) }
      catch (err) { if (err instanceof GameItemError) { skipped.push(err.message); continue } throw err }
      const fair = this.fairValue(item)
      const wait = this.playerWait(item, priceChaos, fair)
      const offer: Offer = {
        id, item, price, priceChaos, fairValueChaos: fair, seller: s.character, game,
        indexedAt: now, expiresAt: NEVER, ...(wait !== undefined ? { sellAt: now + wait } : {}),
      }
      this.offers.set(id, offer)
      this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(id, JSON.stringify(offer))
    }
    let listed = 0
    for (const o of this.offers.values()) if (o.game && o.game.account === s.account && o.game.league === s.league) listed++
    // The layout for the inventory page: listed items show their Listing's item, the others are read for display only.
    const known = this.merchantShops.get(`${s.account}@${s.league}`)
    const items = s.items.map(e => {
      const offerId = this.offers.has(prefix + e.itemId) ? prefix + e.itemId : null
      let item: Item | null = offerId ? this.offers.get(offerId)!.item : known?.items.find(k => k.itemId === e.itemId && k.item)?.item ?? null
      if (!item) { try { item = fromGameItem(e.item, prefix + e.itemId) } catch { item = null } }
      return { itemId: e.itemId, tab: e.tab, x: e.x, y: e.y, note: e.note, offerId, item }
    })
    const tabs = s.tabs?.length ? s.tabs : [...new Set(s.items.map(e => e.tab))].sort((a, b) => a - b)
      .map(tab => ({ tab, name: `Merchant Tab ${tab + 1}`, position: tab, type: 2, colour: { r: 200, g: 140, b: 30 }, width: 12, height: 12 }))
    this.merchantShops.set(`${s.account}@${s.league}`, { account: s.account, league: s.league, character: s.character, tabs, items })
    return { listed, skipped }
  }

  /** Drops the Merchant Tab Listings of every account and league not in `keys` ("account@league"): their snapshot is gone. */
  dropMerchantTabsExcept(keys: Set<string>): number {
    for (const k of [...this.merchantShops.keys()]) if (!keys.has(k)) this.merchantShops.delete(k)
    let n = 0
    for (const [id, o] of this.offers) if (o.game && !keys.has(`${o.game.account}@${o.game.league}`)) { this.dropListing(id); n++ }
    return n
  }

  /** A simulated buyer takes a Merchant Tab Listing: the game takes the item and pays the seller's Earnings; only then is
   *  it sold here. "gone" (taken out or repriced meanwhile) drops it until the next snapshot; no answer retries later. */
  async sellGameListing(o: Offer, now = this.marketNow()): Promise<GameSaleAnswer | null> {
    if (!this.sellInGame || this.sellingInGame.has(o.id)) return null
    this.sellingInGame.add(o.id)
    try {
      const buyer = this.merchants.pick().character
      const r = await this.sellInGame(o, buyer)
      if (!this.offers.has(o.id)) return r
      if (r.ok) {
        this.offers.delete(o.id)
        this.db.prepare('DELETE FROM listings WHERE id = ?').run(o.id)
        this.logSale(o, `${buyer} (${pickBuyer(this.rng, o.item, o.priceChaos, o.fairValueChaos, this.phase)}, simulated)`, 'listing', now)
        this.feedback.recordSale(o.item)
        const it = o.item
        const sale: Sale = { id: o.id, profile: o.seller!, item: [it.name, it.baseType].filter(Boolean).join(' '), price: o.price, priceChaos: o.priceChaos, at: now }
        this.db.prepare('INSERT OR REPLACE INTO sales (id, profile, sale, at) VALUES (?, ?, ?, ?)').run(`${o.id}:${now}`, sale.profile, JSON.stringify(sale), now)
      } else if (r.code === 'gone') this.dropListing(o.id)
      else this.retryLater(o, now)
      return r
    } catch { this.retryLater(o, now); return null }
    finally { this.sellingInGame.delete(o.id) }
  }

  private retryLater(o: Offer, now: number): void {
    const later = { ...o, sellAt: now + GAME_SALE_RETRY_MS }
    this.offers.set(o.id, later)
    this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(o.id, JSON.stringify(later))
  }

  private dropListing(id: string): void {
    this.offers.delete(id)
    this.db.prepare('DELETE FROM listings WHERE id = ?').run(id)
  }

  cancelListing(profile: string, offerId: string): void {
    const o = this.offers.get(offerId)
    if (!o || o.seller !== profile) throw new MarketError('listing not found', 404)
    if (o.game) throw new MarketError('this listing lies in your Merchant Tab: take it out at Faustus (Manage Shop) in game', 409)
    this.offers.delete(offerId)
    this.db.prepare('DELETE FROM listings WHERE id = ?').run(offerId)
    this.bridge.deliverItem(profile, o.item)
  }

  // ---- Buying in the game (ADR 0006, ASYNC-TRADE.md phase C): the Market Hideout ----
  /**
   * What a simulated merchant sells, laid out as Merchant Tabs of 12 x 12 (first fit, oldest listing first), for Faustus's
   * "Purchase Items" in the Market Hideout. Each offer carries the item as an /item_give spec the mod builds it from;
   * offers the game cannot build yet (gems, legacy items) are left out with the reason.
   */
  merchantWindow(character: string, now = this.marketNow(), buyer = ''): MerchantWindow | null {
    // Reserved offers show only to the buyer who holds them.
    const offers = [...this.offers.values()]
      .filter(o => !o.seller && o.merchant?.character.toLowerCase() === character.toLowerCase() && !this.securedBySomeoneElse(o.id, buyer, now))
      .sort((a, b) => a.indexedAt - b.indexedAt)
    if (!offers.length) return null
    const W = 12, H = 12
    // A map seller's tabs: "Tier 1" .. "Tier 16", then "Special"; a full one goes on in "Tier 5 (2)".
    const mapSeller = offers[0].merchant!.kind === 'maps'
    const tabs: { group: string; name: string; used: boolean[][]; items: MerchantWindowItem[] }[] = []
    const skipped: string[] = []
    const place = (group: string, w: number, h: number) => {
      for (const t of tabs) if (t.group === group) for (let x = 0; x + w <= W; x++) for (let y = 0; y + h <= H; y++) {
        let free = true
        for (let j = y; j < y + h && free; j++) for (let i = x; i < x + w && free; i++) if (t.used[j][i]) free = false
        if (free) { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) t.used[j][i] = true; return { t, x, y } }
      }
      const n = tabs.filter(t => t.group === group).length
      const name = mapSeller ? (n ? `${group} (${n + 1})` : group) : `Merchant Tab ${tabs.length + 1}`
      const t = { group, name, used: Array.from({ length: H }, () => Array<boolean>(W).fill(false)), items: [] as MerchantWindowItem[] }
      tabs.push(t)
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) t.used[j][i] = true
      return { t, x: 0, y: 0 }
    }
    for (const o of offers) {
      let spec: GiveSpec
      try { spec = toGiveSpec(o.item) } catch (e) { if (e instanceof SpecError) { skipped.push(e.message); continue } throw e }
      const { t, x, y } = place(mapSeller ? mapTabOf(o.item) : '', o.item.w, o.item.h)
      t.items.push({ offerId: o.id, x, y, w: o.item.w, h: o.item.h, price: o.price, spec, name: [o.item.name, o.item.baseType].filter(Boolean).join(' ') })
    }
    if (mapSeller) tabs.sort((a, b) => MAP_TABS.indexOf(a.group) - MAP_TABS.indexOf(b.group))
    return { character: offers[0].merchant!.character, account: offers[0].merchant!.account, tabs: tabs.map(({ name, items }) => ({ name, items })), skipped }
  }

  private securedBySomeoneElse(offerId: string, buyer: string, now = this.marketNow()): boolean {
    const s = this.reservation(offerId, now)
    return !!s && s.buyer.toLowerCase() !== buyer.toLowerCase()
  }

  /** Who holds an offer now (Travel to Hideout or the game's secure), and until when; none when free. */
  reservation(offerId: string, now = this.marketNow()): { buyer: string; until: number } | undefined {
    const s = this.securedInGame.get(offerId)
    if (s && s.until <= now) { this.securedInGame.delete(offerId); return undefined }
    return s
  }

  /**
   * Reserves an offer for a buyer (ADR 0006): from "Travel to Hideout" on, only that buyer can buy it, in game or on the
   * site, and no simulated buyer takes it, until it is bought, released, the buyer travels to another item (one
   * reservation per buyer) or `holdMs` pass (selling.json reserveMinutes). Generated offers and Merchant Tab Listings.
   */
  secureInGame(offerId: string, buyer: string, holdMs = (selling.reserveMinutes ?? 10) * 60_000, now = this.marketNow()): Offer {
    const o = this.offers.get(offerId)
    if (!o || (o.seller && !o.game) || this.delivering.has(offerId) || this.sellingInGame.has(offerId)) throw new MarketError('offer no longer available', 404)
    if (this.securedBySomeoneElse(offerId, buyer, now)) throw new MarketError('Another player has secured that item, but not purchased it yet.', 409)
    const who = buyer.toLowerCase()
    for (const [id, s] of this.securedInGame) if (id !== offerId && s.buyer.toLowerCase() === who) this.securedInGame.delete(id)
    this.securedInGame.set(offerId, { buyer, until: now + holdMs })
    return o
  }

  /** The buyer's reservations end (left the hideout without buying); returns how many. */
  releaseAllOf(buyer: string): number {
    const who = buyer.toLowerCase()
    let n = 0
    for (const [id, s] of this.securedInGame) if (s.buyer.toLowerCase() === who) { this.securedInGame.delete(id); n++ }
    return n
  }

  /** The game has taken the buyer's currency and given the item: the offer leaves the Market Stock. */
  completeInGame(offerId: string, buyer: string): Offer {
    const o = this.offers.get(offerId)
    if (!o) throw new MarketError('offer no longer available', 404)
    if (this.securedBySomeoneElse(offerId, buyer)) throw new MarketError('secured by another player', 409)
    this.securedInGame.delete(offerId)
    this.offers.delete(offerId)
    this.logSale(o, buyer, 'game')
    this.save()
    return o
  }

  /** The purchase did not happen (no room, not enough currency): the offer is free again. */
  releaseInGame(offerId: string, buyer: string): void {
    if (!this.securedBySomeoneElse(offerId, buyer)) this.securedInGame.delete(offerId)
  }

  /** The Merchant Tabs of a Profile: the shops whose account or character has its name (case does not matter). */
  merchantShopsOf(profile: string): MerchantShop[] {
    const p = profile.toLowerCase()
    return [...this.merchantShops.values()].filter(m => m.account.toLowerCase() === p || m.character.toLowerCase() === p)
  }

  /** A Profile's Listings. A Merchant Tab Listing belongs to its character and to its account (the LE login name), so it
   *  shows whether the site was opened with the character's or the account's name (case does not matter there). */
  listingsOf(profile: string): Offer[] {
    const p = profile.toLowerCase()
    return [...this.offers.values()].filter(o => o.seller === profile
      || (o.game && (o.game.character.toLowerCase() === p || o.game.account.toLowerCase() === p)))
  }

  private completeSale(o: Offer, now = this.marketNow()): void {
    this.offers.delete(o.id)
    this.feedback.recordSale(o.item)
    this.paySeller(o)
    const it = o.item
    const sale: Sale = { id: o.id, profile: o.seller!, item: [it.name, it.baseType].filter(Boolean).join(' '), price: o.price, priceChaos: o.priceChaos, at: now }
    this.db.prepare('INSERT OR REPLACE INTO sales (id, profile, sale, at) VALUES (?, ?, ?, ?)').run(sale.id, sale.profile, JSON.stringify(sale), now)
  }

  /** The Profile's completed sales, newest first. */
  salesOf(profile: string, limit = 50): Sale[] {
    return (this.db.prepare('SELECT sale FROM sales WHERE profile = ? ORDER BY at DESC LIMIT ?').all(profile, limit) as { sale: string }[])
      .map(r => JSON.parse(r.sale) as Sale)
  }

  private paySeller(o: Offer): void {
    const seller = o.seller!
    const whole = Number.isInteger(o.price.amount)
    const w = whole ? receive(this.bridge.getWallet(seller), o.price.amount, o.price.currency)
      : receive(this.bridge.getWallet(seller), Math.round(o.priceChaos), 'chaos')
    this.bridge.setWallet(seller, w)
    this.db.prepare('DELETE FROM listings WHERE id = ?').run(o.id)
  }
}
