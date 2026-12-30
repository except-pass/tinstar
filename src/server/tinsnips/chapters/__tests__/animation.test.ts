import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkCaptions, checkClaims, checkSound } from '../../../../../scripts/animated-chapter/quality.mjs'
import { snipVersionId } from '../../../../shared/snipVersion'
import { captureJob } from '../../capture'
import { loadTinsnipsConfigSync } from '../../config'
import { Corpus, sha } from '../../corpus'
import { records } from '../../dataset'
import { saveFeedback } from '../../feedback'
import { IntakeWorker } from '../../intake'
import { resultVersion } from '../../queue'
import { MemoryCardSource } from '../../source'
import { TinsnipsStore } from '../../store'
import { seedAutomaticResult } from '../../__tests__/liveApi'
import { storyboard } from '../animation'
import * as renderer from '../animationProcess'
import { runClipJobForCard } from '../clipJob'
import { ChapterService } from '../service'
import { demoComment, demoPacket } from './demo'

const packet = demoPacket({ evidence: [demoComment('proof', 'The lamp used 24 watts.', {
  evidence_id: 'meter', source: { kind: 'jira_attachment', id: 'meter-1', url: null },
  media: [{ kind: 'file', url: null, caption: 'meter.txt' }],
})] })
const { card_key, packet_version, review_cycle_id } = packet
const verdict = { card_key, packet_version, review_cycle_id, logged_at: packet.assembled_at, line: packet.card_title,
  recommendation: packet.recommendation, card_kind: 'hard' as const }
const id = card_key + '@' + packet_version
const target = { id: card_key, key: card_key, title: packet.card_title }
const original = Buffer.from('Measured power 24 watts.')
const source = new MemoryCardSource('isolated', [packet], null, {}, { [card_key + ':meter-1']: original })
const line = '| 1 | It used twenty four watts. | Light the lamp. | Meter reading |'
let root: string
let chapters: ChapterService

function speak(_text: string, file: string) {
  const wav = Buffer.alloc(44 + 16000)
  wav.write('RIFF')
  wav.write('WAVE', 8)
  wav.writeUInt32LE(16000, 28)
  wav.write('fmt ', 12)
  wav.writeUInt32LE(16, 16)
  wav.write('data', 36)
  wav.writeUInt32LE(16000, 40)
  writeFileSync(file, wav)
  return Promise.resolve(5) // Deliberately inaccurate. The WAV is one second long.
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'animation-'))
  chapters = new ChapterService({ dir: join(root, 'chapters') })
  const folder = join(root, encodeURIComponent(id))
  mkdirSync(folder)
  writeFileSync(join(folder, 'storyboard.md'), line)
  writeFileSync(join(folder, 'scene.svg'), '<text>Illustration</text><text>24 W</text>')
  writeFileSync(join(folder, 'timeline.js'), "show('text',1)")
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function job() {
  return { packet, verdict, target, source, chapters, dir: join(root, 'chapters'), cardKind: 'hard' as const,
    resultVersion: resultVersion(verdict), speak, animationPilot: { folder: root, input_ids: [id] } }
}

it('keeps the ordinary planner for absent, empty and nonmatching settings and simple or visual reviews', async () => {
  const invokePlanner = vi.fn(async () => ({ output: { kind: 'walkthrough', sentences: [] }, tokens: { input: 1, output: 1, total: 2 } }))
  const run = (animationPilot = loadTinsnipsConfigSync(root).animationPilot, cardKind: 'simple' | 'visual' | 'hard' = 'hard') =>
    runClipJobForCard({ ...job(), cardKind, animationPilot, invokePlanner })
  const before = await run()
  expect(await run({ input_ids: [], folder: root })).toEqual(before)
  expect(await run({ input_ids: [id + '-later'], folder: root })).toEqual(before)
  await run(job().animationPilot, 'simple')
  await run(job().animationPilot, 'visual')
  const screen = demoPacket({ evidence: [demoComment('shot', '', { media: [{ kind: 'video', caption: 'menu.mp4', url: null }] })] })
  await runClipJobForCard({ ...job(), packet: screen, invokePlanner })
  expect(invokePlanner).toHaveBeenCalledTimes(6)
})

it.each(['renderer dies', 'unsupported number'])('returns written evidence when %s', async failure => {
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({ tinsnips: { animation_pilot: job().animationPilot } }))
  seedAutomaticResult(store, packet, verdict)
  const result_version = resultVersion(store.intakeVerdictForPacket(packet)!.verdict)
  const spec = { card_key, review_cycle_id, packet_version, result_version }
  store.saveSnipRequest({ ...spec, state: 'preparing', requested_at: verdict.logged_at, operation_id: 'request' })
  const queued = store.enqueueClipJob({ ...spec, priority: 1, nowIso: verdict.logged_at })
  const render = vi.spyOn(renderer, 'render').mockImplementation(async dir => {
    if (failure === 'renderer dies') execFileSync(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"])
    checkClaims(['25 W'], readFileSync(join(dir, 'evidence.txt'), 'utf8'))
    throw Error('Unexpected quality pass')
  })
  const corpus = new Corpus(root)
  const worker = new IntakeWorker(source, store, { root, corpus, chapters, reviewsEnabled: false, speak })
  try {
    worker.wake()
    await worker.waitForIdle()
    expect(render).toHaveBeenCalledOnce()
    expect(store.clipJob(queued.job_key)).toMatchObject({ state: 'written_fallback', attempts: 1,
      error: failure === 'renderer dies' ? 'Renderer failed' : 'Quality: number missing from evidence' })
    expect(store.latestSnipRequest(card_key)?.state).toBe('fallback')
    const written = chapters.chapters(card_key, packet_version, undefined, verdict.logged_at)[0]!
    expect(written).toMatchObject({ current: true, media_url: null, blocks: [{ format: 'evidence_summary',
      sources: [{ url: '/api/tinsnips/media/' + card_key + '/meter-1' }] }] })
    expect((await source.openMedia(target, 'meter-1')).body).toEqual(original)
  } finally {
    worker.stop()
    await corpus.sweep(store)
    store.close()
  }
})

it('pins the actual cues and assets to the displayed version across a remake', async () => {
  const corpus = new Corpus(root)
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  let generation = 0
  vi.spyOn(renderer, 'render').mockImplementation(async dir => {
    writeFileSync(join(dir, 'film.mp4'), 'sample film ' + ++generation)
    mkdirSync(join(dir, 'scene'))
    writeFileSync(join(dir, 'scene/index.html'), 'sample composition')
    writeFileSync(join(dir, 'voice.wav'), readFileSync(join(dir, '1.wav')))
    return { seconds: 2.63, frames: 66, cpu_seconds: 1, peak_bytes: 1024, wall_seconds: 1 }
  })
  const spec = { card_key, packet_version, review_cycle_id, result_version: resultVersion(verdict) }
  const version = { ...spec, text: verdict.line, clip_sha256: sha('sample film 1') }
  try {
    for (let i = 0; i < 2; i++) {
      expect((await captureJob(corpus, spec, () => runClipJobForCard(job()))).ok).toBe(true)
      const chapter = chapters.chapters(card_key, packet_version, undefined, verdict.logged_at)[0]!
      expect(chapter.captions).toEqual([{ text: 'It used twenty four watts.', start_s: .28, end_s: 1.28 }])
      expect(chapter.original_url).toContain('/meter-1')
    }
    saveFeedback(store.db, { type: 'snip', version }, [{ kind: 'rating', event_id: 'test', payload: { value: 'up' } }])
    await corpus.sweep(store)
    const rows = records(new Corpus(root))
    const attempts = rows.filter(r => r.stage === 'animation')
    expect(attempts).toHaveLength(2)
    const first = attempts.find(r => r.version === snipVersionId(version))!
    expect(first.eligible).toBe(false)
    expect(first.assets.map(a => a.role)).toEqual(expect.arrayContaining(['clip', 'storyboard', 'scene', 'timeline', 'composition', 'captions', 'cues', 'narration', 'proof-meter-1']))
    expect(first.assets.find(a => a.role === 'clip')?.hash).toBe(version.clip_sha256)
    expect(rows.find(r => r.id === 'feedback:test')?.version).toBe(first.version)
    expect(rows.find(r => r.parent === first.id)?.stage).toBe('render')
    expect(new Set(attempts.map(a => a.version)).size).toBe(2)
  } finally { store.close() }
})

it('refuses missing beats, unsupported written or spoken values, silence and shifted sound', () => {
  expect(() => storyboard(line.replace('Light the lamp.', ''))).toThrow()
  checkClaims(['twenty four watts', '24 W'], '24 watts')
  for (const claim of ['25 W', 'twenty five watts', '2.4 W']) expect(() => checkClaims([claim], '24 W')).toThrow()
  const cues = [{ start: 0, end: 1 }]
  const audio = new Int16Array(48000).fill(4000, 4000, 16000)
  checkSound(cues, audio, audio)
  expect(() => checkSound(cues, audio, new Int16Array(48000))).toThrow()
  expect(() => checkSound(cues, audio, new Int16Array(48000).fill(4000, 20000, 32000))).toThrow()
})

it('compares the decoded subtitle track with the words and measured speech boundaries', () => {
  const cues = [{ start: .2, end: 1.3, text: 'The light is on.' }]
  const track = 'WEBVTT\n\n00:00.200 --> 00:01.300\nThe light is on.'
  checkCaptions(cues, track)
  for (const bad of ['', track.slice(0, -4), track.replace('.200', '.500')])
    expect(() => checkCaptions(cues, bad)).toThrow()
})

it('never publishes a superseded render or starts one for speech beyond the cap', async () => {
  const render = vi.spyOn(renderer, 'render').mockImplementation(async dir => {
    writeFileSync(join(dir, 'film.mp4'), 'obsolete film')
    return { seconds: 3, frames: 75, cpu_seconds: 1, peak_bytes: 1024, wall_seconds: 1 }
  })
  expect(await runClipJobForCard({ ...job(), isStillCurrent: async () => false })).toMatchObject({ superseded: true })
  expect(chapters.chapters(card_key, packet_version)).toEqual([])
  const overlong = await runClipJobForCard({ ...job(), speak: async (text, file) => {
    await speak(text, file)
    const wav = readFileSync(file)
    wav.writeUInt32LE(160, 28)
    writeFileSync(file, wav)
    return 100
  } })
  expect(overlong.writtenFallback).toBe(true)
  expect(render).toHaveBeenCalledOnce()
})
