import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findNarrationSilentOverlaps } from '../../../../tinsnips/presentation'
import {
  FileClipRegistry,
  InMemoryClipRegistry,
  NARRATION_VOICE_OPEN_POINT,
  computeClipCacheKey,
  produceClip,
  type FfmpegExecutor,
  type ProducerDirections,
  type ProducerSourceMedia,
} from '../index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-producer-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeDemoDirections(overrides: Partial<ProducerDirections> = {}): ProducerDirections {
  return {
    card_key: 'DEMO-4',
    review_cycle_id: 'rc-4-1',
    build_revision: 'v2.4.18',
    evidence_version: 'ev-ver-1',
    site_or_device: 'Demo Lab A',
    intent_line: 'Keep speech going while switching charts and answer about the latest chart.',
    open_question: 'Verify the transition at 0:08 has no audible glitch.',
    proposed_action: 'Inspector proposed: Owner review',
    chapters: [
      {
        chapter_id: 'ch-demo4-1',
        card_key: 'DEMO-4',
        title: 'Chart switch voice demo',
        criterion_ids: ['AC-01'],
        formats: ['demonstration'],
        source_evidence_ids: ['ev-demo4-video'],
        original_time_range: { start_s: 12, end_s: 34 },
        decisive_moment_s: 20,
        keep_original_audio: true,
        silent_stretches: [
          { start_s: 6, end_s: 14, reason: 'Original voice response judged directly.' },
        ],
        summary: 'User clicks Battery then Grid while voice continues smoothly.',
        card_outcome_label: 'Needs owner judgement',
      },
    ],
    ...overrides,
  }
}

describe('Inspector TinSnips producer (step b)', () => {
  it('computes a deterministic cache key and never makes the same clip twice', async () => {
    const outDir = makeTempDir()
    const sourceFile = join(outDir, 'sample-input.mp4')
    writeFileSync(sourceFile, 'fake-mp4-bytes')

    const ffmpegExec = vi.fn<FfmpegExecutor>(async (args) => {
      const output = args[args.length - 1]!
      writeFileSync(output, 'generated-artifact')
      return { exitCode: 0, stderr: '' }
    })

    const registry = new FileClipRegistry(join(outDir, 'registry.json'))
    const directions = makeDemoDirections()
    const sources: ProducerSourceMedia[] = [
      {
        evidence_id: 'ev-demo4-video',
        media_kind: 'video',
        local_path: sourceFile,
        public_or_private_url: './media/sample-input.mp4',
        has_original_audio: true,
        access: { status: 'available', reason: null },
      },
    ]

    const first = await produceClip({
      directions,
      sources,
      registry,
      outputDir: outDir,
      ffmpegExec,
      now: () => '2026-12-22T12:00:00Z',
    })

    expect(first.cache_hit).toBe(false)
    expect(first.record.status).toBe('ready')
    // Prefers original file with a time range (only extracts poster frame, no redundant video re-encode)
    expect(first.record.chapters[0]?.playback_mode).toBe('original_range')
    expect(first.record.chapters[0]?.media_url).toBe('./media/sample-input.mp4')
    expect(ffmpegExec).toHaveBeenCalledTimes(1)

    const vttPath = first.record.chapters[0]!.caption_vtt_path!
    const cuesPath = first.record.chapters[0]!.narration_cues_path!
    expect(existsSync(vttPath)).toBe(true)
    expect(existsSync(cuesPath)).toBe(true)
    const vttText = readFileSync(vttPath, 'utf8')
    expect(vttText).toContain('WEBVTT')
    expect(vttText).toContain('Keep speech going while switching charts and answer about the latest chart.')
    expect(vttText).toContain('Verify the transition at 0:08 has no audible glitch.')
    // Plain sentences only: no labels, separators, or pass claims on original-audio stretch
    expect(vttText).not.toMatch(/\b(?:Asked|Question|Proposed):|\[Original audio\]|·/i)
    expect(vttText).not.toContain('continues smoothly')
    expect(vttText).toContain('Listen to the original sound')

    // Narration stays silent during the original-audio silent stretch
    const demoBlock = first.record.chapters[0]!.chapter.blocks[0]!
    expect(findNarrationSilentOverlaps(demoBlock)).toEqual([])
    expect(first.record.narration_open_point).toBe(NARRATION_VOICE_OPEN_POINT)

    // Repeat with same card, review cycle, build, evidence version, and directions -> cache hit
    const second = await produceClip({
      directions,
      sources,
      registry,
      outputDir: outDir,
      ffmpegExec,
    })
    expect(second.cache_hit).toBe(true)
    expect(second.record.clip_key).toBe(first.record.clip_key)
    expect(ffmpegExec).toHaveBeenCalledTimes(1)

    // Key changes if build, review cycle, evidence version, or directions change
    const keyBase = computeClipCacheKey({
      card_key: directions.card_key,
      review_cycle_id: directions.review_cycle_id,
      build_revision: directions.build_revision,
      evidence_version: directions.evidence_version,
      directions,
    })
    const keyNewBuild = computeClipCacheKey({
      card_key: directions.card_key,
      review_cycle_id: directions.review_cycle_id,
      build_revision: 'v2.4.19',
      evidence_version: directions.evidence_version,
      directions,
    })
    expect(keyNewBuild).not.toBe(keyBase)
  })

  it('cuts a bounded clip only when required and keeps original timing', async () => {
    const outDir = makeTempDir()
    const sourceFile = join(outDir, 'capture.mov')
    writeFileSync(sourceFile, 'fake-mov-bytes')

    const ffmpegExec = vi.fn<FfmpegExecutor>(async (args) => {
      const output = args[args.length - 1]!
      writeFileSync(output, 'cut-mp4-or-png')
      return { exitCode: 0, stderr: '' }
    })

    const directions = makeDemoDirections({
      chapters: [
        {
          ...makeDemoDirections().chapters[0]!,
          cut_required: true,
          original_time_range: { start_s: 15, end_s: 42 },
        },
      ],
    })

    const res = await produceClip({
      directions,
      sources: [
        {
          evidence_id: 'ev-demo4-video',
          media_kind: 'video',
          local_path: sourceFile,
          public_or_private_url: './media/capture.mov',
          has_original_audio: true,
          access: { status: 'available', reason: null },
        },
      ],
      registry: new InMemoryClipRegistry(),
      outputDir: outDir,
      ffmpegExec,
    })

    expect(res.record.chapters[0]?.playback_mode).toBe('cut_clip')
    expect(res.record.chapters[0]?.media_url).toMatch(/\.mp4$/)
    // 1st call cuts clip, 2nd call extracts poster frame
    expect(ffmpegExec).toHaveBeenCalledTimes(2)
    expect(ffmpegExec.mock.calls[0]?.[0]).toContain('-t')
    expect(ffmpegExec.mock.calls[0]?.[0]).toContain('27.00')
  })

  it('writes three plain caption sentences and uses listen_for on original-audio stretches without labels or separators', async () => {
    const outDir = makeTempDir()
    const sourceFile = join(outDir, 'voice.mp4')
    writeFileSync(sourceFile, 'mp4-bytes')

    const ffmpegExec = vi.fn<FfmpegExecutor>(async (args) => {
      writeFileSync(args[args.length - 1]!, 'poster')
      return { exitCode: 0, stderr: '' }
    })

    const res = await produceClip({
      directions: makeDemoDirections({
        intent_line: 'Keep speaking while you click another chart.',
        open_question: 'Real footage, simulated review: Question: Listen for a break when the chart changes. · Proposed: Owner check',
        chapters: [
          {
            ...makeDemoDirections().chapters[0]!,
            listen_for: 'Listen for any cut or restart as the user clicks Grid then Battery.',
            what_to_check: 'Listen for a break as the chart changes, then check which chart is answered.',
          },
        ],
      }),
      sources: [
        {
          evidence_id: 'ev-demo4-video',
          media_kind: 'video',
          local_path: sourceFile,
          public_or_private_url: './media/voice.mp4',
          has_original_audio: true,
          access: { status: 'available', reason: null },
        },
      ],
      registry: new InMemoryClipRegistry(),
      outputDir: outDir,
      ffmpegExec,
    })

    const captions = res.record.chapters[0]!.chapter.blocks[0]!.timed_captions
    expect(captions.map((c) => c.text)).toEqual([
      'Keep speaking while you click another chart.',
      'Listen for any cut or restart as the user clicks Grid then Battery.',
      'Listen for a break as the chart changes, then check which chart is answered.',
    ])
  })

  it('inherits and enforces original access rules without opening inaccessible media', async () => {
    const outDir = makeTempDir()
    const ffmpegExec = vi.fn<FfmpegExecutor>(async () => ({ exitCode: 0, stderr: '' }))

    const res = await produceClip({
      directions: makeDemoDirections(),
      sources: [
        {
          evidence_id: 'ev-demo4-video',
          media_kind: 'video',
          local_path: '/nonexistent/private/video.mp4',
          public_or_private_url: null,
          access: { status: 'inaccessible', reason: 'Restricted to project reviewers.' },
        },
      ],
      registry: new InMemoryClipRegistry(),
      outputDir: outDir,
      ffmpegExec,
    })

    expect(ffmpegExec).not.toHaveBeenCalled()
    expect(res.record.access_rule.allowed).toBe(false)
    expect(res.record.status).toBe('fallback')
    expect(res.record.snip?.media_url).toBeNull()
    expect(res.record.chapters[0]?.fallback_kind).toBe('access_denied')
    expect(res.record.chapters[0]?.fallback_reason).toContain('Restricted to project reviewers')
  })
})
