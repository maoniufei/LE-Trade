// Market persistence (le-trade.db): the League Day and League Clock, the generated Offers of the Market Stock and the dev
// sales log survive a restart. Profiles' Listings, sales, wallets and inventories have their own tables (market.ts,
// bridge.ts) and are written at once; this store buffers the Market Stock's changes and writes them once per tick in one
// transaction (flush), so the simulation's many small changes cost one commit every few seconds.
//
// The stored stock is only taken back when it was made by the same build: code or data changed (a new generator, new
// prices) regenerates it, so no item of an old generator stays on the market. LE_FRESH_STOCK=1 regenerates it always.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { BUNDLED, DATA_DIR } from '../paths.ts'
import type { Offer } from './types.ts'
import type { SaleLogEntry } from './market.ts'

/** Raise when the stored shape of an Offer or of MarketState changes in a way older rows cannot be read with. */
export const STOCK_VERSION = 1

/** What the market needs besides its offers to go on where it stopped. */
export interface MarketState {
  v: number
  /** buildKey() of the server that wrote the stock. */
  build: string
  seed: number
  /** A named phase's id, or "day:N" for a day between them (League Clock, `day` command). */
  phaseId: string
  /** The exact (fractional) league day. */
  day: number
  clock: { minutesPerDay: number } | null
  /** Wall-clock ms when the state was written. The market was then at `savedAt - pausedMs`; on restart the whole time off
   *  is added to pausedMs, so the market clock continues from there. */
  savedAt: number
  rng: number
  logWait: { mean: number; n: number }
  restockCarry: number
  /** Travel to Hideout reservations: [offer id, buyer, until]. */
  reservations?: [string, string, number][]
  /** Saved during a background fill: the listings it still has to make (on restart it goes on). */
  filling?: number
  /** Saved while the background fill is still listing the uniques: next catalogUniques index to make. */
  uniqueCursor?: number
  /** Total real time the market was stopped (the server was off), in ms. The market clock is `Date.now() - pausedMs`;
   *  offer clocks stay in that clock and are NOT moved or rewritten on restart. Missing in older states: 0. */
  pausedMs?: number
}

let key: string | undefined
/** Fingerprint of the running code and its data: the bundle file (or src/domain from source) and every data file. */
export function buildKey(): string {
  if (key) return key
  const h = createHash('sha1')
  const add = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) add(p)
      else if (/\.(ts|mjs|js|json)$/.test(name)) { h.update(name); h.update(readFileSync(p)) }
    }
  }
  const here = fileURLToPath(import.meta.url)
  if (BUNDLED) h.update(readFileSync(here)); else add(dirname(here))
  try { add(DATA_DIR) } catch { /* no data folder: the code alone */ }
  return (key = h.digest('hex').slice(0, 16))
}

export class StockStore {
  private put = new Map<string, Offer>()
  private gone = new Set<string>()
  private sales: SaleLogEntry[] = []
  private cleared = false
  private q: Record<'put' | 'del' | 'sale' | 'prune' | 'state', StatementSync>

  constructor(private db: DatabaseSync, private salesCap: number) {
    db.exec(`CREATE TABLE IF NOT EXISTS stock (id TEXT PRIMARY KEY, offer TEXT NOT NULL, buyer TEXT);
      CREATE TABLE IF NOT EXISTS sales_log (n INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT NOT NULL)`)
    this.q = {
      put: db.prepare('INSERT OR REPLACE INTO stock (id, offer, buyer) VALUES (?, ?, ?)'),
      del: db.prepare('DELETE FROM stock WHERE id = ?'),
      sale: db.prepare('INSERT INTO sales_log (entry) VALUES (?)'),
      prune: db.prepare('DELETE FROM sales_log WHERE n <= (SELECT MAX(n) FROM sales_log) - ?'),
      state: db.prepare("INSERT INTO meta (key, value) VALUES ('market', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
    }
  }

  loadState(): MarketState | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'market'").get() as { value: string } | undefined
    if (!row) return undefined
    try { const s = JSON.parse(row.value) as MarketState; return s.v === STOCK_VERSION ? s : undefined } catch { return undefined }
  }
  loadStock(): { offer: Offer; buyer: string | undefined }[] {
    return (this.db.prepare('SELECT offer, buyer FROM stock').all() as { offer: string; buyer: string | null }[])
      .map(r => ({ offer: JSON.parse(r.offer) as Offer, buyer: r.buyer ?? undefined }))
  }
  /** The last `salesCap` sales, oldest first. */
  loadSales(): SaleLogEntry[] {
    return (this.db.prepare('SELECT entry FROM sales_log ORDER BY n DESC LIMIT ?').all(this.salesCap) as { entry: string }[])
      .map(r => JSON.parse(r.entry) as SaleLogEntry).reverse()
  }

  /** A generated Offer was listed or changed (price, next buyer): written as it is at the next flush. */
  changed(offer: Offer): void { this.gone.delete(offer.id); this.put.set(offer.id, offer) }
  /** A generated Offer left the stock. */
  removed(id: string): void { this.put.delete(id); if (!this.cleared) this.gone.add(id) }
  /** The whole generated stock is replaced (new phase, new league, other build). */
  clear(): void { this.cleared = true; this.put.clear(); this.gone.clear() }
  sale(e: SaleLogEntry): void { this.sales.push(e) }
  /** Forgets the sales log (a new league). */
  clearSales(): void { this.sales = []; this.db.exec('DELETE FROM sales_log') }
  get pending(): number { return this.put.size + this.gone.size + this.sales.length + (this.cleared ? 1 : 0) }

  /** Writes everything buffered and the state in one transaction; `buyerOf`: the Buyer Type that takes an offer at its
   *  sellAt. Returns how many rows were written. */
  flush(state: MarketState, buyerOf: (id: string) => string | undefined): number {
    const rows = this.put.size + this.gone.size + this.sales.length
    this.db.exec('BEGIN')
    try {
      if (this.cleared) this.db.exec('DELETE FROM stock')
      for (const id of this.gone) this.q.del.run(id)
      for (const [id, offer] of this.put) this.q.put.run(id, JSON.stringify(offer), buyerOf(id) ?? null)
      for (const e of this.sales) this.q.sale.run(JSON.stringify(e))
      if (this.sales.length) this.q.prune.run(this.salesCap)
      this.q.state.run(JSON.stringify(state))
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
    this.put.clear(); this.gone.clear(); this.sales = []; this.cleared = false
    return rows
  }
}
