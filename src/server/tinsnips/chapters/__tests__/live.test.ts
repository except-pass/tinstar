import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reviewerVerdictRefSchema, type ReviewPacket } from '../../../../shared/reviewPacket'
import { tinsnipsCardOkSchema, type TinsnipsReviewAnswer } from '../../../../shared/tinsnipsApi'
import type { FfmpegExecutor } from '../../../inspector/producer'
import { TinsnipsApi } from '../../api'
import { Reviews } from '../../review'
import { MemoryCardSource } from '../../source'
import type { CardSource } from '../../source'
import { TinsnipsStore } from '../../store'
import { LiveClips } from '../live'
import type { Speak } from '../voice'
import { seedAutomaticResult } from '../../__tests__/liveApi'
import { demoMedia, demoPacket } from './demo'

let root: string
let store: TinsnipsStore
let packet: ReviewPacket
let opened: string[]
const target = { key: 'DEMO-1', id: 'demo-1', title: 'Lamp' }

const ffmpegExec: FfmpegExecutor = async args => {
  if (args.at(-2) === '-i') return { exitCode: 1, stderr: 'Duration: 00:02:00.00, start: 0\n  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080\n  Stream #0:1: Audio: aac, 48000 Hz, stereo, fltp' }
  writeFileSync(args.at(-1)!, '0123456789')
  return { exitCode: 0, stderr: '' }
}
const speak: Speak = async (text, path) => {
  writeFileSync(path, text)
  return text.split(' ').length * 0.4
}
const verdict = (question: string | null) => reviewerVerdictRefSchema.parse({
  packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id, logged_at: '2026-01-05T13:00:00Z',
  recommendation: { ...packet.recommendation, remaining_question: question },
  owner_note: { asked_for: 'Keep the lamp easy to dim.', got: 'The lamp dims as asked.', not_perfect: null,
    question: question ?? 'Accept this?', more: 'Inspector recorded the sample proof for this card.' },
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tinsnips-live-clips-'))
  mkdirSync(join(root, 'tinsnips'), { recursive: true })
  writeFileSync(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) }, tinsnips: { intake: true } }))
  writeFileSync(join(root, 'tinsnips', 'moments.json'), JSON.stringify({ 'DEMO-1': { 5001: [
    { at_s: 40, label: 'Menu', source: 'demo contract' }, { at_s: 60, label: 'Lamp', source: 'demo contract' },
  ] } }))
  store = new TinsnipsStore(join(root, 'live.sqlite'))
  packet = demoPacket()
  opened = []
})
afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

const source = (): CardSource => ({
  kind: 'live', label: null,
  listReviewCards: async () => ({ targets: [target], complete: true, expected: 1, reason: null }),
  readPacket: async () => packet,
  listMedia: async () => [demoMedia('5001', 'lamp.mp4')],
  openMedia: async (_target, id) => {
    opened.push(id)
    return { status: 200, headers: {}, body: Buffer.from('video'), closedReason: null }
  },
})

it('makes the clips after a verdict, keeps unchanged ones, and follows a new question', async () => {
  const clips = new LiveClips(source(), store, root, { speak, clipJobs: { ffmpegExec } })
  store.saveVerdict('DEMO-1', verdict('Is the short dimming acceptable?'))
  await Promise.all([clips.request('DEMO-1'), clips.request('DEMO-1')])
  const first = clips.service.chapters('DEMO-1', 'pkt-1', undefined, verdict(null).logged_at)
  expect(first.map(item => [item.title, item.original_start_s, item.current])).toEqual([['Menu', 40, true], ['Lamp', 60, true]])
  expect(first[0]!.captions.map(item => item.text)).toContain('Is the short dimming acceptable?')
  expect(opened).toEqual(['5001'])

  await clips.request('DEMO-1')
  expect(opened).toEqual(['5001'])
  store.saveVerdict('DEMO-1', { ...verdict('Should the lamp dim at all?'), logged_at: '2026-01-05T14:00:00Z' })
  expect(clips.service.madeFor('DEMO-1', 'pkt-1', '2026-01-05T14:00:00Z')).toBe(false)
  await clips.request('DEMO-1', packet)
  expect(clips.service.chapters('DEMO-1', 'pkt-1', undefined, '2026-01-05T14:00:00Z')[0]!.captions.map(item => item.text)).toContain('Should the lamp dim at all?')
})

it('serves the clips through the card answer and the media route', async () => {
  seedAutomaticResult(store, packet, verdict(null))
  await new LiveClips(source(), store, root, { speak, clipJobs: { ffmpegExec } }).request('DEMO-1')
  const api = new TinsnipsApi(source(), new MemoryCardSource('isolated', []), store, root, new TinsnipsStore(join(root, 'isolated.sqlite')), undefined, { intake: { reviewsEnabled: false } })
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const get = (path: string, headers = {}) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`,
    { headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', ...headers } })
  try {
    const card = tinsnipsCardOkSchema.parse(await (await get('/api/tinsnips/card/DEMO-1')).json()).data
    expect(card.chapters.map(item => item.title)).toEqual(['Menu', 'Lamp'])
    expect(card.chapters[0]).toMatchObject({ current: true, original_start_s: 40, original_end_s: 60, voice_available: true })
    expect(card.chapters[0]!.original_offset_s).toBeGreaterThan(0)
    expect(card.presentation!.chapters[0]!.blocks[0]).toMatchObject({ original_time_range: { start_s: 40, end_s: 60 } })

    const part = await get(card.chapters[0]!.media_url!, { Range: 'bytes=2-4' })
    expect([part.status, part.headers.get('content-type'), await part.text()]).toEqual([206, 'video/mp4', '234'])
    expect((await get('/api/tinsnips/media/DEMO-1/clip-unknown')).status).toBe(404)
    expect((await get(card.chapters[0]!.media_url!, { 'Tailscale-User-Login': 'someone' })).status).toBe(403)
    packet.comment_marks = [{ id: '2', at: '2026-01-06T13:00:00Z', hash: 'changed' }]
    expect((await get(card.chapters[0]!.media_url!)).status).toBe(404)
    expect((await get(card.chapters[0]!.poster_url!)).status).toBe(404)
    // After new proof the old clip is closed.
    packet = demoPacket({ packet_version: 'pkt-2' })
    const later = new TinsnipsApi(source(), new MemoryCardSource('isolated', []), store, root)
    expect(later.clips.service.chapters('DEMO-1', 'pkt-2')[0]).toMatchObject({ current: false, media_url: null, fallback_reason: 'stale_build' })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

it('asks for new clips only when a verdict was saved', async () => {
  const verdictSaved = vi.fn()
  const scope = { source: source(), store, refuseWrite: async () => null, invalidate: () => {}, verdictSaved }
  const answer = () => ({ review_run: { card_key: 'DEMO-1', state: 'running', kind: 'review', message: null, started_at: null, finished_at: null, packet_version: 'pkt-1' } }) as unknown as TinsnipsReviewAnswer
  await new Reviews(async () => { throw new Error('unavailable') }, root).run(scope, target, packet, answer(), null, () => {}, async () => {})
  expect(verdictSaved).not.toHaveBeenCalled()
  await new Reviews(async () => verdict(null), root).run(scope, target, packet, answer(), null, () => {}, async () => {})
  expect(verdictSaved).toHaveBeenCalledWith('DEMO-1')
})

it('keeps a card open when its clips were stored by an earlier version, and makes them again', async () => {
  const live = source()
  seedAutomaticResult(store, packet, verdict(null))
  const clips = new LiveClips(live, store, root, { speak, clipJobs: { ffmpegExec } })
  await clips.request('DEMO-1')
  const file = join(root, 'tinsnips', 'chapters', 'cards', 'DEMO-1.json')
  const old = JSON.parse(readFileSync(file, 'utf8'))
  const [clip] = old.rows
  delete old.result_at
  writeFileSync(file, JSON.stringify(old))

  const api = new TinsnipsApi(live, new MemoryCardSource('isolated', []), store, root, new TinsnipsStore(join(root, 'isolated.sqlite')), undefined, { intake: { reviewsEnabled: false } })
  const server = createServer((req, res) => void api.handle(req, res))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const read = async (key = 'DEMO-1') => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/tinsnips/card/${key}?wait=1`,
        { headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1' } })
      return { status: response.status, body: await response.json() }
    }
    const card = async () => tinsnipsCardOkSchema.parse((await read()).body).data
    expect(await card()).toMatchObject({ chapters: [], chapter_unavailable_reason: 'The saved clip needs to be refreshed.' })
    expect(clips.service.madeFor('DEMO-1', packet.packet_version)).toBe(false)
    expect(log).not.toHaveBeenCalled()

    await clips.request('DEMO-1', packet)
    const { chapters, chapter_unavailable_reason } = await card()
    expect(chapter_unavailable_reason).toBeUndefined()
    expect(chapters).toHaveLength(old.rows.length)
    expect(chapters[0]).toMatchObject({ current: true, media_id: clip.chapter.media_id, source_media_ids: ['5001'] })
    expect(existsSync(clip.clip_path)).toBe(true)

    // A damaged record is a fault of the clips only. The log names it without quoting the record.
    writeFileSync(file, 'Private words')
    expect(await card()).toMatchObject({ chapters: [], packet: { card_key: 'DEMO-1' } })
    expect(log.mock.calls.flat().join(' ')).toMatch(/Clips could not be read for DEMO-1 SyntaxError at /)

    // A later fault still serves the last good card, and the log stays free of private words.
    live.listMedia = async () => { throw new TypeError('Private words') }
    expect(await read()).toMatchObject({ status: 200, body: { data: { packet: { card_key: 'DEMO-1' } } } })
    expect(log.mock.calls.flat().join(' ')).not.toContain('Private')
  } finally {
    log.mockRestore()
    server.closeAllConnections()
    server.close()
  }
})

it('replaces a waiting startup copy when a new result arrives', async () => {
  const clips = new LiveClips(source(), store, root, { speak, clipJobs: { ffmpegExec } })
  const waiting = clips.request('DEMO-1', packet)
  packet = demoPacket({ packet_version: 'pkt-2' })
  store.saveVerdict('DEMO-1', verdict(null))
  await clips.request('DEMO-1')
  await waiting
  expect(clips.service.madeFor('DEMO-1', 'pkt-2', verdict(null).logged_at)).toBe(true)
  expect(opened).toEqual(['5001'])
})
