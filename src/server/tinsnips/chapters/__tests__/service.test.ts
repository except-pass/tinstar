import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tinsnipsChapterSchema } from '../../../../shared/tinsnipsApi'
import { presentationBlockSchema } from '../../../../tinsnips/presentation'
import type { FfmpegExecutor } from '../../../inspector/producer'
import { ChapterService, fetchThrough } from '../service'
import { runPilot } from '../pilot'
import { spokenText } from '../timeline'
import type { FetchMedia } from '../types'
import type { Speak } from '../voice'
import { demoComment, demoContext, demoMedia, demoPacket, demoVerdict } from './demo'

let dir: string
let renders: string[]
let failRender: boolean
let videoArgs: string

/** Answers header reads like ffmpeg and writes a small file for every other job. */
const ffmpegExec: FfmpegExecutor = async args => {
  const output = args.at(-1)!
  if (args.at(-2) === '-i') {
    return { exitCode: 1, stderr: /\.png$/.test(output)
      ? 'Stream #0:0: Video: png, rgb24(pc), 1080x2340, 25 fps'
      : 'Duration: 00:02:00.00, start: 0\n  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080\n  Stream #0:1: Audio: aac, 48000 Hz, mono, fltp' }
  }
  if (output.endsWith('.mp4')) {
    if (failRender) return { exitCode: 1, stderr: 'broken' }
    videoArgs = args.join(' ')
    renders.push(output)
  }
  writeFileSync(output, '0123456789')
  return { exitCode: 0, stderr: '' }
}
const speak: Speak = async (text, path) => {
  writeFileSync(path, text)
  return text.split(' ').length * 0.4
}
const fetchMedia = vi.fn<FetchMedia>(async media => ({ ok: true, path: join(dir, media.filename) }))
const make = (options: { speak?: Speak } = {}) => new ChapterService({
  dir: join(dir, 'out'), speak: options.speak ?? speak, clipJobs: { ffmpegExec }, now: () => '2026-01-05T13:00:00Z',
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tinsnips-chapters-'))
  renders = []
  failRender = false
  fetchMedia.mockClear()
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const twoMoments = (second = 'lamp.mp4 shows the lamp off at 1:10') => demoPacket({ evidence: [
  demoComment('1', 'AC-01: lamp.mp4 shows the menu opening at 0:12'), demoComment('2', second),
] })

describe('chapter service', () => {
  it('makes a clip whose captions follow the narration and leave the original alone', async () => {
    const { chapters: [chapter], voice_available, voice_notice } = await make().make(demoContext(), fetchMedia)
    expect(tinsnipsChapterSchema.parse(chapter)).toMatchObject({ current: true, fallback_reason: null })
    expect(chapter).toMatchObject({
      card_key: 'DEMO-1', criterion_ids: ['AC-01'], source_media_id: '5001', build_revision: 'build-7', source_build_revision: 'build-7',
      review_cycle_id: 'rc-DEMO-1-1', packet_version: 'pkt-1', open_question: 'Does the lamp dim too long?',
      original_url: '/api/tinsnips/media/DEMO-1/5001', original_start_s: 4, decisive_s: 12, voice_available: true,
    })
    expect([voice_available, voice_notice]).toEqual([true, null])
    expect(chapter!.duration_s).toBeGreaterThanOrEqual(15)
    expect(chapter!.duration_s).toBeLessThanOrEqual(45)
    const [silent] = chapter!.silent_stretches
    expect(silent!.start_s).toBe(chapter!.original_offset_s)
    expect(silent!.end_s - silent!.start_s).toBeCloseTo(chapter!.original_end_s! - chapter!.original_start_s!, 2)
    expect(videoArgs).toContain('scale=1920:1080')
    expect(videoArgs).not.toMatch(/subtitles=|drawtext=|crop=|,pad=/)
    expect(chapter!.narration_cues).toHaveLength(4)
    expect(chapter).toMatchObject({ clean_media: true, media_revision: chapter!.media_id,
      narration_text: chapter!.narration_cues.map(cue => cue.text).join(' ') })
    for (const cue of chapter!.narration_cues) {
      expect(cue.end_s <= silent!.start_s || cue.start_s >= silent!.end_s).toBe(true)
      expect(chapter!.captions).toContainEqual({ start_s: cue.start_s, end_s: cue.end_s, text: cue.text })
    }
    const said = readdirSync(join(dir, 'out', 'voice')).map(name => readFileSync(join(dir, 'out', 'voice', name), 'utf8'))
    expect(said.sort()).toEqual(chapter!.narration_cues.map(cue => spokenText(cue.text)).sort())
  })

  it('keeps the clip for a new packet version when its inputs did not change, and never plays the old one meanwhile', async () => {
    const service = make()
    const first = (await service.make(demoContext(), fetchMedia)).chapters[0]!
    expect(service.chapters('DEMO-1', 'pkt-2')[0]).toMatchObject({ current: false, media_url: null, original_url: null, fallback_reason: 'stale_build' })
    expect(service.openMedia('DEMO-1', first.media_id!, 'pkt-2')).toMatchObject({ status: 404, body: null })
    fetchMedia.mockClear()
    const context = demoContext()
    const again = await service.make({ ...context, packet: { ...context.packet, packet_version: 'pkt-2' } }, fetchMedia)
    expect(again.chapters[0]).toMatchObject({ current: true, media_id: first.media_id, packet_version: 'pkt-2' })
    expect(renders).toHaveLength(1)
    expect(fetchMedia).not.toHaveBeenCalled()
  })

  it('counts a saved clip that asks about something "shown below" as not made', async () => {
    const service = make()
    await service.make(demoContext(), fetchMedia)
    expect(service.madeFor('DEMO-1', 'pkt-1')).toBe(true)
    const file = join(dir, 'out', 'cards', 'DEMO-1.json')
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('Does the lamp dim too long?', 'Do you approve the action shown below?'))
    expect(service.madeFor('DEMO-1', 'pkt-1')).toBe(false)
    expect(service.read('DEMO-1', 'pkt-1')).toMatchObject({ chapters: [], unavailable_reason: 'The saved clip needs to be refreshed.' })
  })

  it('makes only the affected chapter again after new proof and removes the replaced file', async () => {
    const service = make()
    const before = await service.make(demoContext({ packet: twoMoments() }), fetchMedia)
    expect(before.chapters).toHaveLength(2)
    const oldFile = service.clipPath('DEMO-1', before.chapters[1]!.media_id!)!
    const packet = { ...twoMoments('lamp.mp4 shows the lamp turning off slowly at 1:10'), packet_version: 'pkt-2' }
    const after = await service.make(demoContext({ packet }), fetchMedia)
    expect(renders).toHaveLength(3)
    expect(after.chapters[0]!.media_id).toBe(before.chapters[0]!.media_id)
    expect(after.chapters[1]!.media_id).not.toBe(before.chapters[1]!.media_id)
    expect(existsSync(oldFile)).toBe(false)
    expect(after.chapters.every(item => item.current)).toBe(true)
  })

  it('makes a new clip for a new build and withholds a recording of the old one', async () => {
    const service = make()
    await service.make(demoContext(), fetchMedia)
    const context = demoContext()
    const packet = { ...context.packet, packet_version: 'pkt-2', build: { ...context.packet.build, revision: 'build-8' } }
    const [chapter] = (await service.make({ ...context, packet }, fetchMedia)).chapters
    expect(chapter).toMatchObject({ current: false, fallback_reason: 'stale_build', media_url: null })
    expect(chapter!.fallback_text).toContain('build-7')
    expect(renders).toHaveLength(1)
  })

  it('makes one clip when the same request arrives twice at once', async () => {
    const service = make()
    const [a, b] = await Promise.all([service.make(demoContext(), fetchMedia), service.make(demoContext(), fetchMedia)])
    expect(renders).toHaveLength(1)
    expect(b.chapters[0]!.media_id).toBe(a.chapters[0]!.media_id)
  })

  it('names a failed clip, keeps the original with its time, and tries again', async () => {
    const service = make()
    failRender = true
    expect((await service.make(demoContext(), fetchMedia)).chapters[0]).toMatchObject({
      current: false, media_url: null, fallback_reason: 'render_failed', original_url: '/api/tinsnips/media/DEMO-1/5001', original_start_s: 4,
    })
    expect(make().madeFor('DEMO-1', 'pkt-1')).toBe(false)
    failRender = false
    expect((await service.make(demoContext(), fetchMedia)).chapters[0]).toMatchObject({ current: true, fallback_reason: null })
  })

  it('closes the clip when access to the original is lost or the original is gone', async () => {
    const service = make()
    const mediaId = (await service.make(demoContext(), fetchMedia)).chapters[0]!.media_id!
    const closed = [demoMedia('5001', 'lamp.mp4', { access: 'inaccessible', access_reason: 'Permission was removed' })]
    expect(service.chapters('DEMO-1', 'pkt-1', closed)[0]).toMatchObject({ current: false, media_url: null, original_url: null, fallback_reason: 'access_denied' })
    expect(service.openMedia('DEMO-1', mediaId, 'pkt-1', { media: closed })).toMatchObject({ status: 403, body: null, closedReason: 'Permission was removed' })
    expect(service.openMedia('DEMO-1', mediaId, 'pkt-1', { media: [] })).toMatchObject({ status: 404, body: null })
    const denied: FetchMedia = async () => ({ ok: false, kind: 'access_denied', reason: 'This source cannot be opened' })
    const other = new ChapterService({ dir: join(dir, 'other'), speak, clipJobs: { ffmpegExec } })
    expect((await other.make(demoContext(), denied)).chapters[0]).toMatchObject({ fallback_reason: 'access_denied', original_url: null })
  })

  it('keeps captions and says so when there is no voice', async () => {
    vi.stubEnv('TINSNIPS_VOICE_COMMAND', '')
    const result = await new ChapterService({ dir: join(dir, 'out'), clipJobs: { ffmpegExec } }).make(demoContext(), fetchMedia)
    expect(result.voice_available).toBe(false)
    expect(result.voice_notice).toContain('Captions remain')
    expect(result.chapters[0]).toMatchObject({ current: true, voice_available: false })
    expect(result.chapters[0]!.captions).toHaveLength(5)
  })

  it('opens whole clips, ranges and posters, and refuses unknown names and ranges', async () => {
    const service = make()
    const id = (await service.make(demoContext(), fetchMedia)).chapters[0]!.media_id!
    const text = async (range?: string, name = id) => {
      const opened = service.openMedia('DEMO-1', name, 'pkt-1', { range })
      return [opened.status, opened.headers['Content-Range'], opened.body ? await new Response(opened.body as ReadableStream).text() : null]
    }
    expect(await text()).toEqual([200, undefined, '0123456789'])
    expect(await text('bytes=2-4')).toEqual([206, 'bytes 2-4/10', '234'])
    expect(await text('bytes=-3')).toEqual([206, 'bytes 7-9/10', '789'])
    expect(await text('bytes=50-')).toEqual([416, 'bytes */10', null])
    expect((await text(undefined, `${id}-poster`))[0]).toBe(200)
    expect((await text(undefined, '../../producer.json'))[0]).toBe(404)
  })

  it('narrates pictures in a tall frame and leaves out times of an original', async () => {
    const media = [1, 2].map(id => demoMedia(String(id), `step-${id}.png`))
    const [chapter] = (await make().make({ packet: demoPacket(), verdict: demoVerdict(), media }, fetchMedia)).chapters
    expect(chapter).toMatchObject({ current: true, chapter_id: 'pictures', silent_stretches: [], original_start_s: null })
    expect(presentationBlockSchema.parse(chapter!.blocks![0])).toMatchObject({ format: 'sequence', steps: [{ media_url: media[0]!.media_url }, { media_url: media[1]!.media_url }] })
    expect(chapter!.captions.map(item => item.text)).toContain('Does the lamp dim too long?')
  })

  it('shows the remaining pictures when one cannot be read, and names the lost one', async () => {
    const media = [1, 2].map(id => demoMedia(String(id), `step-${id}.png`))
    const one: FetchMedia = async item => item.media_id === '1'
      ? { ok: false, kind: 'missing_media', reason: 'The file is gone.' }
      : { ok: true, path: join(dir, item.filename) }
    const service = make()
    const some = await service.make({ packet: demoPacket(), media }, one)
    expect(some.chapters[0]).toMatchObject({ current: true, chapter_id: 'pictures', source_media_id: '2' })
    expect(some.chapters[0]!.decisive_moment).toContain('1 of 2 attached pictures')
    expect(some.notes).toContain('step-1.png is not shown. The file is gone.')
    const fresh = new ChapterService({ dir: join(dir, 'fresh'), speak, clipJobs: { ffmpegExec } })
    const none = await fresh.make({ packet: demoPacket(), media }, async () => ({ ok: false, kind: 'missing_media', reason: 'The file is gone.' }))
    expect(none.chapters[0]).toMatchObject({ current: false, fallback_reason: 'missing_media', fallback_text: 'The file is gone.' })
  })

  it('builds a private reel from the same clips, keeping separate attachment ids, with every gap named', async () => {
    const service = make()
    const shared = { size_bytes: 77 }
    await service.make(demoContext({ media: [demoMedia('5001', 'lamp.mp4', shared)] }), fetchMedia)
    const other = (key: string, media: ReturnType<typeof demoMedia>[], text: string) => ({
      packet: demoPacket({ card_key: key, review_cycle_id: `rc-${key}`, evidence: [demoComment('9', text)] }), media,
    })
    await service.make(other('DEMO-2', [demoMedia('6001', 'other.mp4', { card_key: 'DEMO-2' })], 'other.mp4 opens at 0:30'), fetchMedia)
    await service.make(other('DEMO-3', [demoMedia('7001', 'lamp.mp4', { card_key: 'DEMO-3', ...shared })], 'lamp.mp4 opens at 0:12'), fetchMedia)
    await service.make({ packet: demoPacket({ card_key: 'DEMO-4' }), media: [] }, fetchMedia)
    const made = renders.length
    const reel = service.buildReel(['DEMO-1', 'DEMO-2', 'DEMO-3', 'DEMO-4', 'DEMO-5'].map(card_key => ({ card_key, packet_version: 'pkt-1' })))
    expect(reel).toMatchObject({ private_only: true, outbound_notifications_enabled: false, mutates_cards: false })
    expect(reel.chapters.map(item => item.card_key)).toEqual(['DEMO-1', 'DEMO-2', 'DEMO-3'])
    expect(reel.chapters[0]!.open_question).not.toBe(reel.chapters[1]!.open_question)
    expect(reel.gaps.map(item => [item.card_key, item.kind])).toEqual([['DEMO-4', 'missing_media'], ['DEMO-5', 'not_made']])
    expect(renders).toHaveLength(made)
    expect(existsSync(join(dir, 'out', 'reels', 'reel-2026-01-05.json'))).toBe(true)
  })

  it('brings an attachment through the card source and removes the copy after use', async () => {
    const target = join(dir, 'originals')
    const open = fetchThrough(async id => id === '5001'
      ? { status: 200, headers: {}, body: Buffer.from('film'), closedReason: null }
      : { status: 403, headers: {}, body: null, closedReason: 'No permission' }, target)
    const got = await open(demoMedia('5001', 'lamp.mp4'))
    expect(got.ok && readFileSync(got.path, 'utf8')).toBe('film')
    if (got.ok) await got.cleanup?.()
    expect(readdirSync(target)).toEqual([])
    expect(await open(demoMedia('5002', 'x.mp4'))).toEqual({ ok: false, kind: 'access_denied', reason: 'No permission' })
  })

  it('runs the pilot from folders and reports what could not be made', async () => {
    const folder = (name: string) => { const path = join(dir, name); mkdirSync(path, { recursive: true }); return path }
    const evidence = [
      demoComment('1', '000-lamp.mp4 opens at 0:12'),
      demoComment('x', '', { evidence_id: 'att-5001', source: { kind: 'jira_attachment', id: '5001', url: null }, observation: undefined, media: [{ kind: 'video', url: null, caption: '000-lamp.mp4 (1000 bytes)' }] }),
    ]
    writeFileSync(join(folder('packets'), 'DEMO-1.json'), JSON.stringify(demoPacket({ evidence })))
    writeFileSync(join(dir, 'packets', 'DEMO-2.json'), JSON.stringify(demoPacket({ card_key: 'DEMO-2', evidence })))
    writeFileSync(join(dir, 'packets', 'DEMO-3.json'), '{}')
    writeFileSync(join(folder('cards'), 'DEMO-4.json'), '{}')
    writeFileSync(join(folder('media/DEMO-1'), '5001-000-lamp.mp4'), 'film')
    writeFileSync(join(dir, 'media/DEMO-1', '000-lamp.mp4'), 'wrong')
    const inputs: string[] = []
    const probe: FfmpegExecutor = async args => {
      if (args.at(-2) === '-i') inputs.push(args.at(-1)!)
      return ffmpegExec(args)
    }
    writeFileSync(join(dir, 'verdicts.jsonl'), `${JSON.stringify({ card_key: 'DEMO-1', ...demoVerdict({ logged_at: '2026-01-05T13:00:00Z' }) })}\n`)
    const { results, problems } = await runPilot({
      command: 'make', packets: join(dir, 'packets'), cards: join(dir, 'cards'), media: join(dir, 'media'), out: join(dir, 'pilot'),
      verdicts: [join(dir, 'verdicts.jsonl')], service: { speak, clipJobs: { ffmpegExec: probe } },
    })
    expect(inputs).toContain(join(dir, 'media/DEMO-1', '5001-000-lamp.mp4'))
    expect(results[0]).toMatchObject({ card_key: 'DEMO-1', files: [{ bytes: 10 }], chapters: [{ open_question: 'Does the lamp dim too long?' }] })
    expect(results[1]!.chapters[0]).toMatchObject({ fallback_reason: 'missing_media', fallback_text: expect.stringContaining('not downloaded') })
    expect(problems.map(item => item.card_key)).toEqual(['DEMO-3', 'DEMO-4'])
    expect(existsSync(join(dir, 'pilot', 'report.json'))).toBe(true)
    const manifest = join(dir, 'pilot', 'cards', 'DEMO-1.json')
    const before = readFileSync(manifest, 'utf8')
    const { reel } = await runPilot({ packets: join(dir, 'packets'), out: join(dir, 'pilot') })
    expect(reel?.gaps.map(gap => gap.card_key).sort()).toEqual(['DEMO-1', 'DEMO-2', 'DEMO-3'])
    writeFileSync(join(dir, 'pilot', 'cards', 'DEMO-2.json'), '{')
    const current = await runPilot({ packets: join(dir, 'packets'), out: join(dir, 'pilot'), verdicts: [join(dir, 'verdicts.jsonl')] })
    expect(current.reel?.card_keys).toEqual(['DEMO-1'])
    expect(current.reel?.gaps.map(item => item.card_key).sort()).toEqual(['DEMO-2', 'DEMO-3'])
    expect(readFileSync(manifest, 'utf8')).toBe(before)
    expect(existsSync(results[0]!.files[0]!.file)).toBe(true)
  })
})
