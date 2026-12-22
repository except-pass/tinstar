import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  InMemoryClipRegistry,
  assembleDailyReel,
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
