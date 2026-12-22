import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import { connect, nkeys } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import { Journal } from '../../../../event-publisher/journal.js'
import { runSubscriber } from '../../../../event-publisher/subscriber.js'
import { eventerDeliverySchema } from '../../../shared/eventer'
import { CardLeases } from '../../reconciliation/cardLeases'
import { classifyDependentMatch } from '../../reconciliation/tswTend'
import type { TendIssue } from '../../reconciliation/jiraWork'
import type { JiraEventWait, WorkWakeRoute } from '../../reconciliation/waitProtocol'
import { createWorkWaits } from '../../reconciliation/workWaitRuntime'
import { startEventerRuntime } from '../broker'
import { EventerDeliveryDispatcher, type InboxBrokerHandle } from '../delivery'
import { EventerAuthorizationError, EventerStore } from '../store'
import type { ResolvedTargetBinding } from '../types'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

const dirs: string[] = []
const servers: Server[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGTERM')
    await new Promise<void>(resolve => {
      if (child.exitCode !== null) return resolve()
      child.once('exit', () => resolve())
      setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2000)
    })
  }
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => {
    s.closeAllConnections()
    s.close(() => resolve())
  })))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port
      srv.close(err => (err ? reject(err) : resolve(port)))
    })
  })
}

function hasNatsServer(): boolean {
  try {
    execFileSync('nats-server', ['-v'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function waitForPort(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = createConnection({ host: '127.0.0.1', port }, () => {
          sock.destroy()
          resolve()
        })
        sock.once('error', reject)
      })
      return
    } catch {
      await new Promise(r => setTimeout(r, 50))
    }
  }
  throw new Error(`Timed out waiting for port ${port}`)
}

describe('Eventer delivery outbox, fault injection, and cutover guards', () => {
  it('handles receiver down, independent progress, HTTP 400 park + authorized redeliver, lost ack, and restart between reservation and send', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-delivery-'))
    dirs.push(dir)
    const dbPath = join(dir, 'eventer.sqlite')
    const tokenFile = join(dir, 'hook.token')
    writeFileSync(tokenFile, 'secret-hook-token\n', { mode: 0o600 })

    // Webhook 1: healthy sink
    const healthyRequests: Array<{ key: string | undefined; body: unknown }> = []
    const healthyServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      healthyRequests.push({
        key: req.headers['idempotency-key'] as string | undefined,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      res.writeHead(200, { 'x-receipt-id': `rcpt-${healthyRequests.length}` }).end()
    })
    healthyServer.listen(0, '127.0.0.1')
    servers.push(healthyServer)
    await once(healthyServer, 'listening')
    const healthyUrl = `http://127.0.0.1:${(healthyServer.address() as { port: number }).port}/hook`

    // Webhook 2: returns 400 initially, then 200 after fix
    let hook2Status = 400
    const hook2Keys: string[] = []
    const hook2Server = createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      const key = String(req.headers['idempotency-key'] ?? '')
      hook2Keys.push(key)
      res.writeHead(hook2Status, { 'x-receipt-id': 'rcpt-hook2' }).end()
    })
    hook2Server.listen(0, '127.0.0.1')
    servers.push(hook2Server)
    await once(hook2Server, 'listening')
    const hook2Url = `http://127.0.0.1:${(hook2Server.address() as { port: number }).port}/hook`

    // Mate home with fm-inbox.sh simulating lost_ack (code 3) on first call, then accepted (code 0) on retry
    const mateHome = join(dir, 'mate-alpha')
    mkdirSync(join(mateHome, 'bin'), { recursive: true })
    writeFileSync(join(mateHome, 'bin', 'fm-inbox.sh'), `#!/bin/sh
set -eu
REQ="$3"
cat >/dev/null
printf '%s\\n' "$REQ" >> "$FM_HOME/requests.log"
if [ ! -f "$FM_HOME/announced" ]; then
  touch "$FM_HOME/announced"
  printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"note-alpha-1","saved":true,"announced":false}\\n' "$REQ"
  exit 3
fi
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"note-alpha-1","saved":true,"announced":true}\\n' "$REQ"
`, { mode: 0o700 })

    // Unreachable port for receiver-down test
    const deadPort = await freePort()
    const deadUrl = `http://127.0.0.1:${deadPort}/hook`

    let now = T0
    let store = new EventerStore({ dbPath, now: () => now })
    const caller = { id: 'mate-alpha', kind: 'mate' as const, verification: 'proven' as const }

    const wHealthy = store.registerWatch({
      operation_id: 'op-healthy',
      label: 'Healthy endpoint',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'deploy.ok', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'webhook', target_id: 'target:endpoint:healthy', message: 'Deploy ok' },
      caller,
      target: { recipient: { target_id: 'target:endpoint:healthy', kind: 'endpoint', endpoint_id: 'healthy', url: healthyUrl, display_name: 'Healthy' }, webhookTokenFile: tokenFile },
    }, now)
    const w400 = store.registerWatch({
      operation_id: 'op-400',
      label: 'Bad request endpoint',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'deploy.ok', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'webhook', target_id: 'target:endpoint:bad400', message: 'Deploy ok' },
      caller,
      target: { recipient: { target_id: 'target:endpoint:bad400', kind: 'endpoint', endpoint_id: 'bad400', url: hook2Url, display_name: 'Bad400' }, webhookTokenFile: tokenFile },
    }, now)
    const wDown = store.registerWatch({
      operation_id: 'op-down',
      label: 'Down endpoint',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'deploy.ok', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'webhook', target_id: 'target:endpoint:down', message: 'Deploy ok' },
      caller,
      target: { recipient: { target_id: 'target:endpoint:down', kind: 'endpoint', endpoint_id: 'down', url: deadUrl, display_name: 'Down' }, webhookTokenFile: tokenFile },
    }, now)
    const wMate = store.registerWatch({
      operation_id: 'op-mate',
      label: 'Mate lost ack',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'deploy.ok', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Wake alpha' },
      caller,
      target: { recipient: { target_id: 'target:mate:mate-alpha', kind: 'mate', mate: 'mate-alpha', home: mateHome, display_name: 'mate-alpha' } },
    }, now)

    // Match all 4 watches and simulate crash/restart BEFORE sending!
    now += 1000
    const ingested = store.ingestFact({
      kind: 'fact',
      event_id: 'evt-deploy-1',
      source_id: 'ci:runner',
      environment: 'prod',
      family: 'ci',
      event_type: 'deploy.ok',
      subject: { type: 'deployment', id: 'dep-1' },
      observed_at: iso(now),
      occurred_at: iso(now),
      timing_honesty: 'source_occurred',
      summary: 'Deploy succeeded',
      evidence_pointer: null,
    }, now)
    expect(ingested.deliveries).toHaveLength(4)
    expect(ingested.deliveries.every(d => d.status === 'pending')).toBe(true)

    // Close and reopen store before sending
    store.close()
    store = new EventerStore({ dbPath, now: () => now })
    const targetsMap = new Map([
      ['target:endpoint:healthy', { recipient: wHealthy.listener.action as never, webhookTokenFile: tokenFile }],
      ['target:endpoint:bad400', { recipient: w400.listener.action as never, webhookTokenFile: tokenFile }],
      ['target:endpoint:down', { recipient: wDown.listener.action as never, webhookTokenFile: tokenFile }],
      ['target:mate:mate-alpha', { recipient: { target_id: 'target:mate:mate-alpha', kind: 'mate' as const, mate: 'mate-alpha', home: mateHome, display_name: 'mate-alpha' }, local: true, home: mateHome }],
    ])
    const dispatcher = new EventerDeliveryDispatcher(store, {
      maxAttempts: 3,
      initialBackoffMs: 1000,
      timeoutMs: 2000,
      now: () => now,
      targetResolver: id => targetsMap.get(id) as never,
    })

    // First drain: healthy succeeds, 400 parks immediately, down retries, mate gets lost_ack and retries
    await dispatcher.drainDue(now)

    const dHealthy = store.listDeliveriesForListener(wHealthy.listener.listener_id)[0]!
    expect(eventerDeliverySchema.parse(dHealthy).status).toBe('accepted')
    expect(dHealthy.acceptance.accepted).toBe(true)
    expect(dHealthy.execution.status).toBe('not_started')

    const d400 = store.listDeliveriesForListener(w400.listener.listener_id)[0]!
    expect(eventerDeliverySchema.parse(d400).status).toBe('parked')
    expect(d400.attempts[0]?.http_status).toBe(400)
    expect(d400.parked_reason).toContain('400')

    const dDown = store.listDeliveriesForListener(wDown.listener.listener_id)[0]!
    expect(eventerDeliverySchema.parse(dDown).status).toBe('retrying')

    expect((await dispatcher.deliverOne(dDown.delivery_id))?.status).toBe('retrying')
    expect((await dispatcher.deliverOne(dDown.delivery_id))?.status).toBe('parked')
    store.requeueDeliveryForRedeliver(dDown.delivery_id, caller, now)
    expect(await dispatcher.deliverOne(dDown.delivery_id)).toMatchObject({ status: 'retrying' })
    expect(store.getDelivery(dDown.delivery_id)?.delivery.attempts).toHaveLength(4)

    const dMate = store.listDeliveriesForListener(wMate.listener.listener_id)[0]!
    expect(eventerDeliverySchema.parse(dMate).status).toBe('retrying')
    expect(dMate.attempts[0]?.outcome).toBe('lost_ack')

    // Retry mate after backoff -> succeeds with same idempotency_key and action_id
    now += 2000
    await dispatcher.drainDue(now)
    const dMateDone = store.listDeliveriesForListener(wMate.listener.listener_id)[0]!
    expect(eventerDeliverySchema.parse(dMateDone).status).toBe('accepted')
    expect(dMateDone.attempts).toHaveLength(2)
    expect(dMateDone.attempts[0]?.idempotency_key).toBe(dMateDone.attempts[1]?.idempotency_key)
    expect(dMateDone.attempts[0]?.action_id).toBe(dMateDone.attempts[1]?.action_id)

    // Wrong caller cannot redeliver parked 400; proven owner can redeliver with same identity
    expect(() => store.requeueDeliveryForRedeliver(d400.delivery_id, { id: 'mate-beta', kind: 'mate', verification: 'proven' }, now))
      .toThrow(EventerAuthorizationError)
    expect(() => store.requeueDeliveryForRedeliver(d400.delivery_id, { id: 'mate-alpha', kind: 'mate', verification: 'declared' }, now))
      .toThrow(EventerAuthorizationError)

    hook2Status = 200
    const requeued = store.requeueDeliveryForRedeliver(d400.delivery_id, caller, now)
    expect(requeued.status).toBe('pending')
    await dispatcher.drainDue(now)
    const d400Fixed = store.listDeliveriesForListener(w400.listener.listener_id)[0]!
    expect(eventerDeliverySchema.parse(d400Fixed).status).toBe('accepted')
    expect(d400Fixed.attempts).toHaveLength(2)
    expect(hook2Keys[0]).toBe(hook2Keys[1])
    const db = new DatabaseSync(dbPath)
    db.prepare('DELETE FROM eventer_listeners WHERE listener_id = ?').run(wDown.listener.listener_id)
    db.close()
    expect(() => store.requeueDeliveryForRedeliver(dDown.delivery_id, caller, now)).toThrow(EventerAuthorizationError)
    store.close()
  }, 15_000)

  it('prevents double wakes via WorkWaits and TswTendHandler cutover guards while preserving unmigrated deliveries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-guards-'))
    dirs.push(dir)
    const now = Date.now()
    const leases = new CardLeases(dir)
    const dbPath = join(dir, 'eventer.sqlite')
    const store = new EventerStore({ dbPath, now: () => now })

    const topic = 'tinstar.state.lab.bench-north'
    const cardA: JiraEventWait = {
      issueId: '101',
      cardId: 'jira:demo.atlassian.invalid:10001:101',
      key: 'DEMO-101',
      generation: 'gen-101',
      owner: 'Group A',
      condition: { topic, field: 'calibrated', equals: true, reason: 'Check bench' },
    }
    const cardB: JiraEventWait = {
      issueId: '102',
      cardId: 'jira:demo.atlassian.invalid:10001:102',
      key: 'DEMO-102',
      generation: 'gen-102',
      owner: 'Group B',
      condition: { topic, field: 'calibrated', equals: true, reason: 'Check bench' },
    }
    const routeA: WorkWakeRoute = { mate: 'alpha', home: '/tmp/alpha', task: null, spawn: null }
    const routeB: WorkWakeRoute = { mate: 'beta', home: '/tmp/beta', task: null, spawn: null }

    // Register an Eventer watch claiming cardA's wait generation + a separate side-by-side watch
    const claimedWatch = store.registerWatch({
      operation_id: 'op-guard-claim',
      label: 'Eventer owns DEMO-101',
      condition: { type: 'current_state', topic, filters: [{ field: 'calibrated', op: 'eq', value: true }] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:alpha', message: 'Bench calibrated for DEMO-101' },
      caller: { id: 'alpha', kind: 'mate', verification: 'proven' },
      target: { recipient: { target_id: 'target:mate:alpha', kind: 'mate', mate: 'alpha', home: '/tmp/alpha', display_name: 'alpha' } },
    }, now)
    const cancelled = store.registerWatch({
      operation_id: 'op-guard-cancel',
      label: 'Cancelled claim',
      condition: claimedWatch.listener.condition,
      lifetime: { kind: 'once' },
      action: claimedWatch.listener.action,
      caller: claimedWatch.listener.caller,
      target: { recipient: claimedWatch.target },
    }, now)
    store.close()
    const rawDb = new DatabaseSync(dbPath) as SqliteDatabase
    rawDb.prepare('UPDATE eventer_listeners SET card_binding_json = ? WHERE listener_id = ?').run(
      JSON.stringify({ card_id: cardA.cardId, card_key: cardA.key, wait_generation: cardA.generation }),
      claimedWatch.listener.listener_id,
    )
    rawDb.prepare('UPDATE eventer_listeners SET card_binding_json = ? WHERE listener_id = ?').run(
      JSON.stringify({ card_id: cardB.cardId, card_key: cardB.key, wait_generation: cardB.generation }),
      cancelled.listener.listener_id,
    )
    rawDb.close()
    const reopenedStore = new EventerStore({ dbPath, now: () => now })
    const useStore = reopenedStore

    expect(useStore.isCardWaitClaimed(cardB.cardId, cardB.generation)).toBe(true)
    useStore.cancelListener(cancelled.listener.listener_id, cancelled.listener.caller)
    expect(useStore.isCardWaitClaimed(cardB.cardId, cardB.generation)).toBe(false)
    const publishedLegacy: string[] = []
    const waits = createWorkWaits({
      leases,
      jiraWork: {
        eventWaitCards: async () => [cardA.cardId, cardB.cardId],
        eventWait: async (id: string) => (id === cardA.cardId ? cardA : cardB),
      } as never,
      workWaitSettings: { server: 'nats://127.0.0.1:4222', routes: [{ mate: 'alpha', home: '/tmp/alpha' }, { mate: 'beta', home: '/tmp/beta' }] },
      workWakeRoute: async (wait: JiraEventWait) => (wait.cardId === cardA.cardId ? routeA : routeB),
      isCardWaitClaimedByEventer: (cardId, gen) => useStore.isCardWaitClaimed(cardId, gen),
    }, {
      publish: async (mate, event) => {
        publishedLegacy.push(`${mate}:${event.event_id}`)
        return { sequence: publishedLegacy.length, streamCreated: 's1', consumerCreated: 'c1' }
      },
      receipt: async () => 'pending',
    }, vi.fn())
    await waits.initialize()

    const statePayload = {
      schema: 'tinstar.state.v1',
      kind: 'state',
      event_id: 'state-bench-100',
      source_id: 'lab:bench',
      topic,
      observed_at: iso(now),
      fresh_until: iso(now + 60_000),
      state: { calibrated: true },
    }
    await waits.observe(topic, statePayload)
    await waits.reconcile()

    // Legacy WorkWaits fired ONLY for unmigrated cardB (beta), NEVER for Eventer-claimed cardA (alpha)!
    expect(publishedLegacy).toHaveLength(1)
    expect(publishedLegacy[0]).toMatch(/^beta:/)

    // Now fire Eventer on the same state observation -> Eventer fires ONLY for alpha!
    const eventerIngest = useStore.ingestState({
      kind: 'state',
      event_id: statePayload.event_id,
      source_id: statePayload.source_id,
      environment: 'lab',
      family: 'resource',
      topic,
      subject: { type: 'resource', id: 'bench-north' },
      observed_at: iso(now),
      fresh_until: iso(now + 60_000),
      revision: 1,
      freshness: 'fresh',
      state: { calibrated: true },
      summary: 'Bench calibrated',
      evidence_pointer: null,
    }, now)
    expect(eventerIngest.deliveries).toHaveLength(1)
    expect(eventerIngest.deliveries[0]?.recipient.target_id).toBe('target:mate:alpha')

    // TswTendHandler classifyDependentMatch skips Eventer-claimed cardA ONLY for its claimed waitGeneration while delivery is unfinished
    const tendCandidate = {
      unsupportedReason: null,
      cardId: cardA.cardId,
      issueId: cardA.issueId,
      key: cardA.key,
      waitGeneration: cardA.generation,
      url: 'https://demo.atlassian.invalid/browse/DEMO-101',
      projectId: '10001',
      projectKey: 'DEMO',
      issueTypeId: '1',
      issueType: 'Task',
      status: 'Waiting For',
      summary: 'Wait on DEMO-99',
      owner: 'Group A',
      assignee: null,
      assigneeId: null,
      description: 'Instructions\nDo work\n\nSuccess Criteria\nWorks',
      instructionText: 'Instructions\nDo work\n\nSuccess Criteria\nWorks',
      externalBlocker: { type: 'Event', target: 'DEMO-99', unblocks_when: 'DEMO-99 is Done' },
      externalPresent: true,
      dueDate: null,
      nextCheckInAt: '2026-10-20',
      labels: [],
      flagged: false,
      parent: null,
      links: [],
      decisionSummary: { open: [], answered: [], error: null },
      prUrls: [],
    } as TendIssue
    const triggerIssue = { ...tendCandidate, cardId: 'jira:demo.atlassian.invalid:10001:99', issueId: '99', key: 'DEMO-99', status: 'Done' }
    const tendMatch = classifyDependentMatch(tendCandidate, triggerIssue, 'Done', 'https://demo.atlassian.invalid', '10000', {
      isClaimedByEventer: (cardId, gen) => useStore.isCardWaitClaimed(cardId, gen),
    })
    expect(tendMatch).toEqual({ kind: 'unsatisfied', reason: 'Managed by Eventer' })

    // D20: Different wait generation on the same card is NOT claimed by Eventer
    const laterGenCandidate = { ...tendCandidate, waitGeneration: 'gen-101-later' }
    expect(useStore.isCardWaitClaimed(cardA.cardId, 'gen-101-later')).toBe(false)
    const laterGenMatch = classifyDependentMatch(laterGenCandidate, triggerIssue, 'Done', 'https://demo.atlassian.invalid', '10000', {
      isClaimedByEventer: (cardId, gen) => useStore.isCardWaitClaimed(cardId, gen),
    })
    expect(laterGenMatch).not.toEqual({ kind: 'unsatisfied', reason: 'Managed by Eventer' })

    useStore.recordDeliveryAttempt(eventerIngest.deliveries[0]!.delivery_id, {
      outcome: 'accepted',
      nextStatus: 'accepted',
      http_status: null,
      receipt_id: 'rcpt-done',
      via: 'inbox',
      error: null,
      parked_reason: null,
      next_attempt_at_ms: null,
    }, now)
    expect(useStore.isCardWaitClaimed(cardA.cardId, cardA.generation)).toBe(true)
    expect(classifyDependentMatch(tendCandidate, triggerIssue, 'Done', 'https://demo.atlassian.invalid', '10000', {
      isClaimedByEventer: (cardId, gen) => useStore.isCardWaitClaimed(cardId, gen),
    })).toEqual({ kind: 'unsatisfied', reason: 'Managed by Eventer' })
    await waits.reconcile()
    expect(publishedLegacy.filter(id => id.startsWith('alpha:'))).toHaveLength(0)
    cardA.generation = 'gen-101-later'
    await waits.reconcile()
    expect(publishedLegacy.filter(id => id.startsWith('alpha:'))).toHaveLength(1)
    useStore.close()
  })

  it('A1-A4: routes remote mates via inbox broker with waiting-for-receiver state, leaves missing webhook receipt null, parks unconfigured/unsafe-token targets, and honors bot routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-a1-a4-'))
    dirs.push(dir)
    const now = T0
    const dbPath = join(dir, 'eventer.sqlite')
    const store = new EventerStore({ dbPath, now: () => now })
    const caller = { id: 'mate-alpha', kind: 'mate' as const, verification: 'proven' as const }

    // A2: webhook returning 200 with NO x-receipt-id header -> receipt_id must stay null
    const noReceiptServer = createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200).end()
    })
    noReceiptServer.listen(0, '127.0.0.1')
    servers.push(noReceiptServer)
    await once(noReceiptServer, 'listening')
    const noReceiptUrl = `http://127.0.0.1:${(noReceiptServer.address() as { port: number }).port}/hook`

    // A3: bot webhook endpoint
    const botHits: string[] = []
    const botServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      botHits.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(204).end()
    })
    botServer.listen(0, '127.0.0.1')
    servers.push(botServer)
    await once(botServer, 'listening')
    const botUrl = `http://127.0.0.1:${(botServer.address() as { port: number }).port}/bot`

    // A4: unsafe-permission webhook token file (0644)
    const unsafeTokenFile = join(dir, 'unsafe.token')
    writeFileSync(unsafeTokenFile, 'leaked-token\n', { mode: 0o600 })
    chmodSync(unsafeTokenFile, 0o644)

    const remoteMate = { recipient: { target_id: 'target:mate:remote-beta', kind: 'mate' as const, mate: 'remote-beta', home: '/srv/remote/beta', display_name: 'remote-beta' } }
    const noReceiptHook = { recipient: { target_id: 'target:endpoint:no-rcpt', kind: 'endpoint' as const, endpoint_id: 'no-rcpt', url: noReceiptUrl, display_name: 'NoRcpt' } }
    const botTarget = { recipient: { target_id: 'target:bot:ops', kind: 'bot' as const, bot_id: 'ops-bot', route: 'ops-channel', display_name: 'OpsBot' }, webhookUrl: botUrl }
    const unsafeHook = { recipient: { target_id: 'target:endpoint:unsafe', kind: 'endpoint' as const, endpoint_id: 'unsafe', url: noReceiptUrl, display_name: 'Unsafe' }, webhookTokenFile: unsafeTokenFile }
    const removedTarget = { recipient: { target_id: 'target:mate:removed', kind: 'mate' as const, mate: 'removed', home: '/srv/removed', display_name: 'Removed' } }

    const wRemote = store.registerWatch({
      operation_id: 'op-a1', label: 'Remote mate',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'a.test', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'notify', target_id: remoteMate.recipient.target_id, message: 'Hello remote' },
      caller, target: remoteMate,
    }, now)
    const wNoRcpt = store.registerWatch({
      operation_id: 'op-a2', label: 'No receipt',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'a.test', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'webhook', target_id: noReceiptHook.recipient.target_id, message: 'No receipt' },
      caller, target: noReceiptHook,
    }, now)
    const wBot = store.registerWatch({
      operation_id: 'op-a3-bot', label: 'Bot webhook',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'a.test', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'notify', target_id: botTarget.recipient.target_id, message: 'Bot alert' },
      caller, target: botTarget,
    }, now)
    const wUnsafe = store.registerWatch({
      operation_id: 'op-a4', label: 'Unsafe token',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'a.test', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'webhook', target_id: unsafeHook.recipient.target_id, message: 'Unsafe' },
      caller, target: unsafeHook,
    }, now)
    const wRemoved = store.registerWatch({
      operation_id: 'op-a3-removed', label: 'Removed target',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'a.test', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'notify', target_id: removedTarget.recipient.target_id, message: 'Removed' },
      caller, target: removedTarget,
    }, now)

    const routeOnly = { recipient: { ...botTarget.recipient, target_id: 'target:bot:route-only', route: botUrl } }
    const routeWatch = store.registerWatch({
      operation_id: 'op-route-only', label: 'Route only',
      condition: wRemote.listener.condition, lifetime: { kind: 'once' },
      action: { kind: 'notify', target_id: routeOnly.recipient.target_id, message: 'Route only' },
      caller, target: routeOnly,
    }, now)
    const liveTargets = new Map<string, ResolvedTargetBinding>([
      [routeOnly.recipient.target_id, routeOnly],
      [remoteMate.recipient.target_id, remoteMate],
      [noReceiptHook.recipient.target_id, noReceiptHook],
      [botTarget.recipient.target_id, botTarget],
      [unsafeHook.recipient.target_id, unsafeHook],
      // removedTarget intentionally omitted to simulate config removal
    ])

    let subscriberAcked = false
    const inboxPublished: string[] = []
    const dispatcher = new EventerDeliveryDispatcher(store, {
      now: () => now,
      maxAttempts: 2,
      maxBackoffMs: 4000,
      targetResolver: id => liveTargets.get(id),
      getInboxBroker: () => ({
        async publish(mate, event, msgId) {
          inboxPublished.push(`${mate}:${event.topic}:${msgId}`)
          return { sequence: 1, streamCreated: 's1', consumerCreated: 'c1' }
        },
        async receipt() {
          return subscriberAcked ? 'acknowledged' : 'pending'
        },
      }),
    })

    store.ingestFact({
      kind: 'fact', event_id: 'evt-a-all', source_id: 'ci:runner', environment: 'staging',
      family: 'ci', event_type: 'a.test', subject: { type: 'job', id: 'j1' },
      observed_at: iso(now + 1000), occurred_at: iso(now + 1000), timing_honesty: 'source_occurred',
      summary: 'A test', evidence_pointer: null,
    }, now + 1000, id => liveTargets.get(id))

    await dispatcher.drainDue(now + 1000)

    // A1: before subscriber ack -> retrying with 'waiting for the receiver'
    const dRemotePending = store.listDeliveriesForListener(wRemote.listener.listener_id)[0]!
    expect(dRemotePending.status).toBe('retrying')
    expect(dRemotePending.attempts[0]?.error).toBe('waiting for the receiver')
    expect(inboxPublished).toHaveLength(1)

    const remoteId = dRemotePending.delivery_id
    for (const delay of [2000, 4000, 4000]) {
      await dispatcher.deliverOne(remoteId)
      expect(store.getDelivery(remoteId)).toMatchObject({
        next_attempt_at_ms: now + delay, cycle_attempts: 0, delivery: { status: 'retrying' },
      })
    }
    store.requeueDeliveryForRedeliver(remoteId, caller, now)
    await dispatcher.deliverOne(remoteId)
    expect(store.getDelivery(remoteId)?.next_attempt_at_ms).toBe(now + 1000)

    // Once subscriber acks -> accepted without re-publishing!
    subscriberAcked = true
    await dispatcher.drainDue(now + 5000)
    const dRemoteDone = store.listDeliveriesForListener(wRemote.listener.listener_id)[0]!
    expect(dRemoteDone.status).toBe('accepted')
    expect(dRemoteDone.acceptance.via).toBe('tinstar-inbox')
    expect(inboxPublished).toHaveLength(1)

    // A2: webhook without receipt stores null receipt_id and keeps http_status 200
    const dNoRcpt = store.listDeliveriesForListener(wNoRcpt.listener.listener_id)[0]!
    expect(dNoRcpt.status).toBe('accepted')
    expect(dNoRcpt.acceptance.receipt_id).toBeNull()
    expect(dNoRcpt.attempts[0]?.receipt_id).toBeNull()
    expect(dNoRcpt.attempts[0]?.http_status).toBe(200)

    // A3: bot webhookUrl was honored, and removed target parked cleanly
    const dBot = store.listDeliveriesForListener(wBot.listener.listener_id)[0]!
    expect(dBot.status).toBe('accepted')
    expect(store.listDeliveriesForListener(routeWatch.listener.listener_id)[0]?.status).toBe('parked')
    expect(botHits).toHaveLength(1)
    const dRemoved = store.listDeliveriesForListener(wRemoved.listener.listener_id)[0]!
    expect(dRemoved.status).toBe('parked')
    expect(dRemoved.parked_reason).toContain('no longer in the configuration')

    // A4: unsafe token file parks with plain reason naming NO file path
    const dUnsafe = store.listDeliveriesForListener(wUnsafe.listener.listener_id)[0]!
    expect(dUnsafe.status).toBe('parked')
    expect(dUnsafe.parked_reason).toBe('Webhook credential file unavailable or has unsafe permissions')
    expect(dUnsafe.parked_reason).not.toContain(unsafeTokenFile)

    store.close()
  })

  it('D23: surfaces broker connection or permission failures as an unhealthy source rather than silence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-d23-'))
    dirs.push(dir)
    const store = new EventerStore({ dbPath: join(dir, 'eventer.sqlite') })
    const dispatcher = new EventerDeliveryDispatcher(store)
    const closedPort = await freePort()
    const stop = startEventerRuntime({
      retention: { maxEvents: 100, maxDeltas: 500, maxAgeMs: null, processedRetentionMs: null, closedWatchRetentionMs: null },
      targets: [],
      delivery: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 2000 },
      broker: {
        server: `nats://127.0.0.1:${closedPort}`,
        factsStream: 'TINSTAR_FACTS',
        factsDurable: 'eventer-facts',
        statesStream: 'TINSTAR_STATES',
        statesDurable: 'eventer-states',
        workflowsStream: 'TINSTAR_WORKFLOW_STATES',
        workflowsDurable: 'eventer-workflows',
        inboxStream: 'TINSTAR_INBOX',
        catchupGraceMs: 60_000,
      },
    }, store, dispatcher, { tickIntervalMs: 5000 })

    try {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const brokerSrc = store.getCoverageSummary().sources.find(s => s.source_id === 'eventer:broker')
        if (brokerSrc) break
        await new Promise(r => setTimeout(r, 25))
      }
      const brokerSrc = store.getCoverageSummary().sources.find(s => s.source_id === 'eventer:broker')
      expect(brokerSrc?.health).toBe('unavailable')
      expect(brokerSrc?.reason).toMatch(/NATS broker/i)
    } finally {
      stop()
      store.close()
    }
  })

  it('uses one shared durable JetStream consumer per stream and delivers remote mate wake through real TINSTAR_INBOX subscriber on isolated nats-server', async () => {
    if (!hasNatsServer()) {
      if (process.env.TINSTAR_REQUIRE_NATS_CHANNEL_RUNTIME === '1') {
        throw new Error('TINSTAR_REQUIRE_NATS_CHANNEL_RUNTIME=1 but nats-server is not installed')
      }
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'eventer-nats-'))
    dirs.push(dir)
    const port = await freePort()
    const child = spawn('nats-server', ['-js', '-a', '127.0.0.1', '-p', String(port), '-sd', join(dir, 'js')], {
      stdio: 'ignore',
    })
    children.push(child)
    await waitForPort(port)

    const nc = await connect({ servers: `nats://127.0.0.1:${port}` })
    try {
      const manager = await jetstreamManager(nc)
      await manager.streams.add({ name: 'TINSTAR_FACTS', subjects: ['tinstar.fact.>'], storage: 'file' })
      await manager.streams.add({ name: 'TINSTAR_STATES', subjects: ['tinstar.state.>'], storage: 'file' })
      await manager.streams.add({ name: 'TINSTAR_INBOX', subjects: ['inbox.mate.>'], storage: 'file', retention: 'workqueue', discard: 'new', max_age: 0 })
      await manager.consumers.add('TINSTAR_INBOX', { durable_name: 'alpha', filter_subject: 'inbox.mate.alpha', ack_policy: 'explicit' })

      const alphaHome = join(dir, 'alpha')
      mkdirSync(join(alphaHome, 'bin'), { recursive: true })
      writeFileSync(join(alphaHome, 'bin', 'fm-inbox.sh'), `#!/bin/sh
set -eu
cat > "$FM_HOME/delivered-note.txt"
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"note-remote-1","saved":true,"announced":true}\\n' "$3"
`, { mode: 0o700 })

      const store = new EventerStore({ dbPath: join(dir, 'eventer.sqlite') })
      const alphaTarget = { recipient: { target_id: 'target:mate:alpha', kind: 'mate' as const, mate: 'alpha', home: alphaHome, display_name: 'alpha' } }
      for (let i = 1; i <= 5; i++) {
        store.registerWatch({
          operation_id: `op-js-${i}`,
          label: `Watch ${i}`,
          condition: { type: 'next_occurrence', family: 'ci', event_type: 'build.ok', filters: [] },
          lifetime: { kind: 'once' },
          action: { kind: 'notify', target_id: 'target:mate:alpha', message: `Build ${i}` },
          caller: { id: 'alpha', kind: 'mate', verification: 'proven' },
          target: alphaTarget,
        })
      }
      let inboxHandle: InboxBrokerHandle | undefined
      const dispatcher = new EventerDeliveryDispatcher(store, {
        initialBackoffMs: 100,
        getInboxBroker: () => inboxHandle,
        targetResolver: id => (id === 'target:mate:alpha' ? alphaTarget : undefined),
      })

      const stop = startEventerRuntime({
        retention: {
          maxEvents: 100,
          maxDeltas: 500,
          maxAgeMs: null,
          processedRetentionMs: null,
          closedWatchRetentionMs: null,
        },
        targets: [],
        delivery: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 2000 },
        broker: {
          server: `nats://127.0.0.1:${port}`,
          factsStream: 'TINSTAR_FACTS',
          factsDurable: 'eventer-facts',
          statesStream: 'TINSTAR_STATES',
          statesDurable: 'eventer-states',
          workflowsStream: 'TINSTAR_WORKFLOW_STATES',
          workflowsDurable: 'eventer-workflows',
          inboxStream: 'TINSTAR_INBOX',
          catchupGraceMs: 60_000,
        },
      }, store, dispatcher, { tickIntervalMs: 100, onInboxBroker: h => { inboxHandle = h } })

      // Start real subscriber.js for alpha
      const subJournal = new Journal(join(dir, 'sub-alpha.sqlite'))
      const subAbort = new AbortController()
      const subTask = runSubscriber(subJournal, {
        name: 'alpha', flavor: 'mate', stream: 'TINSTAR_INBOX', server: `nats://127.0.0.1:${port}`,
        topics: ['inbox.mate.alpha'], destination: { home: alphaHome },
      }, new TextDecoder().decode(nkeys.createUser().getSeed()), undefined, subAbort.signal).catch(() => {})

      try {
        const js = jetstream(nc)
        await js.publish('tinstar.fact.ci.build.b1', Buffer.from(JSON.stringify({
          schema: 'event-publisher.event.v1',
          event_id: 'evt-js-1',
          event_type: 'build.ok',
          source: { provider: 'ci', source_id: 'ci:runner', mode: 'live', environment: 'staging' },
          subject: { type: 'build', id: 'b1' },
          observed_at: new Date().toISOString(),
          occurred_at: new Date().toISOString(),
        })))

        const deadline = Date.now() + 8000
        while (Date.now() < deadline) {
          const accepted = store.getSnapshot().deliveries.filter(d => d.status === 'accepted')
          if (accepted.length === 5) break
          await new Promise(r => setTimeout(r, 50))
        }
        expect(store.listListeners({ status: 'matched' })).toHaveLength(5)
        expect(store.getSnapshot().deliveries.filter(d => d.status === 'accepted')).toHaveLength(5)

        // Exactly ONE durable consumer per upstream stream across all 5 watches
        const factConsumers = await (await manager.consumers.list('TINSTAR_FACTS')).next()
        const stateConsumers = await (await manager.consumers.list('TINSTAR_STATES')).next()
        expect(factConsumers.map(c => c.name)).toEqual(['eventer-facts'])
        expect(stateConsumers.map(c => c.name)).toEqual(['eventer-states'])
      } finally {
        subAbort.abort()
        await subTask
        subJournal.close()
        stop()
        store.close()
      }
    } finally {
      await nc.close()
    }
  }, 20_000)
})
