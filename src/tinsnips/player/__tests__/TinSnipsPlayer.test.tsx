import { createRef } from 'react'
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PRESENTATION_FIXTURE_V1 } from '../../presentation'
import {
  DailyReelPlayer,
  TinSnipsPlayer,
  type PlaybackAccessChecker,
  type PlayerChapterItem,
  type SourceJumpEvent,
  type TinSnipsPlayerHandle,
} from '../index'

const allowAllAccess: PlaybackAccessChecker = () => ({
  allowed: true,
  reason: null,
})

function buildSampleChapters(): PlayerChapterItem[] {
  return PRESENTATION_FIXTURE_V1.overlays.map((overlay) => ({
    chapter: overlay.chapters[0]!,
    title: overlay.context.work_item.label,
    intent: overlay.context.original_design_intent,
    open_question: overlay.context.unresolved_summary,
    proposed_action: 'Inspector proposed: Owner review',
    build_revision: overlay.card_key === 'DEMO-7' ? 'v2.4.19' : 'v2.4.18',
    site_or_device: overlay.context.site_or_env,
    card_outcome_label:
      overlay.card_key === 'DEMO-11' ? 'Missing proof' : 'Needs owner judgement',
    duration_s: overlay.card_key === 'DEMO-4' ? 7 : 8,
    primary_source_url: overlay.context.takeaway_primary_links[0]?.url ?? null,
  }))
}

describe('TinSnips shared player', () => {
  it('defaults to closed access at playback and keeps inaccessible sources closed', () => {
    const chapters = buildSampleChapters()
    const jumps: SourceJumpEvent[] = []
    render(
      <TinSnipsPlayer
        chapters={chapters}
        onSourceJump={(ev) => jumps.push(ev)}
      />,
    )

    expect(screen.getByTestId('player-fallback-card')).toBeInTheDocument()
    expect(screen.getByTestId('evidence-summary-reason')).toHaveTextContent(
      /closed by default/i,
    )
    expect(screen.queryByTestId('format-before-after-blk-demo1-ba')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('player-open-original-btn'))
    expect(jumps).toHaveLength(1)
    expect(jumps[0]).toMatchObject({
      card_key: 'DEMO-1',
      access_allowed: false,
      source_url: null,
    })
    expect(jumps[0]?.blocked_reason).toMatch(/closed by default/i)
  })

  it('plays all six formats through one shared interface, silences narration on original audio, and jumps to original time', () => {
    const chapters = buildSampleChapters()
    // Offset DEMO-4 time range to start at 75s to verify mapping back to original source time.
    const demo4 = chapters.find((c) => c.chapter.card_key === 'DEMO-4')!
    const demo4Block = {
      ...demo4.chapter.blocks[0]!,
      original_time_range: { start_s: 75, end_s: 82 },
    }
    const chaptersWithRange = chapters.map((c) =>
      c.chapter.card_key === 'DEMO-4'
        ? { ...c, chapter: { ...c.chapter, blocks: [demo4Block, c.chapter.blocks[1]!] } }
        : c,
    )

    const ref = createRef<TinSnipsPlayerHandle>()
    const jumps: SourceJumpEvent[] = []

    render(
      <TinSnipsPlayer
        ref={ref}
        chapters={chaptersWithRange}
        accessChecker={allowAllAccess}
        onSourceJump={(ev) => jumps.push(ev)}
      />,
    )

    // Chapter 0 (DEMO-1): before_after + reference_actual
    expect(screen.getByTestId('format-before-after-blk-demo1-ba')).toBeInTheDocument()
    expect(screen.getByTestId('format-reference-actual-blk-demo1-ref')).toBeInTheDocument()
    expect(screen.getByTestId('player-opening-intent')).toHaveTextContent(/18px to 12px/i)
    expect(screen.getByTestId('player-open-question')).toBeInTheDocument()
    expect(screen.getByTestId('player-proposed-action')).toBeInTheDocument()

    // Switch Before/After modes (slider -> auto_wipe -> side_by_side)
    fireEvent.click(screen.getByTestId('before-after-mode-side_by_side'))
    expect(screen.getByTestId('before-after-side-by-side')).toBeInTheDocument()

    // Switch to DEMO-4: demonstration + measurement
    fireEvent.click(screen.getByTestId('player-chapter-tab-ch-demo4-1'))
    expect(ref.current?.getCurrentChapter()?.chapter.card_key).toBe('DEMO-4')
    expect(screen.getByTestId('format-demonstration-blk-demo4-demo')).toBeInTheDocument()
    expect(screen.getByTestId('format-measurement-blk-demo4-meas')).toBeInTheDocument()

    // Seek to 1.0s: narration cue is active
    act(() => {
      ref.current?.seek(1.0)
    })
    expect(ref.current?.getCurrentTime()).toBe(1.0)
    expect(screen.getByTestId('player-narration-text')).toHaveTextContent(
      /expired coupon code/i,
    )

    // Seek to 3.0s (inside silent_stretches 2..5): narration MUST be silent while original audio is judged
    act(() => {
      ref.current?.seek(3.0)
    })
    expect(screen.queryByTestId('player-narration-text')).not.toBeInTheDocument()
    expect(screen.getByTestId('silent-stretch-indicator')).toHaveTextContent(
      /original audio playing/i,
    )

    // Open original at local 3.0s -> maps to 75 + 3 = 78s on DEMO-4 with build + site preserved
    act(() => {
      ref.current?.openOriginal()
    })
    expect(jumps.at(-1)).toMatchObject({
      card_key: 'DEMO-4',
      chapter_id: 'ch-demo4-1',
      source_time_s: 78,
      build_revision: 'v2.4.18',
      site_or_device: 'Demo Lab A',
      access_allowed: true,
      source_url: './clips/snip-02.mp4',
    })

    // Toggle captions off via imperative handle
    act(() => {
      ref.current?.setCaptionsOn(false)
    })
    expect(screen.queryByTestId('player-captions-strip')).not.toBeInTheDocument()

    // Switch to DEMO-7 (sequence, separate build v2.4.19 and Demo Lab B)
    fireEvent.click(screen.getByTestId('player-chapter-tab-ch-demo7-1'))
    expect(screen.getByTestId('format-sequence-blk-demo7-seq')).toBeInTheDocument()
    expect(screen.getByTestId('player-build-label')).toHaveTextContent('Build v2.4.19')
    expect(screen.getByTestId('player-site-label')).toHaveTextContent('Demo Lab B')
    expect(screen.getByTestId('sequence-decisive-badge')).toBeInTheDocument()

    // Switch to DEMO-11 (evidence_summary)
    fireEvent.click(screen.getByTestId('player-chapter-tab-ch-demo11-1'))
    expect(screen.getByTestId('format-evidence-summary-blk-demo11-sum')).toBeInTheDocument()
  })

  it('refuses playback and shows an honest summary card when build changed or clip failed', () => {
    const chapters = buildSampleChapters()
    const outdatedChapter: PlayerChapterItem = {
      ...chapters[0]!,
      build_revision: 'v2.4.17',
      expected_build_revision: 'v2.4.18',
    }
    const failedChapter: PlayerChapterItem = {
      ...chapters[1]!,
      fallback: {
        kind: 'render_failed',
        reason: 'Source container unreadable during poster extraction.',
      },
    }

    const ref = createRef<TinSnipsPlayerHandle>()
    render(
      <TinSnipsPlayer
        ref={ref}
        chapters={[outdatedChapter, failedChapter]}
        accessChecker={allowAllAccess}
      />,
    )

    expect(screen.getByTestId('player-fallback-card')).toHaveTextContent(/Outdated clip/i)
    expect(screen.getByTestId('evidence-summary-reason')).toHaveTextContent(/v2\.4\.17.*v2\.4\.18/)
    expect(screen.queryByTestId('format-before-after-blk-demo1-ba')).not.toBeInTheDocument()
    expect(screen.getByTestId('player-play-pause-btn')).toBeDisabled()

    fireEvent.click(screen.getByTestId('player-chapter-tab-ch-demo4-1'))
    expect(screen.getByTestId('player-fallback-card')).toHaveTextContent(/Clip generation failed/i)
    expect(screen.getByTestId('evidence-summary-reason')).toHaveTextContent(/container unreadable/i)
  })

  it('supports DailyReelPlayer pause, resume from bookmark, and original source links without card writes', () => {
    const chapters = buildSampleChapters()
    const onSaveBookmark = vi.fn()
    const jumps: SourceJumpEvent[] = []

    render(
      <DailyReelPlayer
        reelId="reel-2026-12-22"
        title="Daily Review Highlights"
        chapters={chapters}
        totalDurationS={31}
        coverageLabel="4 cards covered"
        accessChecker={allowAllAccess}
        initialBookmark={{
          reel_id: 'reel-2026-12-22',
          chapter_index: 1,
          time_s: 3.0,
          paused: true,
          updated_at: '2026-12-22T12:00:00Z',
        }}
        onSaveBookmark={onSaveBookmark}
        onSourceJump={(ev) => jumps.push(ev)}
      />,
    )

    expect(screen.getByTestId('daily-reel-privacy-note')).toHaveTextContent(
      /sends no notifications and changes no card/i,
    )
    expect(screen.getByTestId('player-card-key')).toHaveTextContent('DEMO-4')
    expect(screen.getByTestId('daily-reel-resume-btn')).toHaveTextContent('Resume reel')

    fireEvent.click(screen.getByTestId('daily-reel-resume-btn'))
    expect(onSaveBookmark).toHaveBeenCalledWith(
      expect.objectContaining({
        reel_id: 'reel-2026-12-22',
        chapter_index: 1,
        time_s: 3.0,
        paused: false,
      }),
    )

    fireEvent.click(screen.getByTestId('daily-reel-pause-btn'))
    expect(onSaveBookmark).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reel_id: 'reel-2026-12-22',
        chapter_index: 1,
        paused: true,
      }),
    )

    fireEvent.click(screen.getByTestId('player-open-original-btn'))
    expect(jumps[0]).toMatchObject({
      card_key: 'DEMO-4',
      access_allowed: true,
    })
  })
})
