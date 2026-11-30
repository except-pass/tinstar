import type { DatabaseSync } from 'node:sqlite'
import type { CardLeases } from './cardLeases'
import { matchesWait, newerWaitState, readWaitState, waitTerms, workWake, workWakeId, workWakeRouteKey,
  type JiraEventWait, type WaitState, type WorkWakeRoute } from './waitProtocol'

type Storage = Pick<CardLeases, 'readStorage' | 'writeStorage'>
type Wake = ReturnType<typeof workWake>
export type WakeDecision = 'verified' | 'current' | 'obsolete' | 'retry'
const inboxAttempted = 1
const verified = 2
type WakeStatus = 'pending' | 'queued' | 'retired' | 'obsolete'
type BrokerReceipt = { sequence: number; streamCreated: string; consumerCreated: string }
type Delivery = { id: string; card: string; generation: string; terms: string; owner: string | null;
  route: string; status: WakeStatus; broker: string | null; approved: number }
type WakeDependencies = {
  list: () => Promise<string[]>
  read: (card: string) => Promise<JiraEventWait | null>
  route: (wait: JiraEventWait) => Promise<WorkWakeRoute | null>
  publish: (route: WorkWakeRoute, wake: Wake) => Promise<BrokerReceipt>
  receipt: (route: WorkWakeRoute, receipt: BrokerReceipt) => Promise<'pending' | 'acknowledged' | 'replaced'>
  warn: (message: string) => void
}
const readDelivery = (db: DatabaseSync, id: string) =>
  db.prepare('SELECT * FROM work_wait_deliveries WHERE id = ?').get(id) as unknown as Delivery | undefined
const sameRoute = (first: WorkWakeRoute | null, second: WorkWakeRoute) =>
  first?.mate === second.mate && first.home === second.home && first.task === second.task

/** The census and exact Jira read define the disposable subscription. SQLite
 * preserves observations and handoff facts so restarts replay logical wakes. */
export class WorkWaits {
  constructor(private store: Storage, private dependencies: WakeDependencies, private now = Date.now) {}

  async initialize() {
    await this.store.writeStorage(db => db.exec(`
      CREATE TABLE IF NOT EXISTS work_wait_states (topic TEXT PRIMARY KEY, event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_wait_index (
        card TEXT PRIMARY KEY, generation TEXT, topic TEXT, status TEXT NOT NULL, reason TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS work_wait_deliveries (
        id TEXT PRIMARY KEY, card TEXT NOT NULL, generation TEXT NOT NULL, terms TEXT NOT NULL,
        owner TEXT, route TEXT NOT NULL, status TEXT NOT NULL, broker TEXT, approved INTEGER NOT NULL DEFAULT 0
      );
    `))
  }

  private state(db: DatabaseSync, topic: string) {
    const row = db.prepare('SELECT event FROM work_wait_states WHERE topic = ?').get(topic)
    return row ? JSON.parse(String(row.event)) as WaitState : undefined
  }

  async observe(subject: string, value: unknown) {
    const event = readWaitState(subject, value, this.now())
    if (!event) return false
    return this.store.writeStorage(db => {
      const next = newerWaitState(this.state(db, subject), event)
      if (!next) return false
      db.prepare(`INSERT INTO work_wait_states (topic, event) VALUES (?, ?)
        ON CONFLICT(topic) DO UPDATE SET event = excluded.event`).run(subject, JSON.stringify(next))
      return true
    })
  }

  private async index(card: string, wait: JiraEventWait | null, status: string, reason?: string) {
    await this.store.writeStorage(db => db.prepare(`
      INSERT INTO work_wait_index (card, generation, topic, status, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(card) DO UPDATE SET generation = excluded.generation, topic = excluded.topic,
        status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at
    `).run(card, wait?.generation ?? null, wait?.condition.topic ?? null, status, reason ?? null, new Date(this.now()).toISOString()))
  }

  async reconcile() {
    const cards = new Set(await this.dependencies.list())
    await this.store.writeStorage(db => {
      for (const row of db.prepare('SELECT card FROM work_wait_index').all()) {
        const card = String(row.card)
        if (!cards.has(card)) db.prepare('DELETE FROM work_wait_index WHERE card = ?').run(card)
      }
    })
    for (const card of cards) {
      let wait: JiraEventWait | null = null
      try {
        wait = await this.dependencies.read(card)
        if (wait) await this.checkWait(wait)
        else await this.store.writeStorage(db => db.prepare('DELETE FROM work_wait_index WHERE card = ?').run(card))
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Work wait source unavailable'
        await this.index(card, wait, 'pending', reason)
        this.dependencies.warn(`Jira work wait ${card} pending: ${reason}`)
      }
    }
    // A card can change after its note is accepted but before the next sweep.
    // Keep reconciling approved receipts independently of the active generation.
    const previous = this.store.readStorage(db => db.prepare(`
      SELECT delivery.* FROM work_wait_deliveries AS delivery
      LEFT JOIN work_wait_index AS active ON active.card = delivery.card AND active.generation = delivery.generation
      WHERE delivery.status = 'queued' AND delivery.approved = ? AND active.card IS NULL
    `).all(inboxAttempted) as unknown as Delivery[])
    for (const delivery of previous) {
      try {
        const receipt = await this.dependencies.receipt(JSON.parse(delivery.route), JSON.parse(delivery.broker!))
        if (receipt === 'acknowledged') await this.retire(delivery.id)
        if (receipt === 'replaced') this.dependencies.warn(`Previous work wake receipt unresolved for ${delivery.card}`)
      } catch { this.dependencies.warn(`Previous work wake receipt unavailable for ${delivery.card}`) }
    }
  }

  private async checkWait(wait: JiraEventWait) {
    const id = workWakeId(wait)
    const current = this.store.readStorage(db => readDelivery(db, id))
    if (current?.status === 'retired' || current?.status === 'obsolete') {
      await this.index(wait.cardId, wait, current.status)
      return
    }
    const previous = current && JSON.parse(current.route) as WorkWakeRoute
    const state = this.store.readStorage(db => this.state(db, wait.condition.topic))
    const matching = matchesWait(wait.condition, state, this.now())
    const route = matching ? await this.dependencies.route(wait) : null
    const sameBinding = route && previous && sameRoute(previous, route)
    if (current?.status === 'queued' && current.broker && (sameBinding || current.approved === inboxAttempted)) {
      const outcome = await this.dependencies.receipt(JSON.parse(current.route), JSON.parse(current.broker))
      if (outcome === 'acknowledged') {
        const delivered = this.store.readStorage(db => readDelivery(db, id))
        if (delivered?.status === 'obsolete') return
        if (delivered?.approved !== inboxAttempted) throw new Error('Inbox acknowledgment has no recorded inbox attempt')
        await this.retire(id)
        await this.index(wait.cardId, wait, 'retired')
        return
      }
      if (outcome === 'pending' && sameBinding) {
        await this.index(wait.cardId, wait, 'queued')
        return
      }
    }
    if (!matching) {
      await this.index(wait.cardId, wait, 'waiting', 'Waiting for a fresh matching state')
      return
    }
    if (!route) throw new Error('No unique fresh First Mate task and home match this card')
    const changed = previous && !sameBinding
    if (changed && current?.approved === inboxAttempted) {
      throw new Error('Work wake route changed with a prior delivery unresolved')
    }
    const confirmed = await this.dependencies.read(wait.cardId)
    if (!confirmed || confirmed.generation !== wait.generation || confirmed.owner !== wait.owner ||
        waitTerms(confirmed.condition) !== waitTerms(wait.condition)) return
    // Re-read the current state after awaiting the route source. This prevents
    // an observation that expired during routing from staging a wake.
    const latest = this.store.readStorage(db => this.state(db, wait.condition.topic))
    if (!latest || !matchesWait(wait.condition, latest, this.now())) {
      await this.index(wait.cardId, wait, 'waiting', 'Waiting for a fresh matching state')
      return
    }
    const binding = !previous || changed ? { ...route, incarnation: (previous?.incarnation ?? 0) + 1 } : previous
    const encoded = JSON.stringify(binding)
    const staged = await this.store.writeStorage(db => {
      if (changed && current) {
        return db.prepare(`
          UPDATE work_wait_deliveries SET route = ?, status = 'pending', broker = NULL, approved = 0
          WHERE id = ? AND route = ? AND approved != ? AND status IN ('pending','queued')
        `).run(encoded, id, current.route, inboxAttempted).changes !== 0
      }
      if (current) return true
      return db.prepare(`
        INSERT INTO work_wait_deliveries (id, card, generation, terms, owner, route, status)
        VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(id) DO NOTHING
      `).run(id, wait.cardId, wait.generation, waitTerms(wait.condition), wait.owner, encoded).changes !== 0
    })
    if (!staged) return
    const broker = await this.dependencies.publish(binding, workWake(wait, { ...binding, spawn: route.spawn }, latest))
    await this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET status = 'queued', broker = ? WHERE id = ? AND route = ? AND status IN ('pending','queued')
    `).run(JSON.stringify(broker), id, encoded))
    await this.index(wait.cardId, wait, 'queued')
  }

  private async retire(id: string) {
    await this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET status = 'retired' WHERE id = ? AND status IN ('pending','queued')
    `).run(id))
  }

  async verify(id: string, mate: string, routeKey: string, attempt = false): Promise<WakeDecision> {
    const delivery = this.store.readStorage(db => readDelivery(db, id))
    if (!delivery) return 'retry'
    const previousRoute = JSON.parse(delivery.route) as WorkWakeRoute
    if (previousRoute.mate !== mate || workWakeRouteKey(previousRoute) !== routeKey ||
        delivery.status === 'obsolete' || delivery.status === 'retired') return 'obsolete'
    const wait = await this.dependencies.read(delivery.card)
    if (!wait || wait.generation !== delivery.generation || wait.owner !== delivery.owner ||
        waitTerms(wait.condition) !== delivery.terms) {
      const obsolete = await this.store.writeStorage(db => db.prepare(`
        UPDATE work_wait_deliveries SET status = 'obsolete'
        WHERE id = ? AND route = ? AND approved != ? AND status IN ('pending','queued')
      `).run(id, delivery.route, inboxAttempted).changes !== 0)
      return obsolete ? 'obsolete' : 'retry'
    }
    const route = await this.dependencies.route(wait)
    if (!sameRoute(route, previousRoute)) {
      this.dependencies.warn(`Jira work wait ${wait.cardId} pending: No unique fresh First Mate task and home match the bound route`)
      return 'retry'
    }
    const state = this.store.readStorage(db => this.state(db, wait.condition.topic))
    if (!matchesWait(wait.condition, state, this.now())) return 'retry'
    const approved = await this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET approved = CASE WHEN approved = ? THEN approved ELSE ? END
      WHERE id = ? AND route = ? AND status IN ('pending','queued') AND (? = 0 OR approved != 0)
    `).run(inboxAttempted, attempt ? inboxAttempted : verified, id, delivery.route, Number(attempt)).changes !== 0)
    return approved ? (attempt ? 'current' : 'verified') : 'retry'
  }
}
