import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsCardOkSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { INSPECTOR_VERDICT_SCHEMA } from '../../inspector/reviewer/types'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { MemoryCardSource } from '../source'
import { TinsnipsStore } from '../store'
import { refreshSavedResults } from '../savedResults'
import { seedAutomaticResult } from './liveApi'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []
const ownerHeaders = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function startLive(root: string, source: IsolatedSource | MemoryCardSource, store: TinsnipsStore, isolated: TinsnipsStore) {
  const live = source instanceof IsolatedSource
    ? {
      kind: 'live' as const, label: null, jiraTarget: source.jiraTarget,
      listReviewCards: () => source.listReviewCards(), readPacket: (target: { key: string; id: string; title: string }) => source.readPacket(target),
      readHold: (target: { key: string; id: string; title: string }) => source.readHold(target),
      readFacts: (target: { key: string; id: string; title: string }) => source.readFacts(target),
    }
    : source
  const other = new IsolatedSource(join(root, 'other'), isolated, structuredClone(fixture.cards.map(row => row.packet)))
  const api = new TinsnipsApi(live, other, store, root, isolated, undefined, { intake: { reviewsEnabled: false } })
  const server = createServer((req, res) => void api.handle(req, res))
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown, headers: Record<string, string> = ownerHeaders) =>
    fetch(base + route, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers })
  return { api, call }
}

it('reads saved results at start and when the log changes, and ignores a missing folder', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-saved-'))
  roots.push(root)
  const store = new TinsnipsStore(join(root, 'live.sqlite'))
  stores.push(store)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: false, results: join(root, 'missing-results') },
  }))
  expect(await refreshSavedResults(store, root)).toBe(false)

  const packet = fixture.cards.find(row => row.packet.card_key === 'DEMO-202')!.packet
  const folder = join(root, 'saved')
  await mkdir(join(folder, 'cards'), { recursive: true })
  const verdict = {
    schema: INSPECTOR_VERDICT_SCHEMA, card_key: 'DEMO-202', review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version, logged_at: packet.assembled_at,
    recommendation: packet.recommendation, findings: packet.findings,
    proposed_verb: 'Accept Final', proposed_next_status: 'Done', short_reason: 'Sample proof.',
    exact_consequence: 'Done.', proof_links: [], falsifying_tests: [], effort_saved_estimate: 'None',
    exception_record: { needed: false, key_question: null, proposed_next_action: null },
    model: 'sample', sandbox: 'read-only',
    owner_note: { asked_for: 'Keep the sample export easy to finish.', got: 'The sample export stays idempotent.',
      not_perfect: null, question: 'Accept this?', more: 'Inspector recorded the sample proof for this card.' },
  }
  await writeFile(join(folder, 'cards', 'DEMO-202.json'), JSON.stringify({
    card: { id: '202', key: 'DEMO-202', name: packet.card_title, status: 'Ready for Review', updated_at: packet.assembled_at,
      description: 'AC-01: Keep sample export jobs idempotent' },
    comments: [], attachments: [],
    implementation_contract: { outcome: 'available', manifest: { version: '1', hash: 'contract' } },
  }))
  await writeFile(join(folder, 'results.jsonl'), JSON.stringify({
    ...verdict, verdict, build_revision: packet.build.revision, review_cycle_id: packet.review_cycle_id,
  }) + '\n')
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: false, results: folder },
  }))
  expect(await refreshSavedResults(store, root)).toBe(true)
  expect(store.latestVerdict('DEMO-202')?.owner_note).toMatchObject({ asked_for: 'Keep the sample export easy to finish.' })
  expect(await refreshSavedResults(store, root)).toBe(false)
})

it('serves a matching prepared clip with ranges and skips clip generation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-prepared-'))
  roots.push(root)
  const packet = fixture.cards.find(row => row.packet.card_key === 'DEMO-202')!.packet
  const verdict = fixture.cards.find(row => row.packet.card_key === 'DEMO-202')!.verdict!
  const store = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(store, isolated)
  seedAutomaticResult(store, packet, verdict)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) }, tinsnips: { liveActions: false, intake: true },
  }))
  await mkdir(join(root, 'prepared-clips'))
  await writeFile(join(root, 'prepared-clips', 'DEMO-202.json'), JSON.stringify({
    result_at: verdict.logged_at, video: 'clip.mp4', captions: 'clip.vtt', poster: 'clip.jpg', title: 'Sample clip title',
  }))
  await writeFile(join(root, 'prepared-clips', 'clip.mp4'), '0123456789')
  await writeFile(join(root, 'prepared-clips', 'clip.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nSample clip.\n\n2\n00:00:35.000 --> 00:00:40.250\n123\n')
  await writeFile(join(root, 'prepared-clips', 'clip.jpg'), 'jpeg-bytes')
  await writeFile(join(root, 'prepared-clips', 'DEMO-202-bad.json'), JSON.stringify({
    result_at: verdict.logged_at, video: '../clip.mp4', captions: 'clip.vtt',
  }))
  const source = new MemoryCardSource('live', [packet])
  const { api, call } = await startLive(root, source, store, isolated)
  const card = tinsnipsCardOkSchema.parse(await (await call('card/DEMO-202')).json()).data
  expect(card.chapters[0]).toMatchObject({
    chapter_id: 'prepared', media_url: '/api/tinsnips/media/DEMO-202/prepared',
    poster_url: '/api/tinsnips/media/DEMO-202/prepared-poster',
  })
  expect(card.chapters[0]!.captions[0]?.text).toBe('Sample clip.')
  expect(card.prepared_title).toBe('Sample clip title')
  const queue = tinsnipsQueueOkSchema.parse(await (await call('queue?wait=1')).json()).data
  expect(queue.cards.find(row => row.card_key === 'DEMO-202')?.prepared_title).toBe('Sample clip title')
  expect(card.chapters[0]).toMatchObject({ duration_s: 40.25, end_s: 40.25, voice_available: false })
  expect(card.chapters[0]!.captions[1]).toEqual({ start_s: 35, end_s: 40.25, text: '123' })
  const part = await call('media/DEMO-202/prepared', undefined, { ...ownerHeaders, Range: 'bytes=2-4' })
  expect(part.status).toBe(206)
  expect(await part.text()).toBe('234')
  const captions = await call('media/DEMO-202/prepared-captions')
  expect(await captions.text()).toContain('Sample clip.')
  const reads = { packet: 0, list: 0 }
  const readPacket = source.readPacket.bind(source)
  const listReviewCards = source.listReviewCards.bind(source)
  source.readPacket = async target => { reads.packet++; return readPacket(target) }
  source.listReviewCards = async () => { reads.list++; return listReviewCards() }
  const poster = await call('media/DEMO-202/prepared-poster', undefined, { ...ownerHeaders, Range: 'bytes=0-3' })
  expect(reads).toEqual({ packet: 0, list: 0 })
  expect(poster.status).toBe(206)
  expect(poster.headers.get('content-type')).toMatch(/image\/jpeg/)
  expect(await poster.text()).toBe('jpeg')

  expect(card.chapters[0]!.narration_cues).toEqual([])
  const remake = async (revision: string, text?: string) => {
    const captions = revision + '.vtt'
    if (text) await writeFile(join(root, 'prepared-clips', captions), 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n' + text)
    await writeFile(join(root, 'prepared-clips', 'DEMO-202.json'), JSON.stringify({
      result_at: verdict.logged_at, video: 'clip.mp4', captions, clean_media: true, media_revision: revision,
    }))
    return tinsnipsCardOkSchema.parse(await (await call('card/DEMO-202?wait=1')).json()).data.chapters[0]
  }
  expect(await remake('first', 'First take')).toMatchObject({
    media_url: '/api/tinsnips/media/DEMO-202/prepared?revision=first', narration_text: 'First take',
  })
  expect(await remake('second', 'New take')).toMatchObject({
    media_revision: 'second', narration_cues: [{ start_s: 0, end_s: 2, text: 'New take' }],
  })
  expect((await call('media/DEMO-202/prepared?revision=first')).status).toBe(404)
  expect(await remake('missing')).toMatchObject({ narration_cues: [], captions: [] })
  expect((await call('media/DEMO-202/prepared?revision=missing')).status).toBe(200)

  let opened = 0
  source.openMedia = async () => {
    opened++
    return { status: 200, headers: {}, body: Buffer.from('x'), closedReason: null }
  }
  await api.clips.request('DEMO-202', packet)
  expect(opened).toBe(0)
  source.replace([{ ...packet, packet_version: 'changed' }])
  const stale = tinsnipsCardOkSchema.parse(await (await call('card/DEMO-202?wait=1')).json()).data
  expect(stale).toMatchObject({ verdict_currency: 'missing', destination: null, eligible: false, owner_note: null, chapters: [] })
  source.replace([{ ...packet, card_key: 'DEMO-203', card_title: 'Hold sample checkout until production verification' }])
  await call('queue?wait=1')
  for (const file of ['prepared', 'prepared-poster', 'prepared-captions'])
    expect((await call('media/DEMO-202/' + file)).status).toBe(404)
  source.replace([packet])
})

it('accepts, sends back and skips isolated cards, keeps the reason, and restores a later skip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-wayback-'))
  roots.push(root)
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(live, isolated)
  const packets = structuredClone(fixture.cards.filter(row => ['DEMO-201', 'DEMO-202', 'DEMO-203'].includes(row.packet.card_key)).map(row => row.packet))
  const source = new IsolatedSource(root, isolated, packets)
  for (const row of fixture.cards) if (row.verdict && packets.some(packet => packet.card_key === row.packet.card_key))
    isolated.saveVerdict(row.packet.card_key, row.verdict)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) }, tinsnips: { liveActions: false },
  }))
  const other = new IsolatedSource(join(root, 'control'), live, structuredClone(packets))
  const api = new TinsnipsApi({
    kind: 'live', label: null, jiraTarget: other.jiraTarget,
    listReviewCards: () => other.listReviewCards(), readPacket: target => other.readPacket(target),
  }, source, live, root, isolated)
  const server = createServer((req, res) => void api.handle(req, res))
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown) => (await fetch(base + route, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers: ownerHeaders,
  })).json()

  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated')).data
  const card = queue.cards.find(row => row.card_key === 'DEMO-202')!
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', {
    operation_id: 'sel-double', scope: 'isolated', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: card.card_key, packet_version: card.packet_version, verdict_at: card.verdict_at, question: card.owner_question }],
    filter: null,
  })).data
  const first = call('approve', { operation_id: 'apr-double', selection_id: selection.selection_id, confirmed: true })
  const second = call('approve', { operation_id: 'apr-double', selection_id: selection.selection_id, confirmed: true })
  const [one, two] = await Promise.all([first, second])
  expect(tinsnipsOperationOkSchema.parse(one).data.items[0]?.result).toBe('accepted')
  expect(tinsnipsOperationOkSchema.parse(two).data.items[0]?.result).toBe('accepted')
  expect(source.writes).toEqual(['DEMO-202'])
  expect(tinsnipsOperationOkSchema.parse(one).data.items[0]?.receipt).toContain('moved to Done in Jira')

  const send = packets.find(row => row.card_key === 'DEMO-201')!
  const reason = '  Keep the third sample row fully visible.  '
  const sent = tinsnipsOperationOkSchema.parse(await call('skip', {
    operation_id: 'skip-words', scope: 'isolated', card_key: 'DEMO-201', review_cycle_id: send.review_cycle_id,
    text_version: send.card_title, verdict_at: queue.cards[0]!.verdict_at, result_version: queue.cards.find(row => row.card_key === 'DEMO-201')!.result_version,
    packet_version: send.packet_version, path: 'request_changes', reason,
  })).data
  expect(sent.skip?.reason).toBe(reason)
  expect(JSON.stringify((source as unknown as { notes: Map<string, unknown> }).notes.get('DEMO-201'))).toContain(reason)
  expect(sent.skip?.receipt).toContain('moved to Queued in Jira')

  const laterCard = packets.find(row => row.card_key === 'DEMO-203')!
  const later = tinsnipsOperationOkSchema.parse(await call('skip', {
    operation_id: 'skip-later', scope: 'isolated', card_key: 'DEMO-203', review_cycle_id: laterCard.review_cycle_id,
    packet_version: laterCard.packet_version, path: 'later',
  })).data
  expect(later.skip?.receipt).toContain('Show it again')
  expect(await call('restore-skip', { scope: 'isolated', card_key: 'DEMO-203', skip_id: 'skip-later' })).toMatchObject({ data: { restored: true } })
  const restored = tinsnipsCardOkSchema.parse(await call('card/DEMO-203?scope=isolated')).data
  expect(restored.skip_path).toBeNull()
})

it('shares a running import and retries the same log after failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-import-'))
  roots.push(root)
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  await writeFile(join(root, 'config.json'), JSON.stringify({ tinsnips: { results: root } }))
  await writeFile(join(root, 'results.jsonl'), '{')
  const refresh = () => refreshSavedResults(store, root)
  const results = await Promise.allSettled([refresh(), refresh()])
  expect(results.map(item => item.status)).toEqual(['rejected', 'rejected'])
  if (results[0]?.status === 'rejected' && results[1]?.status === 'rejected') expect(results[0].reason).toBe(results[1].reason)
  await expect(refresh()).rejects.toThrow(SyntaxError)
})
