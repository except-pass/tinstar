import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  InMemoryClipRegistry,
  assembleDailyReel,
  toPlayerChapters,
  produceClip,
  type FfmpegExecutor,
  type ProducerDirections,
} from '../index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-reel-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Private daily reel assembly (step d)', () => {
  it('assembles existing chapters without regenerating media, keeps cards separate, and honors privacy/staleness', async () => {
    const outDir = makeTempDir()
    const videoFile = join(outDir, 'demo.mp4')
    writeFileSync(videoFile, 'mp4-bytes')
    const ffmpegExec: FfmpegExecutor = async (args) => {
      writeFileSync(args[args.length - 1]!, 'poster')
      return { exitCode: 0, stderr: '' }
    }

    const registry = new InMemoryClipRegistry()
    const dir1: ProducerDirections = {
      card_key: 'DEMO-4',
      review_cycle_id: 'rc-4',
      build_revision: 'v2.4.18',
      evidence_version: 'ev-1',
      site_or_device: 'Demo Lab A',
      intent_line: 'Confirm audio continues when switching charts.',
      open_question: 'Any break at 0:08?',
      proposed_action: 'Inspector proposed: Owner review',
      chapters: [
        {
          chapter_id: 'ch-demo4',
          card_key: 'DEMO-4',
          title: 'Chart switch voice demo',
          criterion_ids: ['AC-01'],
          formats: ['demonstration'],
          source_evidence_ids: ['ev-4'],
          original_time_range: { start_s: 10, end_s: 28 },
        },
      ],
    }

    const dir2: ProducerDirections = {
      card_key: 'DEMO-11',
      review_cycle_id: 'rc-11',
      build_revision: 'v2.4.17',
      evidence_version: 'ev-1',
      site_or_device: 'Demo Lab B',
      intent_line: 'Confirm cold-start biometric prompt.',
      open_question: 'Missing video attachment.',
      proposed_action: 'Inspector proposed: Gather evidence',
      chapters: [
        {
          chapter_id: 'ch-demo11',
          card_key: 'DEMO-11',
          title: 'Missing cold-start video',
          criterion_ids: ['AC-03'],
          formats: ['evidence_summary'],
          source_evidence_ids: [],
          original_time_range: null,
        },
      ],
    }

    const res1 = await produceClip({
      directions: dir1,
      sources: [
        {
          evidence_id: 'ev-4',
          media_kind: 'video',
          local_path: videoFile,
          public_or_private_url: './media/demo.mp4',
          access: { status: 'available', reason: null },
        },
      ],
      registry,
      outputDir: outDir,
      ffmpegExec,
    })

    const res2 = await produceClip({
      directions: dir2,
      sources: [],
      registry,
      outputDir: outDir,
    })

    const reel = assembleDailyReel([res1.record, res2.record], {
      reelId: 'reel-2026-12-22',
      title: 'Private Daily Highlights',
      expectedRevisions: {
        'DEMO-11': { build_revision: 'v2.4.18' },
      },
      now: () => '2026-12-22T18:00:00Z',
    })

    expect(reel.private_only).toBe(true)
    expect(reel.outbound_notifications_enabled).toBe(false)
    expect(reel.mutates_cards).toBe(false)
    expect(reel.card_keys).toEqual(['DEMO-4', 'DEMO-11'])
    expect(reel.total_duration_s).toBe(36)
    expect(reel.coverage).toEqual({
      total_chapters: 2,
      playable_chapters: 1,
      fallback_chapters: 1,
      stale_chapters: 1,
      inaccessible_chapters: 0,
    })
    expect(reel.source_links[0]).toMatchObject({
      card_key: 'DEMO-4',
      build_revision: 'v2.4.18',
      site_or_device: 'Demo Lab A',
      source_url: './media/demo.mp4',
      access_allowed: true,
    })
    expect(reel.source_links[1]).toMatchObject({
      card_key: 'DEMO-11',
      build_revision: 'v2.4.17',
      site_or_device: 'Demo Lab B',
      source_url: null,
      access_allowed: false,
    })
    expect(reel.gaps[0]?.kind).toBe('stale_build')
  })
})

function twoCardClip() {
  const directions: ProducerDirections = {
    card_key: 'DEMO-1',
    review_cycle_id: 'cycle-1',
    evidence_version: 'proof-1',
    build_revision: 'build-1',
    site_or_device: 'Phone',
    intent_line: 'Review the first recording.',
    open_question: 'Is the sound clear?',
    proposed_action: 'Approve',
    chapters: [
      {
        chapter_id: 'demo',
        card_key: 'DEMO-1',
        title: 'First recording',
        criterion_ids: ['AC-1'],
        formats: ['demonstration'],
        source_evidence_ids: ['video'],
        original_time_range: { start_s: 0, end_s: 15 },
        card_outcome_label: 'Ready',
      },
      {
        chapter_id: 'demo',
        card_key: 'DEMO-2',
        review_cycle_id: 'cycle-2',
        evidence_version: 'proof-2',
        build_revision: 'build-2',
        site_or_device: 'Tablet',
        intent_line: 'Review the second recording.',
        open_question: 'Is the delay visible?',
        proposed_action: 'Request evidence',
        card_outcome_label: 'Pending',
        title: 'Second recording',
        criterion_ids: ['AC-1'],
        formats: ['demonstration'],
        source_evidence_ids: ['video'],
        original_time_range: { start_s: 5, end_s: 20 },
      },
    ],
  }
  const sources = directions.chapters.map(({ card_key }) => ({
    card_key,
    evidence_id: 'video',
    media_kind: 'video' as const,
    local_path: null,
    public_or_private_url: './media/' + card_key + '.mp4',
    access: { status: 'available' as const, reason: null },
  }))
  return { directions, sources, registry: new InMemoryClipRegistry(), outputDir: makeTempDir() }
}

describe('Two cards in one clip', () => {
  it('withholds all chapters for an absent card but scopes known revisions to their card', async () => {
    const { record } = await produceClip(twoCardClip())
    const missing = toPlayerChapters(record, { card_key: 'OTHER' })
    expect(missing).toHaveLength(2)
    for (const item of missing) {
      expect(item.fallback?.kind).toBe('stale_build')
      expect(item.primary_source_url).toBeNull()
    }
    const targeted = toPlayerChapters(record, { card_key: 'DEMO-2', build_revision: 'new' })
    expect(targeted[0]?.fallback).toBeNull()
    expect(targeted[1]?.fallback?.kind).toBe('stale_build')
  })


  it('withholds only the outdated chapter and preserves both cards’ review details', async () => {
    const input = twoCardClip()
    const { record } = await produceClip(input)
    expect(input.registry.getLatestForCard('DEMO-2')).toBe(record)
    expect(record.chapters[1]?.chapter.blocks[0]?.timed_captions[0]?.text)
      .toBe('Review the second recording.')
    expect(record.chapters[1]?.caption_vtt_path).not.toBe(record.chapters[0]?.caption_vtt_path)
    const reel = assembleDailyReel([record], {
      reelId: 'two', title: 'Two cards',
      expectedRevisions: { 'DEMO-2': { build_revision: 'build-3' } },
    })
    expect(reel.chapters[0]).toMatchObject({
      fallback: null, card_outcome_label: 'Ready', build_revision: 'build-1',
      primary_source_url: './media/DEMO-1.mp4',
    })
    expect(reel.chapters[1]).toMatchObject({
      fallback: { kind: 'stale_build', previous_build_revision: 'build-2', current_build_revision: 'build-3' },
      card_outcome_label: 'Pending', intent: 'Review the second recording.',
      open_question: 'Is the delay visible?', proposed_action: 'Request evidence',
    })
    expect(reel.source_links[1]).toMatchObject({
      site_or_device: 'Tablet', build_revision: 'build-2', source_url: null, access_allowed: false,
    })
    expect(reel.gaps.map((gap) => gap.card_key)).toEqual(['DEMO-2'])
  })

  it('keeps the second source playable when only the first is closed', async () => {
    const { record } = await produceClip({
      ...twoCardClip(),
      checkAccess: ({ card_key, evidence_ids }) => ({
        allowed: card_key === 'DEMO-2',
        reason: card_key === 'DEMO-1' ? 'Private recording' : null,
        inherited_from_evidence_ids: evidence_ids,
      }),
    })
    const reel = assembleDailyReel([record], { reelId: 'two', title: 'Two cards' })
    expect(reel.coverage).toMatchObject({ playable_chapters: 1, inaccessible_chapters: 1 })
    expect(reel.chapters[0]?.fallback).toEqual({ kind: 'access_denied', reason: 'Private recording' })
    expect(reel.source_links[0]).toMatchObject({ source_url: null, access_allowed: false })
    expect(reel.chapters[1]?.fallback).toBeNull()
    expect(reel.source_links[1]).toMatchObject({
      card_key: 'DEMO-2', source_url: './media/DEMO-2.mp4', access_allowed: true,
    })
  })

  it('reuses the first chapter when only the second card gets new proof', async () => {
    const input = twoCardClip()
    const { record } = await produceClip(input)
    input.directions.chapters[1]!.evidence_version = 'proof-3'
    const updated = await produceClip(input)
    expect(updated.regenerated_cards).toEqual(['DEMO-2'])
    expect(updated.record.chapters[0]?.caption_vtt_path).toBe(record.chapters[0]?.caption_vtt_path)
    const reel = assembleDailyReel([input.registry.get(record.clip_key)!], { reelId: 'two', title: 'Two cards' })
    expect(reel.gaps.map((gap) => gap.card_key)).toEqual(['DEMO-2'])
  })

  it('supersedes only the replaced card when new proof arrives separately', async () => {
    const input = twoCardClip()
    const { record } = await produceClip(input)
    const second = input.directions.chapters[1]!
    await produceClip({
      ...input,
      directions: { ...input.directions, ...second, evidence_version: 'proof-3',
        chapters: [{ ...second, evidence_version: 'proof-3' }] },
    })
    const original = input.registry.get(record.clip_key)!
    const reel = assembleDailyReel([original], { reelId: 'two', title: 'Two cards' })
    expect(reel.chapters[0]?.fallback).toBeNull()
    expect(reel.chapters[1]?.fallback?.kind).toBe('stale_build')
  })
})
