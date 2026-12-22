import type { DatabaseSync } from 'node:sqlite'
import type { CardLeases } from './cardLeases'
import { matchesWait, newerWaitState, readWaitState, waitTerms, workWaitRenudge, workWake, workWakeId, workWakeRouteKey,
  type JiraEventWait, type WaitState, type WorkWakeAttempt, type WorkWakeRoute } from './waitProtocol'

type Storage = Pick<CardLeases, 'readStorage' | 'writeStorage'>
type InboxNote = ReturnType<typeof workWake> | ReturnType<typeof workWaitRenudge>
type WakeDecision = 'verified' | 'current' | 'obsolete' | 'retry'
type WakeVerification = { status: WakeDecision; body?: string }
const inboxAttempted = 1
const verified = 2
const hourMs = 3_600_000
type WakeStatus = 'pending' | 'queued' | 'retired' | 'obsolete'
type RenudgeStatus = 'pending' | 'queued' | 'retired'
type BrokerReceipt = { sequence: number; streamCreated: string; consumerCreated: string }
type Delivery = { id: string; card: string; generation: string; terms: string; owner: string | null;
  route: string; status: WakeStatus; broker: string | null; approved: number; attempt: string | null;
  delivered_at: string | null; renudge_status: RenudgeStatus | null; renudge_route: string | null; renudge_broker: string | null }
type WakeDependencies = {
  list: () => Promise<string[]>
  read: (card: string) => Promise<JiraEventWait | null>
  route: (wait: JiraEventWait, purpose?: 'wake' | 'renudge') => Promise<WorkWakeRoute | null | false>
  publish: (route: WorkWakeRoute, wake: InboxNote) => Promise<BrokerReceipt>
  receipt: (route: WorkWakeRoute, receipt: BrokerReceipt) => Promise<'pending' | 'acknowledged' | 'replaced'>
  warn: (message: string) => void
  claimedByEventer?: (cardId: string, generation: string) => boolean
}
const readDelivery = (db: DatabaseSync, id: string) =>
  db.prepare('SELECT * FROM work_wait_deliveries WHERE id = ?').get(id) as unknown as Delivery | undefined
const sameRoute = (first: WorkWakeRoute | null, second: WorkWakeRoute) =>
  first?.mate === second.mate && first.home === second.home && first.task === second.task

/** The census and exact Jira read define the disposable subscription. SQLite
 * preserves observations and handoff facts so restarts replay logical wakes. */
export class WorkWaits {
  private readonly respentNudgeHours: number

  constructor(private store: Storage, private dependencies: WakeDependencies, private now = Date.now,
    options?: { respentNudgeHours?: number }) {
    this.respentNudgeHours = options?.respentNudgeHours ?? 2
  }

  async initialize() {
    await this.store.writeStorage(db => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS work_wait_states (topic TEXT PRIMARY KEY, event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_wait_index (
        card TEXT PRIMARY KEY, generation TEXT, topic TEXT, status TEXT NOT NULL, reason TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS work_wait_deliveries (
        id TEXT PRIMARY KEY, card TEXT NOT NULL, generation TEXT NOT NULL, terms TEXT NOT NULL,
        owner TEXT, route TEXT NOT NULL, status TEXT NOT NULL, broker TEXT, approved INTEGER NOT NULL DEFAULT 0, attempt TEXT,
        delivered_at TEXT, renudge_status TEXT, renudge_route TEXT, renudge_broker TEXT
      );
      `)
      const columns = new Set(db.prepare('PRAGMA table_info(work_wait_deliveries)').all().map(column => String(column.name)))
      for (const [name, type] of [
        ['attempt', 'TEXT'],
        ['delivered_at', 'TEXT'],
        ['renudge_status', 'TEXT'],
        ['renudge_route', 'TEXT'],
        ['renudge_broker', 'TEXT'],
      ] as const) {
        if (!columns.has(name)) db.exec(`ALTER TABLE work_wait_deliveries ADD COLUMN ${name} ${type}`)
      }
    })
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
        if (receipt === 'acknowledged') await this.retire(delivery)
        if (receipt === 'replaced') this.dependencies.warn(`Previous work wake receipt unresolved for ${delivery.card}`)
      } catch { this.dependencies.warn(`Previous work wake receipt unavailable for ${delivery.card}`) }
    }
    const previousRenudges = this.store.readStorage(db => db.prepare(`
      SELECT delivery.* FROM work_wait_deliveries AS delivery
      LEFT JOIN work_wait_index AS active ON active.card = delivery.card AND active.generation = delivery.generation
      WHERE delivery.renudge_status = 'queued' AND active.card IS NULL
    `).all() as unknown as Delivery[])
    for (const delivery of previousRenudges) {
      if (!delivery.renudge_route || !delivery.renudge_broker) continue
      try {
        const receipt = await this.dependencies.receipt(JSON.parse(delivery.renudge_route), JSON.parse(delivery.renudge_broker))
        if (receipt === 'acknowledged') await this.retireRenudge(delivery)
        if (receipt === 'replaced') this.dependencies.warn(`Previous work wake renudge receipt unresolved for ${delivery.card}`)
      } catch { this.dependencies.warn(`Previous work wake renudge receipt unavailable for ${delivery.card}`) }
    }
  }

  private async checkWait(wait: JiraEventWait) {
    if (this.dependencies.claimedByEventer?.(wait.cardId, wait.generation)) {
      await this.index(wait.cardId, wait, 'eventer-owned', 'Managed by Eventer subscription')
      return
    }
    const id = workWakeId(wait)
    const current = this.store.readStorage(db => readDelivery(db, id))
    if (current?.status === 'retired' || current?.status === 'obsolete') {
      await this.index(wait.cardId, wait, current.status)
      if (current.status === 'retired') await this.checkRenudge(wait, current)
      return
    }
    const previous = current && JSON.parse(current.route) as WorkWakeRoute
    const broker = current?.status === 'queued' && current.broker ? JSON.parse(current.broker) as BrokerReceipt : null
    let receipt: 'pending' | 'acknowledged' | 'replaced' | undefined
    if (previous && broker && current.approved === inboxAttempted) {
      receipt = await this.dependencies.receipt(previous, broker)
      if (receipt === 'acknowledged') {
        if (await this.retire(current)) await this.index(wait.cardId, wait, 'retired')
        return
      }
    }
    const state = this.store.readStorage(db => this.state(db, wait.condition.topic))
    const matching = matchesWait(wait.condition, state, this.now())
    const route = matching ? await this.dependencies.route(wait) : null
    const sameBinding = route && previous && sameRoute(previous, route)
    if (previous && broker && sameBinding) {
      receipt ??= await this.dependencies.receipt(previous, broker)
      if (receipt === 'acknowledged') {
        const delivered = this.store.readStorage(db => readDelivery(db, id))
        if (delivered?.status === 'obsolete') return
        if (delivered?.approved !== inboxAttempted) throw new Error('Inbox acknowledgment has no recorded inbox attempt')
        if (await this.retire(delivered)) await this.index(wait.cardId, wait, 'retired')
        return
      }
      if (receipt === 'pending') {
        await this.index(wait.cardId, wait, 'queued')
        return
      }
    }
    if (!matching) {
      await this.index(wait.cardId, wait, 'waiting', 'Waiting for a fresh matching state')
      return
    }
    if (route === false) {
      await this.index(wait.cardId, wait, 'waiting', 'Owner opts out of work wakes')
      return
    }
    if (!route) throw new Error('No current inbox route matches this card')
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
          UPDATE work_wait_deliveries SET owner = ?, route = ?, status = 'pending', broker = NULL, approved = 0, attempt = NULL
          WHERE id = ? AND route = ? AND approved != ? AND status IN ('pending','queued')
        `).run(wait.owner, encoded, id, current.route, inboxAttempted).changes !== 0
      }
      if (current) return true
      return db.prepare(`
        INSERT INTO work_wait_deliveries (id, card, generation, terms, owner, route, status)
        VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(id) DO NOTHING
      `).run(id, wait.cardId, wait.generation, waitTerms(wait.condition), wait.owner, encoded).changes !== 0
    })
    if (!staged) return
    const published = await this.dependencies.publish(binding, workWake(wait, { ...binding, spawn: route.spawn }, latest))
    await this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET status = 'queued', broker = ? WHERE id = ? AND route = ? AND status IN ('pending','queued')
    `).run(JSON.stringify(published), id, encoded))
    await this.index(wait.cardId, wait, 'queued')
  }

  private async retire(delivery: Delivery) {
    const deliveredAt = new Date(this.now()).toISOString()
    return this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET status = 'retired', delivered_at = COALESCE(delivered_at, ?)
      WHERE id = ? AND route = ? AND broker = ? AND approved = ? AND status = 'queued'
    `).run(deliveredAt, delivery.id, delivery.route, delivery.broker, inboxAttempted).changes !== 0)
  }

  private async retireRenudge(delivery: Delivery) {
    return this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET renudge_status = 'retired'
      WHERE id = ? AND renudge_route IS ? AND renudge_broker IS ? AND renudge_status = 'queued'
    `).run(delivery.id, delivery.renudge_route, delivery.renudge_broker).changes !== 0)
  }

  private async checkRenudge(wait: JiraEventWait, current: Delivery) {
    if (current.renudge_status === 'retired') return
    if (current.renudge_status === 'queued' && current.renudge_route && current.renudge_broker) {
      let receipt: 'pending' | 'acknowledged' | 'replaced'
      try {
        receipt = await this.dependencies.receipt(JSON.parse(current.renudge_route), JSON.parse(current.renudge_broker))
      } catch {
        this.dependencies.warn(`Jira work wait renudge ${wait.cardId} receipt unavailable`)
        return
      }
      if (receipt === 'acknowledged') {
        await this.retireRenudge(current)
        return
      }
      if (receipt === 'pending') return
    }
    if (this.respentNudgeHours <= 0) return
    const firedAt = current.delivered_at ? Date.parse(current.delivered_at) : NaN
    if (!Number.isFinite(firedAt) || this.now() - firedAt < this.respentNudgeHours * hourMs) return
    let route: WorkWakeRoute | null | false
    try {
      route = await this.dependencies.route(wait, 'renudge')
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Work wait route unavailable'
      this.dependencies.warn(`Jira work wait renudge ${wait.cardId} pending: ${reason}`)
      return
    }
    if (route === false) return
    if (!route) {
      this.dependencies.warn(`Jira work wait renudge ${wait.cardId} pending: No current inbox route matches this card`)
      return
    }
    let confirmed: JiraEventWait | null
    try {
      confirmed = await this.dependencies.read(wait.cardId)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Work wait source unavailable'
      this.dependencies.warn(`Jira work wait renudge ${wait.cardId} pending: ${reason}`)
      return
    }
    if (!confirmed || confirmed.generation !== wait.generation || confirmed.owner !== wait.owner ||
        waitTerms(confirmed.condition) !== waitTerms(wait.condition)) return
    const previousRoute = current.renudge_route ? JSON.parse(current.renudge_route) as WorkWakeRoute : null
    const inbox = { mate: route.mate, home: route.home, task: null, spawn: null }
    const sameBinding = sameRoute(previousRoute, inbox)
    const binding: WorkWakeRoute = !previousRoute || !sameBinding || current.renudge_status === 'queued'
      ? { ...inbox, incarnation: (previousRoute?.incarnation ?? 0) + 1 }
      : previousRoute
    const encoded = JSON.stringify(binding)
    const staged = await this.store.writeStorage(db => {
      if (current.renudge_status === null) {
        return db.prepare(`
          UPDATE work_wait_deliveries
          SET renudge_status = 'pending', renudge_route = ?, renudge_broker = NULL
          WHERE id = ? AND status = 'retired' AND renudge_status IS NULL
        `).run(encoded, current.id).changes !== 0
      }
      if (current.renudge_status === 'pending') {
        if (sameBinding) return true
        return db.prepare(`
          UPDATE work_wait_deliveries
          SET renudge_route = ?, renudge_broker = NULL
          WHERE id = ? AND status = 'retired' AND renudge_status = 'pending' AND renudge_route IS ?
        `).run(encoded, current.id, current.renudge_route).changes !== 0
      }
      return db.prepare(`
        UPDATE work_wait_deliveries
        SET renudge_status = 'pending', renudge_route = ?, renudge_broker = NULL
        WHERE id = ? AND status = 'retired' AND renudge_status = 'queued' AND renudge_broker IS ?
      `).run(encoded, current.id, current.renudge_broker).changes !== 0
    })
    if (!staged) return
    let published: BrokerReceipt
    try {
      published = await this.dependencies.publish(binding, workWaitRenudge(wait, binding, current.delivered_at!))
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Work wait renudge publish unavailable'
      this.dependencies.warn(`Jira work wait renudge ${wait.cardId} pending: ${reason}`)
      return
    }
    await this.store.writeStorage(db => db.prepare(`
      UPDATE work_wait_deliveries SET renudge_status = 'queued', renudge_broker = ?
      WHERE id = ? AND renudge_route = ? AND renudge_status IN ('pending', 'queued')
    `).run(JSON.stringify(published), current.id, encoded))
  }

  async verify(id: string, mate: string, routeKey: string, reserve: boolean, attempt: WorkWakeAttempt): Promise<WakeVerification> {
    const delivery = this.store.readStorage(db => readDelivery(db, id))
    if (!delivery) return { status: 'retry' }
    if (this.dependencies.claimedByEventer?.(delivery.card, delivery.generation)) {
      if (delivery.status !== 'retired' && delivery.status !== 'obsolete') {
        await this.store.writeStorage(db => db.prepare(`
          UPDATE work_wait_deliveries SET status = 'obsolete'
          WHERE id = ? AND approved != ? AND status IN ('pending','queued')
        `).run(id, inboxAttempted))
      }
      return { status: 'obsolete' }
    }
    const previousRoute = JSON.parse(delivery.route) as WorkWakeRoute
    if (previousRoute.mate !== mate || workWakeRouteKey(previousRoute) !== routeKey ||
        delivery.status === 'obsolete' || delivery.status === 'retired') return { status: 'obsolete' }
    const identity = JSON.stringify([attempt.epoch, attempt.sequence])
    if (!reserve && !attempt.started) {
      // A newer bridge fence proves no inbox call could use the superseded
      // reservation. Keep old protocol reservations and other journals fenced.
      const fenced = await this.store.writeStorage(db => {
        const latest = readDelivery(db, id)
        if (latest?.route !== delivery.route || latest.status === 'retired' || latest.status === 'obsolete') return false
        if (latest.attempt) {
          const [epoch, sequence] = JSON.parse(latest.attempt) as [string, number]
          if (epoch !== attempt.epoch || sequence > attempt.sequence) return false
          if (sequence === attempt.sequence) return true
        } else if (latest.approved === inboxAttempted) {
          // Legacy reservations can retry on their original binding only.
          return true
        }
        db.prepare('UPDATE work_wait_deliveries SET approved = 0, attempt = ? WHERE id = ?').run(identity, id)
        return true
      })
      if (!fenced) return { status: 'retry' }
    }
    const wait = await this.dependencies.read(delivery.card)
    const unchanged = wait && wait.generation === delivery.generation && wait.owner === delivery.owner &&
      waitTerms(wait.condition) === delivery.terms
    const route = unchanged ? await this.dependencies.route(wait) : false
    if (!unchanged || route === false) {
      const obsolete = await this.store.writeStorage(db => db.prepare(`
        UPDATE work_wait_deliveries SET status = 'obsolete'
        WHERE id = ? AND route = ? AND approved != ? AND status IN ('pending','queued')
      `).run(id, delivery.route, inboxAttempted).changes !== 0)
      return { status: obsolete ? 'obsolete' : 'retry' }
    }
    if (!route || !sameRoute(route, previousRoute)) {
      this.dependencies.warn(`Jira work wait ${wait.cardId} pending: The current inbox route does not match the bound route`)
      return { status: 'retry' }
    }
    return this.store.writeStorage(db => {
      const state = this.state(db, wait.condition.topic)
      if (!state || !matchesWait(wait.condition, state, this.now())) return { status: 'retry' }
      const approved = db.prepare(`
        UPDATE work_wait_deliveries SET approved = CASE WHEN approved = ? THEN approved ELSE ? END
        WHERE id = ? AND route = ? AND (attempt = ? OR (attempt IS NULL AND approved = ?))
          AND status IN ('pending','queued') AND (? = 0 OR approved != 0)
      `).run(inboxAttempted, reserve ? inboxAttempted : verified, id, delivery.route, identity, inboxAttempted, Number(reserve)).changes !== 0
      if (!approved) return { status: 'retry' }
      return reserve ? { status: 'current', body: workWake(wait, route, state).body } : { status: 'verified' }
    })
  }
}
