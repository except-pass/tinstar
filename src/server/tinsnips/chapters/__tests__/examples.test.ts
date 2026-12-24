import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { EvidenceItem, ReviewFinding } from '../../../../shared/reviewPacket'
import { presentationBlockSchema } from '../../../../tinsnips/presentation'
import type { FfmpegExecutor } from '../../../inspector/producer'
import { findComparisons } from '../comparisons'
import { planChapters } from '../plan'
import { ChapterService } from '../service'
import type { FetchMedia } from '../types'
import { findMeasurements, findHold, holdsNumber } from '../written'
import { demoComment, demoContext, demoMedia, demoPacket, demoVerdict } from './demo'

let dir: string
let clips: string[]
let stopAfter: number
let size: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tinsnips-examples-')); clips = []; stopAfter = Infinity; size = '1080x2340' })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const ffmpegExec: FfmpegExecutor = async args => {
  const output = args.at(-1)!
  if (args.at(-2) === '-i') return { exitCode: 1, stderr: /\.png$/.test(output) ? `Stream #0:0: Video: png, rgb24(pc), ${size}, 25 fps`
    : 'Duration: 00:02:00.00, start: 0\n  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080\n  Stream #0:1: Audio: aac, 48000 Hz, stereo, fltp' }
  if (output.endsWith('.mp4')) {
    if (clips.length >= stopAfter) throw new Error('The computer stopped')
    clips.push(args.join(' '))
  }
  writeFileSync(output, '0123456789')
  return { exitCode: 0, stderr: '' }
}
const service = () => new ChapterService({
  dir: join(dir, 'out'), clipJobs: { ffmpegExec }, now: () => '2026-01-05T13:00:00Z',
  speak: async (text, path) => { writeFileSync(path, text); return text.split(' ').length * 0.4 },
})
const files: Record<string, string> = {}
const fetchMedia: FetchMedia = async media => {
  const path = join(dir, media.filename)
  writeFileSync(path, files[media.filename] ?? 'media')
  return { ok: true, path }
}
const picture = (id: string, day: string, build = 'unreported'): EvidenceItem => demoComment(id, '', {
  evidence_id: `att-${id}`, source: { kind: 'jira_attachment', id, url: null }, captured_at: `2026-01-0${day}T10:00:00Z`, build_revision: build,
})
const quiet = { ...demoPacket().recommendation, remaining_question: null }
const finding = (note: string, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
  criterion_id: 'AC-01', state: 'pass', basis: 'independent', verifier: 'inspector:demo', checked_at: '2026-01-05T12:00:00Z', evidence_ids: ['opened-text-7'], note, ...extra,
})

it('compares a reference with its counterpart and keeps the untouched originals', async () => {
  const media = [demoMedia('1', 'reference-lamp-level-0105.png'), demoMedia('2', 'actual-lamp-level-0104.png'), demoMedia('3', 'reference-lamp-power-0105.png')]
  const [chapter] = (await service().make({ packet: demoPacket({ recommendation: quiet }), media }, fetchMedia)).chapters
  expect(chapter).toMatchObject({ current: true, title: 'Reference', source_media_ids: ['1', '2'] })
  expect(presentationBlockSchema.parse(chapter!.blocks![0])).toMatchObject({
    format: 'reference_actual', reference: { label: 'Reference', media_url: media[0]!.media_url }, actual: { label: 'Actual', media_url: media[1]!.media_url },
  })
  expect(chapter!.blocks).toHaveLength(1)
})

it('keeps ambiguous pictures neutral and does not substitute duplicate names', () => {
  const media = [demoMedia('1', 'reference-home.png'), demoMedia('2', 'mockup-home.png')]
  const [chapter] = planChapters({ packet: demoPacket({ recommendation: quiet }), media }).chapters
  expect(chapter).toMatchObject({ pictures: media, picture_labels: ['Picture 1 of 2', 'Picture 2 of 2'], comparisons: [] })
  expect(findComparisons([demoMedia('9', 'lamp-before.png'), demoMedia('10', 'lamp-before.png'), demoMedia('3', 'lamp-after.png')], null)).toEqual([])
})

it('does not show pictures of an older build as the current result', () => {
  const media = [demoMedia('1', 'app-D3-lamp.png'), demoMedia('2', 'app-D3-menu.png'), demoMedia('3', 'check-ab12cd34-d3-both.png')]
  const packet = demoPacket({ build: { kind: 'deliverable', revision: 'fe98dc76', url: null }, evidence: [picture('1', '1', 'fe98dc76'), picture('2', '1', 'fe98dc76'), picture('3', '3')] })
  const plan = planChapters({ packet, media })
  expect(plan.chapters[0]).toMatchObject({ source_build_revision: 'ab12cd34', picture_labels: ['Older build fe98dc76', 'Newer build ab12cd34'] })
  expect(plan.notes.join(' ')).toContain('newer pictures are from build ab12cd34')
  const unmatched = planChapters({ packet, media: [media[0]!, media[1]!, demoMedia('3', 'check-ab12cd34-both.png')] })
  expect(unmatched.chapters[0]!.pictures.map(item => item.media_id)).toEqual(['3'])
})

it('turns a card without media into a readable chapter with numbers found in the file', async () => {
  files['run.txt'] = 'The median was 594.2 ms over 90 events.'
  const packet = demoPacket({ findings: [
    finding('The median lamp answer took 594.2 ms. Another run took 12.5 seconds.'), finding('The dimming was not tested. | proof: none', { criterion_id: 'AC-02', state: 'unknown', basis: 'reported' }),
  ] })
  const made = await service().make({ packet, media: [demoMedia('7', 'run.txt')] }, fetchMedia)
  const [chapter] = made.chapters
  expect(chapter).toMatchObject({ current: true, media_url: null, fallback_reason: 'missing_media', title: 'Written proof' })
  const [measured, summary] = chapter!.blocks!.map(item => presentationBlockSchema.parse(item))
  expect(measured).toMatchObject({ format: 'measurement', rows: [{ observed: '594.2', unit: 'ms', status: 'informational', source_url: '/api/tinsnips/media/DEMO-1/7' }] })
  expect(summary).toMatchObject({ format: 'evidence_summary', unresolved_checks: [{ criterion_id: 'AC-02', gap: 'The dimming was not tested.' }], sources: [{ label: 'run.txt' }] })
  const verdict = demoVerdict({ findings: [{ ...finding('Background only.'), state: 'context' }, finding('The lamp stays blue.')] as never })
  const checked = (await service().make({ packet, verdict, media: [demoMedia('7', 'run.txt')] }, fetchMedia)).chapters[0]!
  expect(presentationBlockSchema.parse(checked.blocks!.at(-1))).toMatchObject({ supported_claims: [{ text: 'The lamp stays blue.' }], unresolved_checks: [] })
  expect(service().chapters('DEMO-1', 'pkt-2')[0]).toMatchObject({ current: false, fallback_reason: 'stale_build', blocks: undefined })
  expect(service().buildReel([{ card_key: 'DEMO-1', packet_version: 'pkt-1' }]).gaps[0]).toMatchObject({ kind: 'missing_media' })
})

it('finds whole numbers only', () => {
  expect(holdsNumber('overlap 3,330 ms', '3330')).toBe(true)
  expect(holdsNumber('overlap 3330 ms', '3,330')).toBe(true)
  expect(holdsNumber('1594.2 or 594.25', '594.2')).toBe(false)
})

it('shows a hold only on the card that records it, until it is lifted', () => {
  const blocker = demoComment('1', 'Blocker for the first start: DEMO-9. The lamp could go out.', { captured_at: '2026-01-03T10:00:00Z' })
  expect(findHold(demoPacket({ evidence: [blocker] }))).toMatchObject({ waits_for: 'DEMO-9', text: 'Blocker for the first start: DEMO-9.' })
  expect(findHold(demoPacket({ evidence: [demoComment('1', 'See also DEMO-9, a blocker elsewhere.')] }))).toBeNull()
  expect(findHold(demoPacket({ card_key: 'DEMO-9', evidence: [blocker] }))).toBeNull()
  expect(findHold(demoPacket({ evidence: [blocker, demoComment('2', 'DEMO-9 is live, so this is unblocked.', { captured_at: '2026-01-04T10:00:00Z' })] }))).toBeNull()
})

it('passes on what the worker did not test, with its date', () => {
  const packet = demoPacket({ evidence: [demoComment('1', 'Proof is attached. Not tested: the guest and visitor roles. More text.')] })
  const plan = planChapters({ packet, media: [] })
  const line = 'Not tested, the worker wrote on 2026-01-05: the guest and visitor roles.'
  expect(plan.notes).toContain(line)
  expect(plan.chapters[0]!.written!.untested).toEqual([line])
})

it('uses the frame in which the pictures appear largest', async () => {
  size = '1000x1100'
  const media = [demoMedia('1', 'lamp-before.png'), demoMedia('2', 'lamp-after.png')]
  await service().make({ packet: demoPacket({ recommendation: quiet }), media }, fetchMedia)
  expect(clips[0]).toContain('960:960')
})

it('closes a picture clip when any of its pictures can no longer be opened', async () => {
  const media = [demoMedia('1', 'lamp-before.png'), demoMedia('2', 'lamp-after.png')]
  const made = service()
  await made.make({ packet: demoPacket({ recommendation: quiet }), media }, fetchMedia)
  const closed = [media[0]!, demoMedia('2', 'lamp-after.png', { access: 'inaccessible', access_reason: 'Permission was removed' })]
  expect(made.chapters('DEMO-1', 'pkt-1', closed)[0]).toMatchObject({ current: false, media_url: null, fallback_reason: 'access_denied' })
})

it('continues after an interruption without a double or half clip', async () => {
  const moments = { 5001: [{ at_s: 20, label: 'Menu', source: 'demo' }, { at_s: 60, label: 'Lamp', source: 'demo' }] }
  stopAfter = 1
  const first = await service().make(demoContext({ moments }), fetchMedia)
  expect(first.chapters.some(item => item.fallback_reason === 'render_failed')).toBe(true)
  stopAfter = Infinity
  const second = await service().make(demoContext({ moments }), fetchMedia)
  expect(second.chapters.map(item => [item.title, item.current])).toEqual([['At 0:12', true], ['Menu', true], ['Lamp', true]])
  const kept = readdirSync(join(dir, 'out', 'clips')).filter(name => name.endsWith('.mp4'))
  expect(kept).toHaveLength(second.chapters.length)
  expect(new Set(second.chapters.map(item => item.media_id)).size).toBe(second.chapters.length)
})

it('keeps the stated limit out of observed measurements', async () => {
  files['run.txt'] = 'Limit 100 ms. Actual 150 ms.'
  const packet = demoPacket({ findings: [finding('Limit 100 ms. Observed 150 ms.')] })
  const result = await service().make({ packet, media: [demoMedia('7', 'run.txt')] }, fetchMedia)
  expect(result.chapters[0]!.blocks![0]).toMatchObject({ format: 'measurement', rows: [{ observed: '150', threshold: '100 ms' }] })
})

it('only lifts the named blocker on an affirmative release', () => {
  const held = demoComment('1', 'Blocked by DEMO-91 and DEMO-92.')
  const hold = (text: string) => findHold(demoPacket({ evidence: [held, demoComment('2', text)] }))
  expect(hold('DEMO-91 is unblocked, but we are still blocked by DEMO-92.')?.waits_for).toBe('DEMO-92')
  expect(hold('DEMO-91 is not unblocked.')?.waits_for).toBe('DEMO-91')
})

it('keeps equal measurements separate and matches only the named limit', () => {
  const note = 'Startup limit 100 ms. Shutdown limit 500 ms. Shutdown took 400 ms.'
  const rows = findMeasurements(demoPacket(), [finding(note), { ...finding('Startup limit 100 ms. Shutdown took 400 ms.'), criterion_id: 'AC-02' }], [demoMedia('7', 'run.txt')])
  expect(rows.map(row => row.expected)).toEqual(['500', null])
})
