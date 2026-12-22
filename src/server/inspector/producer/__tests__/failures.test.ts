import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fixtures from '../../../../shared/fixtures/reviewPackets.v1.json'
import { reviewPacketSchema } from '../../../../shared/reviewPacket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  InMemoryClipRegistry,
  isClipCurrentForCard,
  produceClip,
  reconcileClipsForCards,
  toPlayerChapters,
  type FfmpegExecutor,
  type ProducerDirections,
  type ProducerSourceMedia,
} from '../index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-failures-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeCardInput(
  cardKey: string,
  videoPath: string,
  overrides: Partial<ProducerDirections> = {},
): { directions: ProducerDirections; sources: ProducerSourceMedia[] } {
  return {
    directions: {
      card_key: cardKey,
      review_cycle_id: `rc-${cardKey}`,
      build_revision: 'v2.4.18',
      evidence_version: 'ev-1',
      site_or_device: 'Demo Lab A',
      intent_line: `Verify ${cardKey} playback behavior.`,
      open_question: `Is ${cardKey} ready?`,
      proposed_action: 'Inspector proposed: Owner review',
      chapters: [
        {
          chapter_id: `ch-${cardKey}`,
          card_key: cardKey,
          title: `${cardKey} demo`,
          criterion_ids: ['AC-01'],
          formats: ['demonstration'],
          source_evidence_ids: [`ev-${cardKey}`],
          original_time_range: { start_s: 0, end_s: 16 },
          summary: `${cardKey} decisive behavior.`,
        },
      ],
      ...overrides,
    },
    sources: [
      {
        evidence_id: `ev-${cardKey}`,
        media_kind: 'video',
        local_path: videoPath,
        public_or_private_url: `./media/${cardKey}.mp4`,
        access: { status: 'available', reason: null },
      },
    ],
  }
}

describe('Inspector TinSnips failure, staleness, and selective regeneration (step c)', () => {
  it('shows honest summary cards for missing media, failed ffmpeg render, changed access, and changed build', async () => {
    const outDir = makeTempDir()
    const registry = new InMemoryClipRegistry()
    const missingDir = makeCardInput('DEMO-11', '', {
      chapters: [
        {
          chapter_id: 'ch-missing',
          card_key: 'DEMO-11',
          title: 'Missing cold-start video',
          criterion_ids: ['AC-03'],
          formats: ['demonstration'],
          source_evidence_ids: ['ev-missing'],
          original_time_range: null,
        },
      ],
    })
    const missingRes = await produceClip({
      directions: missingDir.directions,
      sources: [],
      registry,
      outputDir: outDir,
    })
    expect(missingRes.record.status).toBe('fallback')
    expect(missingRes.record.chapters[0]?.fallback_kind).toBe('missing_media')
    expect(missingRes.record.chapters[0]?.chapter.blocks[0]?.format).toBe('evidence_summary')

    // Render failure falls back cleanly instead of throwing or inventing proof
    const videoFile = join(outDir, 'bad.mp4')
    writeFileSync(videoFile, 'bad-bytes')
    const failExec: FfmpegExecutor = async () => ({
      exitCode: 1,
      stderr: 'Invalid data found when processing input',
    })
    const failedCard = makeCardInput('DEMO-12', videoFile)
    const failedRes = await produceClip({
      directions: failedCard.directions,
      sources: failedCard.sources,
      registry,
      outputDir: outDir,
      ffmpegExec: failExec,
    })
    expect(failedRes.record.status).toBe('fallback')
    expect(failedRes.record.chapters[0]?.fallback_kind).toBe('render_failed')
    expect(failedRes.record.chapters[0]?.fallback_reason).toContain('Poster extraction failed')

    // Changed access via injected checkAccess closes playback and keeps URLs null
    const okExec: FfmpegExecutor = async (args) => {
      writeFileSync(args[args.length - 1]!, 'ok')
      return { exitCode: 0, stderr: '' }
    }
    const deniedCard = makeCardInput('DEMO-13', videoFile)
    const deniedRes = await produceClip({
      directions: deniedCard.directions,
      sources: deniedCard.sources,
      registry,
      outputDir: outDir,
      ffmpegExec: okExec,
      checkAccess: () => ({
        allowed: false,
        reason: 'Viewer permission revoked after review opened.',
        inherited_from_evidence_ids: ['ev-DEMO-13'],
      }),
    })
    expect(deniedRes.record.access_rule.allowed).toBe(false)
    expect(deniedRes.record.snip?.media_url).toBeNull()
    const deniedPlayerItems = toPlayerChapters(deniedRes.record)
    expect(deniedPlayerItems[0]?.fallback?.kind).toBe('access_denied')
    expect(deniedPlayerItems[0]?.primary_source_url).toBeNull()

    // Changed build renders an outdated clip unusable as current
    const readyCard = makeCardInput('DEMO-14', videoFile)
    const readyRes = await produceClip({
      directions: readyCard.directions,
      sources: readyCard.sources,
      registry,
      outputDir: outDir,
      ffmpegExec: okExec,
    })
    const currency = isClipCurrentForCard(readyRes.record, {
      card_key: 'DEMO-14',
      review_cycle_id: 'rc-DEMO-14',
      build_revision: 'v2.4.19',
      evidence_version: 'ev-1',
    })
    expect(currency.current).toBe(false)
    expect(currency.reason).toContain('v2.4.18')
    expect(currency.reason).toContain('v2.4.19')

    const staleItems = toPlayerChapters(readyRes.record, { build_revision: 'v2.4.19' })
    expect(staleItems[0]?.fallback?.kind).toBe('stale_build')
    expect(staleItems[0]?.primary_source_url).toBeNull()
  })

  it('regenerates only the card whose proof changed and leaves sibling clips untouched', async () => {
    const outDir = makeTempDir()
    const videoFile = join(outDir, 'shared.mp4')
    writeFileSync(videoFile, 'mp4-bytes')

    const ffmpegExec = vi.fn<FfmpegExecutor>(async (args) => {
      writeFileSync(args[args.length - 1]!, 'poster')
      return { exitCode: 0, stderr: '' }
    })

    const registry = new InMemoryClipRegistry()
    const cardA = makeCardInput('DEMO-1', videoFile)
    const cardB = makeCardInput('DEMO-4', videoFile)
    const cardC = makeCardInput('DEMO-7', videoFile)

    const initial = await reconcileClipsForCards([cardA, cardB, cardC], {
      registry,
      outputDir: outDir,
      ffmpegExec,
    })
    expect(initial.regenerated_cards).toEqual(['DEMO-1', 'DEMO-4', 'DEMO-7'])
    expect(initial.reused_cards).toEqual([])
    expect(ffmpegExec).toHaveBeenCalledTimes(3)

    const prevKeyB = initial.results[1]!.record.clip_key

    // New proof arrives ONLY for DEMO-4 (evidence_version changes)
    const updatedCardB = makeCardInput('DEMO-4', videoFile, {
      evidence_version: 'ev-2',
    })
    const afterProof = await reconcileClipsForCards([cardA, updatedCardB, cardC], {
      registry,
      outputDir: outDir,
      ffmpegExec,
    })
    expect(afterProof.regenerated_cards).toEqual(['DEMO-4'])
    expect(afterProof.reused_cards).toEqual(['DEMO-1', 'DEMO-7'])
    // Only 1 extra ffmpeg call for DEMO-4!
    expect(ffmpegExec).toHaveBeenCalledTimes(4)
    // Old DEMO-4 clip is marked superseded and never returned as current
    expect(registry.get(prevKeyB)?.status).toBe('superseded')
    expect(
      isClipCurrentForCard(registry.get(prevKeyB)!, {
        card_key: 'DEMO-4',
        review_cycle_id: 'rc-DEMO-4',
        build_revision: 'v2.4.18',
        evidence_version: 'ev-1',
      }).current,
    ).toBe(false)
  })
})

it('authorizes direct and packet evidence without media before exposing summary claims', async () => {
  const packet = reviewPacketSchema.parse(fixtures.packets[0])
  packet.findings[1]!.evidence_ids = ['unrelated']
  const { directions } = makeCardInput(packet.card_key, '')
  directions.chapters[0]!.formats = ['evidence_summary']
  directions.chapters[0]!.source_evidence_ids = ['direct']
  const input = { directions, sources: [], packet, registry: new InMemoryClipRegistry(), outputDir: makeTempDir() }
  const checkAccess = vi.fn(({ evidence_ids }: { evidence_ids: string[] }) => ({
    allowed: !evidence_ids.includes('ev-101-1'),
    reason: 'Restricted finding',
    inherited_from_evidence_ids: ['direct'],
  }))
  const denied = await produceClip({ ...input, checkAccess })
  expect(checkAccess).toHaveBeenCalledWith({
    card_key: packet.card_key, evidence_ids: ['direct', 'ev-101-1'], source_paths: [],
  })
  expect(denied.record.chapters[0]).toMatchObject({
    fallback_kind: 'access_denied',
    access_rule: { inherited_from_evidence_ids: ['direct', 'ev-101-1'] },
    chapter: { blocks: [{ supported_claims: [], timed_captions: [], sources: [] }] },
  })
  const allowed = await produceClip(input)
  expect(allowed.record.chapters[0]?.chapter.blocks[0]).toMatchObject({
    source_evidence_ids: ['direct', 'ev-101-1'],
    supported_claims: [{ text: packet.findings[0]!.note }],
  })
  packet.evidence[0]!.access = { status: 'inaccessible', reason: 'Closed' }
  expect((await produceClip(input)).record.chapters[0]?.fallback_kind).toBe('access_denied')
})
