// @vitest-environment jsdom
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StrictMode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../shared/tinsnipsApi.fixture'
import { TinsnipsApi } from '../../server/tinsnips/api'
import { IsolatedSource } from '../../server/tinsnips/isolated'
import { intakeVersionKey, TinsnipsStore } from '../../server/tinsnips/store'
import { LiveTinSnipsClient } from './liveClient'
import { TinSnipsApp } from './TinSnipsApp'

let onlineState = true
let visibilityState: DocumentVisibilityState = 'visible'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  onlineState = true
  visibilityState = 'visible'
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => onlineState })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibilityState })
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    }
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makeBulkPackets(keys: string[], topic = 'Checkout') {
  return keys.map((key, index) => {
    const packet = structuredClone(fixture.cards[1]!.packet)
    packet.card_key = key
    packet.card_title = `Sample card ${index + 1}`
    packet.review_cycle_id = `rc-${key}`
    packet.packet_version = `pkt-${key}`
    packet.comment_marks = []
    packet.coverage_notes = { comments_complete: true, attachments_status: 'available' }
    packet.recommendation.remaining_question = null
    packet.evidence = packet.evidence.map(ev => ({
      ...ev,
      reported_by: 'inspector:test-model',
      build_revision: packet.build.revision,
      access: { status: 'available', reason: null },
    }))
    packet.findings = packet.plan.map(c => ({
      criterion_id: c.criterion_id,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:test-model',
      checked_at: '2026-12-24T00:00:00Z',
      evidence_ids: [packet.evidence[0]!.evidence_id],
      note: 'Verified.',
    }))
    return { packet, topic }
  })
}

function seedBulkAndSingle(store: TinsnipsStore, bulk: ReturnType<typeof makeBulkPackets>, singleKeys: string[] = []) {
  const loggedAt = '2026-12-24T00:00:00Z'
  for (const { packet, topic } of bulk) {
    const line = `Accept ${packet.card_key}`
    const verdict = {
      schema: 'tinstar.inspector-verdict.v1',
      card_key: packet.card_key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      logged_at: loggedAt,
      comments_read: packet.comment_marks,
      plan: packet.plan,
      findings: packet.findings,
      recommendation: {
        ...fixture.cards[1]!.verdict!.recommendation,
        action: 'accept' as const,
        eligible: true,
        destination: 'Done' as const,
        blockers: [],
        remaining_question: null,
        unmet_criterion_ids: [],
        intent: line,
      },
      short_reason: 'Verified.',
      topic,
      line,
      card_kind: 'simple' as const,
    }
    store.completeIntakeResult({
      versionKey: intakeVersionKey(packet),
      packet,
      verdict,
      secondLook: {
        card_key: packet.card_key,
        review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version,
        verdict_logged_at: loggedAt,
        model: 'test-model',
        sandbox: 'read-only',
        checked_at: loggedAt,
        tokens: { input: 1, output: 1, cached: 0, total: 2 },
        criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Verified.',
      },
      inspectorTokens: null,
      nowIso: loggedAt,
    })
  }
  for (const key of singleKeys) {
    const row = structuredClone(fixture.cards[1]!)
    row.packet.card_key = key
    row.packet.card_title = `Single card ${key}`
    row.packet.review_cycle_id = `rc-${key}`
    row.packet.packet_version = `pkt-${key}`
    row.packet.recommendation.eligible = false
    row.verdict!.card_key = key
    row.verdict!.review_cycle_id = `rc-${key}`
    row.verdict!.packet_version = `pkt-${key}`
    row.verdict!.recommendation.eligible = false
    row.verdict!.placement = { place: 'individual', doubt: null }
    store.saveVerdict(key, row.verdict!)
  }
}

async function startRealServer({
  bulkKeys = [],
  singleKeys = ['DEMO-202'],
}: { bulkKeys?: string[]; singleKeys?: string[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-tap-kept-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const bulk = makeBulkPackets(bulkKeys)
  const singlePackets = singleKeys.map(key => {
    const p = structuredClone(fixture.cards[1]!.packet)
    p.card_key = key
    p.card_title = `Single card ${key}`
    p.review_cycle_id = `rc-${key}`
    p.packet_version = `pkt-${key}`
    p.recommendation.eligible = false
    return p
  })
  const packets = [...bulk.map(b => b.packet), ...singlePackets]
  seedBulkAndSingle(store, bulk, singleKeys)
  const source = new IsolatedSource(root, store, packets)
  const other = new IsolatedSource(join(root, 'control'), live, packets)
  const api = new TinsnipsApi(
    {
      kind: 'live',
      label: null,
      jiraTarget: other.jiraTarget,
      listReviewCards: () => other.listReviewCards(),
      readPacket: target => other.readPacket(target),
    },
    source,
    live,
    root,
    store,
  )
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const realFetch = globalThis.fetch
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = []
  let interceptor: ((path: string, init: RequestInit, pass: () => Promise<Response>) => Promise<Response>) | null = null

  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url
    const bodyText = typeof init.body === 'string' ? init.body : undefined
    let parsedBody: Record<string, unknown> | undefined
    if (bodyText) {
      try { parsedBody = JSON.parse(bodyText) as Record<string, unknown> } catch { /* ignore */ }
    }
    calls.push({ path, method: init.method ?? 'GET', ...(parsedBody ? { body: parsedBody } : {}) })
    const pass = () => realFetch(new URL(path, base), {
      ...init,
      // Node fetch rejects jsdom AbortSignal instances across realms.
      signal: undefined,
      headers: { ...(init.headers as Record<string, string> | undefined), 'Tailscale-User-Login': 'demo' },
    })
    if (interceptor) return interceptor(path, init, pass)
    return pass()
  })

  const close = async () => {
    server.closeAllConnections()
    server.close()
    store.close()
    live.close()
    await rm(root, { recursive: true, force: true })
  }

  return {
    source,
    packets,
    store,
    calls,
    setInterceptor(fn: typeof interceptor) { interceptor = fn },
    close,
  }
}

async function openSingleCardAndTapAccept(cardKey: string, client = new LiveTinSnipsClient('isolated')) {
  const view = render(<TinSnipsApp client={client} />)
  const singleTab = await screen.findByRole('button', { name: /^Individual\b/i })
  fireEvent.click(singleTab)
  const cardBtn = await screen.findByRole('button', { name: new RegExp(cardKey) })
  fireEvent.click(cardBtn)
  const acceptBtn = await screen.findByRole('button', { name: 'Accept card' })
  fireEvent.click(acceptBtn)
  return { view, client }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function blockPageWrite(srv: Awaited<ReturnType<typeof startRealServer>>, endpoint: '/selection' | '/approve') {
  const client = new LiveTinSnipsClient('isolated')
  const approve = vi.spyOn(client, 'approve')
  const blocked = deferred<Response>()
  const started = deferred<void>()
  srv.setInterceptor(async (path, _init, pass) => {
    if (!path.endsWith(endpoint)) return pass()
    started.resolve()
    return blocked.promise
  })
  const closePage = async (view: ReturnType<typeof render>) => {
    await started.promise
    expect(srv.source.writes).toEqual([])
    view.unmount()
    blocked.reject(new Error('Page closed'))
    await expect(approve.mock.results[0]!.value).rejects.toThrow('Page closed')
    sessionStorage.clear()
    srv.setInterceptor(null)
    const offset = srv.calls.length
    const intent = approve.mock.calls[0]![2]
    return () => {
      const replay = srv.calls.slice(offset)
      const selection = replay.find(c => c.path.endsWith('/selection'))?.body
      expect(selection?.operation_id).toBe(intent.selectionOperationId)
      expect(selection).toEqual(srv.calls.find(c => c.path.endsWith('/selection'))?.body)
      expect(replay.find(c => c.path.endsWith('/approve'))?.body?.operation_id).toBe(intent.approveOperationId)
    }
  }
  return { client, closePage }
}

describe('TinSnips review Accept tap persistence (real server)', () => {
  it('completes once with the same IDs when closed after selection and before approve', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const { client, closePage } = blockPageWrite(srv, '/approve')
      const { view } = await openSingleCardAndTapAccept('DEMO-202', client)
      const checkReplay = await closePage(view)

      render(<StrictMode><TinSnipsApp client={new LiveTinSnipsClient('isolated')} /></StrictMode>)

      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']), { timeout: 5000 })
      checkReplay()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('completes once when closed before the selection answer arrives', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const { client, closePage } = blockPageWrite(srv, '/selection')
      const { view } = await openSingleCardAndTapAccept('DEMO-202', client)
      const checkReplay = await closePage(view)

      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']), { timeout: 5000 })
      checkReplay()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('does not send a second accept when closed after approve was sent, and shows as accepted', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const approveSent = deferred<void>()
      const holdResponse = deferred<void>()
      srv.setInterceptor(async (path, _init, pass) => {
        const res = await pass()
        if (path.endsWith('/approve')) {
          approveSent.resolve()
          await holdResponse.promise
        }
        return res
      })

      const { view } = await openSingleCardAndTapAccept('DEMO-202')
      await approveSent.promise
      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']))
      view.unmount()
      sessionStorage.clear()
      holdResponse.resolve()
      srv.setInterceptor(null)

      const approveCountBefore = srv.calls.filter(c => c.path.endsWith('/approve')).length
      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(screen.getByText((_, node) => node?.id === 'summary' && /1 of \d+ accepted/.test(node.textContent ?? ''))).toBeVisible(), { timeout: 5000 })
      expect(srv.calls.filter(c => c.path.endsWith('/approve'))).toHaveLength(approveCountBefore)
      expect(srv.source.writes).toEqual(['DEMO-202'])
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('keeps different offline accepts from two tabs before storage events arrive', async () => {
    const keys = ['DEMO-202', 'DEMO-203']
    const srv = await startRealServer({ singleKeys: keys })
    try {
      const buttons = []
      for (const key of keys) {
        const view = render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
        const tab = within(view.container)
        fireEvent.click(await tab.findByRole('button', { name: /^Individual\b/i }))
        fireEvent.click(await tab.findByRole('button', { name: new RegExp(key) }))
        buttons.push(await tab.findByRole('button', { name: 'Accept card' }))
      }
      onlineState = false
      for (const button of buttons) fireEvent.click(button)
      cleanup()
      sessionStorage.clear()
      const stored = JSON.parse(localStorage.getItem('tinsnips.pendingDecisions.sample') ?? '[]')
      expect(stored.map((entry: { cardId: string }) => entry.cardId).sort()).toEqual(keys)
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('executes exactly one accept on the server when two tabs are open at once', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const holdSel = deferred<Response>()
      let pendingSelPass: (() => Promise<Response>) | null = null
      srv.setInterceptor(async (path, _init, pass) => {
        if (path.endsWith('/selection') && !pendingSelPass) {
          pendingSelPass = pass
          return holdSel.promise
        }
        return pass()
      })

      await openSingleCardAndTapAccept('DEMO-202')
      await waitFor(() => expect(pendingSelPass).not.toBeNull())

      // Open a second page while the first page's selection is still in flight.
      srv.setInterceptor(null)
      const second = render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      holdSel.resolve(await pendingSelPass!())

      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']), { timeout: 5000 })
      await waitFor(() => expect(srv.calls.filter(c => c.path.endsWith('/approve')).length).toBeGreaterThanOrEqual(2), { timeout: 5000 })
      await waitFor(() => expect(localStorage.getItem('tinsnips.pendingDecisions.sample')).toBeNull(), { timeout: 5000 })
      second.unmount()
      expect(srv.source.writes).toHaveLength(1)
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('keeps an offline tap across reload, shows waiting text, and sends on online', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const view1 = render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual\b/i }))
      fireEvent.click(await screen.findByRole('button', { name: /DEMO-202/ }))
      const acceptBtn = await screen.findByRole('button', { name: 'Accept card' })

      onlineState = false
      fireEvent.click(acceptBtn)
      await waitFor(() => expect(screen.getAllByText(/Not sent yet\. It goes out when you are online\./i).length).toBeGreaterThan(0))
      expect(srv.calls.some(c => c.path.endsWith('/selection') || c.path.endsWith('/approve'))).toBe(false)

      view1.unmount()
      sessionStorage.clear()

      // Reopen offline.
      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(screen.getAllByText(/Not sent yet\. It goes out when you are online\./i).length).toBeGreaterThan(0))
      expect(document.body.textContent).not.toMatch(/Nothing was changed/i)
      expect(srv.source.writes).toEqual([])

      // Network returns.
      onlineState = true
      fireEvent(window, new Event('online'))
      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']), { timeout: 5000 })
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('does not claim nothing was changed when reopened offline after a request may have been sent', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const { client, closePage } = blockPageWrite(srv, '/selection')
      const { view } = await openSingleCardAndTapAccept('DEMO-202', client)
      const checkReplay = await closePage(view)

      onlineState = false
      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(screen.getAllByText(/No connection\. Still checking what was done\./i).length).toBeGreaterThan(0))
      expect(document.body.textContent).not.toMatch(/Nothing was changed/i)

      onlineState = true
      fireEvent(window, new Event('online'))
      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']), { timeout: 5000 })
      checkReplay()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('settles a failed sibling before retrying the second uncertain card', async () => {
    const keys = ['DEMO-241', 'DEMO-242']
    const srv = await startRealServer({ bulkKeys: keys, singleKeys: [] })
    try {
      const client = new LiveTinSnipsClient('isolated')
      expect((await client.loadQueue(undefined, true)).counts.waiting).toBe(keys.length)
      const receipt = (id: string, result: 'failed' | 'uncertain' | 'accepted') =>
        ({ id, result, title: id, destination: 'Done', reason: null, receipt: null })
      const approve = vi.spyOn(client, 'approve')
        .mockResolvedValueOnce([receipt('DEMO-241', 'failed'), receipt('DEMO-242', 'uncertain')])
        .mockResolvedValueOnce([receipt('DEMO-242', 'accepted')])
      vi.spyOn(client, 'followOperation').mockResolvedValueOnce(keys.map(id => receipt(id, 'failed')))
      render(<TinSnipsApp client={client} />)
      fireEvent.click(await screen.findByRole('button', { name: /Accept 2 cards/i }))
      const buttons = await screen.findAllByRole('button', { name: 'Try again' })
      fireEvent.click(buttons[1]!)
      await waitFor(() => expect(approve).toHaveBeenCalledTimes(2))
      expect(approve.mock.calls[1]![0].map(item => item.id)).toEqual(['DEMO-242'])
      await waitFor(() => expect(JSON.parse(localStorage.getItem('tinsnips.pendingDecisions.sample') ?? '[]'))
        .toMatchObject([{ cardId: 'DEMO-241', state: 'failed' }]))
      expect(screen.queryByText(/Saving \d+ cards?/)).toBeNull()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('handles a group of five offline then online, and with one of the five refused', async () => {
    const groupKeys = ['DEMO-241', 'DEMO-242', 'DEMO-243', 'DEMO-244', 'DEMO-245']
    const srv = await startRealServer({ bulkKeys: groupKeys, singleKeys: [] })
    try {
      const view1 = render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      const acceptGroupBtn = await screen.findByRole('button', { name: /Accept 5 cards/i })

      onlineState = false
      fireEvent.click(acceptGroupBtn)
      await waitFor(() => expect(screen.getAllByText(/Not sent yet\. It goes out when you are online\./i).length).toBeGreaterThan(0))

      view1.unmount()
      sessionStorage.clear()

      // One of the five changes on the server while offline.
      srv.packets.find(p => p.card_key === 'DEMO-243')!.packet_version += '-edited'

      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(screen.getAllByText(/Not sent yet\. It goes out when you are online\./i).length).toBeGreaterThan(0))

      onlineState = true
      fireEvent(window, new Event('online'))
      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-241', 'DEMO-242', 'DEMO-244', 'DEMO-245']), { timeout: 5000 })
      await waitFor(() => expect(screen.getByText('DEMO-243')).toBeVisible())
      expect(screen.getByRole('button', { name: 'Look again' })).toBeVisible()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('completes a group of five once when closed after selection and before approve', async () => {
    const groupKeys = ['DEMO-241', 'DEMO-242', 'DEMO-243', 'DEMO-244', 'DEMO-245']
    const srv = await startRealServer({ bulkKeys: groupKeys, singleKeys: [] })
    try {
      const { client, closePage } = blockPageWrite(srv, '/approve')
      const view = render(<TinSnipsApp client={client} />)
      fireEvent.click(await screen.findByRole('button', { name: /Accept 5 cards/i }))
      const checkReplay = await closePage(view)

      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(srv.source.writes).toEqual(groupKeys), { timeout: 5000 })
      checkReplay()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('shows a refused card by name after reopening without auto-resending, and clears when acted on', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const view1 = render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual\b/i }))
      fireEvent.click(await screen.findByRole('button', { name: /DEMO-202/ }))
      const acceptBtn = await screen.findByRole('button', { name: 'Accept card' })

      // Card changes before Accept is tapped, so server refuses with 409.
      srv.packets.find(p => p.card_key === 'DEMO-202')!.packet_version += '-changed'
      fireEvent.click(acceptBtn)

      await waitFor(() => expect(screen.getByRole('button', { name: 'Look again' })).toBeVisible(), { timeout: 5000 })
      expect(srv.source.writes).toEqual([])
      view1.unmount()
      sessionStorage.clear()

      const selCount = srv.calls.filter(c => c.path.endsWith('/selection')).length
      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      await waitFor(() => expect(screen.getByText('Single card DEMO-202')).toBeVisible())
      expect(screen.getByRole('button', { name: 'Look again' })).toBeVisible()
      expect(screen.getByText(/changed|Review it again/i)).toBeVisible()
      // Not sent again automatically on reopen or online.
      fireEvent(window, new Event('online'))
      await new Promise(r => setTimeout(r, 30))
      expect(srv.calls.filter(c => c.path.endsWith('/selection'))).toHaveLength(selCount)

      // Clicking Look again loads the refreshed card and clears the refusal line.
      srv.store.saveVerdict('DEMO-202', {
        ...fixture.cards[1]!.verdict!,
        card_key: 'DEMO-202',
        review_cycle_id: 'rc-DEMO-202',
        packet_version: 'pkt-DEMO-202-changed',
        recommendation: { ...fixture.cards[1]!.verdict!.recommendation, eligible: false },
        placement: { place: 'individual', doubt: null },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Look again' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Accept card' })).toBeVisible(), { timeout: 5000 })
      expect(localStorage.getItem('tinsnips.pendingDecisions.sample')).toBeNull()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'OWNER_AUTH_REQUIRED'],
  ])('keeps open Accept taps named by card key on %i %s identity refusal without looping', async (status, code) => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      let rejectAuth = false
      srv.setInterceptor(async (path, _init, pass) => {
        if (rejectAuth && (path.includes('/selection') || path.includes('/queue') || path.includes('/operation/'))) {
          return new Response(JSON.stringify({ error: { code, message: 'Sign in again.' } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return pass()
      })

      const client = new LiveTinSnipsClient('isolated')
      const view1 = render(<TinSnipsApp client={client} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual\b/i }))
      fireEvent.click(await screen.findByRole('button', { name: /DEMO-202/ }))
      const acceptBtn = await screen.findByRole('button', { name: 'Accept card' })

      sessionStorage.setItem('tinsnips.acceptedToday.sample', JSON.stringify({ day: '2026-12-28', keys: ['OTHER-1'], total: 1, goneIds: [] }))
      rejectAuth = true
      fireEvent.click(acceptBtn)

      await waitFor(() => expect(screen.getByText('DEMO-202')).toBeVisible())
      expect(screen.getByText('The result is not known yet.')).toBeVisible()
      expect(screen.queryByText('Single card DEMO-202')).toBeNull()
      expect(sessionStorage.getItem('tinsnips.acceptedToday.sample')).toBeNull()
      expect(localStorage.getItem('tinsnips.pendingDecisions.sample')).toContain('DEMO-202')

      // online event must NOT loop while auth is refused.
      const follow = vi.spyOn(client, 'followOperation')
      const load = vi.spyOn(client, 'loadQueue')
      fireEvent(window, new Event('online'))
      expect(follow).not.toHaveBeenCalled()
      expect(load).not.toHaveBeenCalled()

      // Becoming visible again retries once identity returns.
      rejectAuth = false
      visibilityState = 'hidden'
      fireEvent(document, new Event('visibilitychange'))
      visibilityState = 'visible'
      fireEvent(document, new Event('visibilitychange'))

      await waitFor(() => expect(srv.source.writes).toEqual(['DEMO-202']), { timeout: 5000 })
      view1.unmount()
    } finally {
      await srv.close()
    }
  }, 15_000)

  it('shows today’s storage-refused warning when localStorage throws', async () => {
    const srv = await startRealServer({ singleKeys: ['DEMO-202'] })
    try {
      const holdApprove = deferred<Response>()
      srv.setInterceptor(async (path, _init, pass) => {
        if (path.endsWith('/approve')) return holdApprove.promise
        return pass()
      })

      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual\b/i }))
      fireEvent.click(await screen.findByRole('button', { name: /DEMO-202/ }))
      const acceptBtn = await screen.findByRole('button', { name: 'Accept card' })

      const origSetItem = Storage.prototype.setItem
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (this === localStorage) throw new Error('QuotaExceededError')
        return origSetItem.call(this, k, v)
      })

      fireEvent.click(acceptBtn)
      await waitFor(() => expect(screen.getByText(/Keep this page open until this is saved\./)).toBeVisible())
      holdApprove.resolve(new Response(JSON.stringify({ ok: true, data: { operation_id: 'x', kind: 'approve', selection_id: null, approved_by: 'demo', recommended_by: 'Inspector', recorded_at: '2026-12-24T00:00:00Z', reconciled: true, live_write: false, approval: null, skip: null, review: null, items: [{ card_key: 'DEMO-202', card_title: 'Single card DEMO-202', question: null, approval_text: null, result: 'accepted', reason: null, receipt: 'done', destination: 'Done', read_back_at: '2026-12-24T00:00:00Z' }] } }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    } finally {
      await srv.close()
    }
  }, 15_000)
})

describe('optional Snip feedback', () => {
  const button = (name: string) => screen.getByRole('button', { name })
  const records = (store: TinsnipsStore) => store.db.prepare('SELECT * FROM snip_feedback_events ORDER BY seq').all()
  async function openCard(key: string) {
    const view = render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(key) }))
    await screen.findByRole('button', { name: 'Thumbs down' })
    return view
  }

  it('keeps revisions, dismisses without deleting, and restores a written review after reload', async () => {
    const srv = await startRealServer()
    try {
      const first = await openCard('DEMO-202')
      fireEvent.click(button('Thumbs up'))
      await waitFor(() => expect(records(srv.store)).toMatchObject([
        { actor: 'owner', kind: 'rating', subject_type: 'summary', payload: '{"value":"up"}' },
      ]))
      fireEvent.click(button('Thumbs down'))
      expect(screen.queryByText(/Poor visuals|Poor narration/)).toBeNull()
      fireEvent.click(button('Too much jargon'))
      fireEvent.click(button('Too long'))
      fireEvent.click(button('Too much jargon'))
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Show the result first.' } })
      fireEvent.click(button('Dismiss'))
      expect(screen.queryByRole('textbox')).toBeNull()
      await waitFor(() => expect(records(srv.store)).toHaveLength(6))
      first.unmount()
      await openCard('DEMO-202')
      await waitFor(() => expect(button('Thumbs down')).toHaveAttribute('aria-pressed', 'true'))
      fireEvent.click(button('Thumbs down'))
      expect(screen.getByRole('textbox')).toHaveValue('Show the result first.')
      expect(button('Too long')).toHaveAttribute('aria-pressed', 'true')
      expect(button('Too much jargon')).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(button('Too long'))
      fireEvent.click(button('Thumbs down'))
      await waitFor(() => expect(records(srv.store).slice(-2)).toMatchObject([
        { kind: 'categories', payload: '{"ids":[],"taxonomy":1}' },
        { kind: 'rating', payload: '{"value":null}' },
      ]))
      expect(new Set(records(srv.store).map(row => row.feedback_id)).size).toBe(1)
      expect(srv.source.writes).toEqual([])
    } finally { await srv.close() }
  }, 15000)

  it('keeps group members separate from ticks and accepts the selection in one tap', async () => {
    const keys = ['DEMO-241', 'DEMO-242', 'DEMO-243']
    const srv = await startRealServer({ bulkKeys: keys, singleKeys: [] })
    try {
      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      const ticks = await screen.findAllByRole('checkbox')
      fireEvent.click(ticks[2]!)
      fireEvent.click(button('Thumbs up'))
      expect(ticks[2]).toHaveAttribute('aria-checked', 'false')
      fireEvent.click(button('Accept 2 cards'))
      await waitFor(() => expect(srv.source.writes).toEqual(keys.slice(0, 2)))
      const rows = records(srv.store)
      expect(rows).toMatchObject([
        { subject_type: 'group', card_key: null, kind: 'group_snapshot' },
        { subject_type: 'group', card_key: null, kind: 'rating' },
      ])
      expect(JSON.parse(String(rows[0]!.payload))).toEqual({
        topic: 'Checkout', members: keys.map(card_key => ({ card_key, snipVersionId: expect.stringMatching(/^[a-f0-9]{64}$/) })),
      })
    } finally { await srv.close() }
  }, 15000)

  it('rates one written summary separately without changing the bulk selection', async () => {
    const srv = await startRealServer({ bulkKeys: ['DEMO-241', 'DEMO-242'], singleKeys: [] })
    try {
      render(<TinSnipsApp client={new LiveTinSnipsClient('isolated')} />)
      const ticks = await screen.findAllByRole('checkbox')
      fireEvent.click(ticks[0]!)
      fireEvent.click(button('Thumbs up'))
      fireEvent.click(button('Rate summary DEMO-242'))
      const single = screen.getByRole('group', { name: 'Was this a good Snip?' })
      fireEvent.click(within(single).getByRole('button', { name: 'Thumbs down' }))
      fireEvent.click(button('Too long'))
      fireEvent.click(button('Dismiss'))
      expect(ticks[0]).toHaveAttribute('aria-checked', 'false')
      expect(ticks[1]).toHaveAttribute('aria-checked', 'true')
      await waitFor(() => expect(records(srv.store)).toMatchObject([
        { subject_type: 'group', kind: 'group_snapshot' },
        { subject_type: 'group', kind: 'rating', payload: '{"value":"up"}' },
        { subject_type: 'summary', card_key: 'DEMO-242', kind: 'rating', payload: '{"value":"down"}' },
        { subject_type: 'summary', card_key: 'DEMO-242', kind: 'categories' },
      ]))
      const rows = records(srv.store)
      expect(JSON.parse(String(rows[0]!.payload)).members[1].snipVersionId).toBe(rows[2]!.subject_id)
      expect(srv.source.writes).toEqual([])
    } finally { await srv.close() }
  }, 15000)

  it.each([false, true])('advances before feedback settles and keeps the draft on its original card (remake %s)', async remake => {
    const srv = await startRealServer({ singleKeys: ['DEMO-201', 'DEMO-202'] })
    const release = deferred<void>()
    try {
      srv.setInterceptor(async (path, init, pass) => {
        if (path.endsWith('/feedback') && JSON.parse(String(init.body)).events.length) await release.promise
        return pass()
      })
      await openCard('DEMO-201')
      fireEvent.click(button('Thumbs down'))
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Compare both screens' } })
      if (remake) fireEvent.click(button('Remake Snip'))
      const accept = button('Accept card')
      const start = performance.now()
      fireEvent.click(accept)
      await screen.findByRole('heading', { name: /DEMO-202/ })
      console.info('Next card (ms)', { remake, elapsed: performance.now() - start })
      expect(button('Thumbs down')).toHaveAttribute('aria-pressed', 'false')
      expect(records(srv.store)).toHaveLength(0)
      release.resolve()
      await waitFor(() => expect(records(srv.store)).toMatchObject([
        { card_key: 'DEMO-201', kind: 'rating' },
        { card_key: 'DEMO-201', kind: 'text', payload: '{"text":"Compare both screens"}' },
        ...(remake ? [{ card_key: 'DEMO-201', kind: 'remake' }] : []),
      ]))
      expect(button('Thumbs down')).toHaveAttribute('aria-pressed', 'false')
    } finally { release.resolve(); await srv.close() }
  }, 15000)

  it('replays a lost acknowledgement from local storage without a second vote', async () => {
    const srv = await startRealServer()
    try {
      const first = await openCard('DEMO-202')
      let offline = true
      srv.setInterceptor(async (path, init, pass) => {
        if (offline && path.endsWith('/feedback') && JSON.parse(String(init.body)).events.length) {
          if (!records(srv.store).length) await pass()
          throw new TypeError('Offline')
        }
        return pass()
      })
      fireEvent.click(button('Thumbs up'))
      await screen.findByText('Error')
      first.unmount()
      const key = Object.keys(localStorage).find(key => key.startsWith('tinsnips.feedback.'))!
      expect(key).toBeTruthy()
      await openCard('DEMO-202')
      offline = false
      fireEvent(window, new Event('online'))
      await waitFor(() => expect(localStorage.getItem(key)).toBeNull())
      expect(records(srv.store)).toHaveLength(1)
      expect(button('Thumbs up')).toHaveAttribute('aria-pressed', 'true')
    } finally { await srv.close() }
  }, 15000)
})
