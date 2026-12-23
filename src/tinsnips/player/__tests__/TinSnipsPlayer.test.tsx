import { createRef, useState } from 'react'
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PRESENTATION_FIXTURE_V1 } from '../../presentation'
import {
  DailyReelPlayer,
  TinSnipsPlayer,
  type DailyReelBookmark,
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
    fireEvent.click(screen.getByTestId('player-chapter-tab-DEMO-4-ch-demo4-1'))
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
    fireEvent.click(screen.getByTestId('player-chapter-tab-DEMO-7-ch-demo7-1'))
    expect(screen.getByTestId('format-sequence-blk-demo7-seq')).toBeInTheDocument()
    expect(screen.getByTestId('player-build-label')).toHaveTextContent('Build v2.4.19')
    expect(screen.getByTestId('player-site-label')).toHaveTextContent('Demo Lab B')
    expect(screen.getByTestId('sequence-decisive-badge')).toBeInTheDocument()

    // Switch to DEMO-11 (evidence_summary)
    fireEvent.click(screen.getByTestId('player-chapter-tab-DEMO-11-ch-demo11-1'))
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

    fireEvent.click(screen.getByTestId('player-chapter-tab-DEMO-4-ch-demo4-1'))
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

describe('Playback boundaries', () => {
  it('opens the selected evidence and withholds claims and URLs after access or build changes', () => {
    const item = structuredClone(buildSampleChapters()[3]!)
    const summary = item.chapter.blocks[0]!
    if (summary.format !== 'evidence_summary') throw new Error('Expected evidence summary')
    summary.sources = ['first', 'second'].map((id) => ({
      evidence_id: id, label: id, url: './' + id, access_note: null,
    }))
    const jump = vi.fn()
    const props = { chapters: [item], onSourceJump: jump, accessChecker: allowAllAccess }
    const { rerender } = render(<TinSnipsPlayer {...props} />)
    fireEvent.click(screen.getAllByText('Open source')[1]!)
    expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({
      source_url: './second', source_evidence_ids: ['second'],
    }))
    rerender(<TinSnipsPlayer {...props} accessChecker={() => ({ allowed: false, reason: 'Revoked' })} />)
    expect(screen.queryByText(/Warm resume succeeds/)).toBeNull()
    expect(screen.queryByText('Open source')).toBeNull()
    for (const kind of ['access_denied', 'stale_build'] as const) {
      rerender(<TinSnipsPlayer {...props} chapters={[{ ...item, fallback: { kind, reason: 'Closed' } }]} />)
      expect(screen.queryByText('Source verified')).toBeNull()
      expect(screen.queryByText('Open source')).toBeNull()
      fireEvent.click(screen.getByTestId('player-open-original-btn'))
      expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({
        source_url: null, access_allowed: false, blocked_reason: 'Closed',
      }))
    }
  })

  it.each([0, 75])('seeks loaded media at offset %i while retaining original time', (offset) => {
    const item = structuredClone(buildSampleChapters()[1]!)
    const demo = item.chapter.blocks[0]!
    if (demo.format !== 'demonstration') throw new Error('Expected demonstration')
    demo.original_time_range = { start_s: 75, end_s: 82 }
    demo.media_start_s = offset
    const jump = vi.fn()
    render(<TinSnipsPlayer chapters={[item]} initialTimeS={2} accessChecker={allowAllAccess} onSourceJump={jump} />)
    const video = screen.getByTestId('demo-video') as HTMLVideoElement
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(offset + 2)
    video.currentTime = offset + 4
    fireEvent.timeUpdate(video)
    fireEvent.click(screen.getByTestId('player-open-original-btn'))
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ source_time_s: 79 }))
  })

  it('resets comparison controls across cards sharing chapter and block IDs', () => {
    const item = structuredClone(buildSampleChapters()[0]!)
    const comparison = item.chapter.blocks[0]!
    if (comparison.format !== 'before_after') throw new Error('Expected comparison')
    comparison.sync_playback = false
    comparison.original_time_range = { start_s: 22, end_s: 30 }
    comparison.default_mode = 'slider'
    const other = { ...item, chapter: { ...item.chapter, card_key: 'SECOND' } }
    render(<TinSnipsPlayer chapters={[item, other]} accessChecker={allowAllAccess} />)
    for (const side of ['before', 'after']) {
      const video = screen.getByTestId(`before-after-${side}-video`) as HTMLVideoElement
      fireEvent.loadedMetadata(video)
      expect(video.currentTime).toBe(22)
      expect(video.controls).toBe(true)
    }
    fireEvent.change(screen.getByTestId('before-after-slider-input'), { target: { value: 80 } })
    fireEvent.click(screen.getByRole('tab', { name: /SECOND/ }))
    expect(screen.getByTestId('before-after-slider-input')).toHaveValue('50')
  })

  it('silences a leading measurement cue during a later block’s original audio', () => {
    const item = structuredClone(buildSampleChapters()[1]!)
    item.chapter.blocks.reverse()
    item.chapter.blocks[0]!.narration_cues = [{ cue_id: 'cue', start_s: 0, end_s: 6, text: 'Measure.' }]
    render(<TinSnipsPlayer chapters={[item]} initialTimeS={3} accessChecker={allowAllAccess} />)
    expect(screen.queryByTestId('player-narration-text')).toBeNull()
  })

  it('restores late bookmarks and refuses to save a playing state for a closed chapter', () => {
    const chapters = buildSampleChapters()
    chapters[1]!.fallback = { kind: 'access_denied', reason: 'Unavailable' }
    const save = vi.fn()
    const props = {
      chapters, reelId: 'today', title: 'Today', totalDurationS: 31,
      coverageLabel: 'Four', accessChecker: allowAllAccess, onSaveBookmark: save,
    }
    const { rerender } = render(<DailyReelPlayer {...props} />)
    const bookmark = { reel_id: 'today', chapter_index: 1, time_s: 3, paused: true, updated_at: 'now' }
    rerender(<DailyReelPlayer {...props} initialBookmark={bookmark} />)
    expect(screen.getByTestId('player-card-key')).toHaveTextContent('DEMO-4')
    expect(screen.getByTestId('player-time-display')).toHaveTextContent('0:03')
    fireEvent.click(screen.getByTestId('daily-reel-resume-btn'))
    expect(screen.queryByTestId('daily-reel-pause-btn')).toBeNull()
    expect(save).not.toHaveBeenCalledWith(expect.objectContaining({ paused: false }))
    rerender(<DailyReelPlayer {...props} reelId="tomorrow" initialBookmark={bookmark} />)
    expect(screen.getByTestId('player-card-key')).toHaveTextContent('DEMO-1')
  })
})

it('keeps the video and viewing controls mounted when the parent echoes saved bookmarks', () => {
  const chapters = [buildSampleChapters()[1]!]
  const checker = vi.fn(allowAllAccess)
  function Parent() {
    const [bookmark, save] = useState<DailyReelBookmark | null>(null)
    return <DailyReelPlayer
      reelId="today" title="Today" totalDurationS={7} coverageLabel="One" chapters={chapters}
      initialBookmark={bookmark} onSaveBookmark={save} accessChecker={checker}
    />
  }
  render(<Parent />)
  const video = screen.getByTestId('demo-video') as HTMLVideoElement
  fireEvent.click(screen.getByTestId('demo-zoom-toggle'))
  fireEvent.click(screen.getByTestId('player-cc-btn'))
  fireEvent.click(screen.getByTestId('daily-reel-resume-btn'))
  video.currentTime = 2
  fireEvent.timeUpdate(video)
  fireEvent.click(screen.getByTestId('daily-reel-pause-btn'))
  expect(screen.getByTestId('demo-video')).toBe(video)
  expect(screen.getByTestId('player-time-display')).toHaveTextContent('0:02')
  expect(screen.getByTestId('demo-zoom-toggle')).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByTestId('player-cc-btn')).toHaveTextContent('CC Off')
  expect(checker).toHaveBeenCalledTimes(1)
})

it('saves zero when a non-video chapter resets and pauses in the same tick', () => {
  vi.useFakeTimers()
  try {
    const save = vi.fn()
    render(<DailyReelPlayer
      reelId="today" title="Today" totalDurationS={8} coverageLabel="One"
      chapters={[buildSampleChapters()[2]!]} accessChecker={allowAllAccess} onSaveBookmark={save}
      initialBookmark={{ reel_id: 'today', chapter_index: 0, time_s: 7.5, paused: false, updated_at: 'now' }}
    />)
    act(() => { vi.advanceTimersByTime(500) })
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ time_s: 0, paused: true }))
  } finally {
    vi.useRealTimers()
  }
})

it('opens the primary demonstration at the latest seek while preserving explicit block jumps', () => {
  const item = structuredClone(buildSampleChapters()[1]!)
  const [demo, measurement] = item.chapter.blocks
  if (demo?.format !== 'demonstration' || measurement?.format !== 'measurement') throw new Error('Expected mixed chapter')
  demo.original_time_range = { start_s: 75, end_s: 82 }
  measurement.rows[0]!.source_url = './metrics'
  item.chapter.blocks = [measurement, demo]
  const ref = createRef<TinSnipsPlayerHandle>()
  const jump = vi.fn()
  render(<TinSnipsPlayer ref={ref} chapters={[item]} accessChecker={allowAllAccess} onSourceJump={jump} />)
  act(() => {
    ref.current!.seek(3)
    ref.current!.openOriginal()
  })
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({
    block_id: demo.block_id, source_url: demo.jump_to_original_url, source_time_s: 78,
  }))
  act(() => ref.current!.openOriginal(measurement))
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({
    block_id: measurement.block_id, source_url: './metrics', source_time_s: 3,
  }))
})

it('uses the decisive moment only at zero and follows full recording playback after seeking', () => {
  const item = structuredClone(buildSampleChapters()[1]!)
  const demo = item.chapter.blocks[0]!
  if (demo.format !== 'demonstration') throw new Error('Expected demonstration')
  demo.original_time_range = null
  demo.jump_to_original_s = 2
  item.duration_s = 18
  const jump = vi.fn()
  render(<TinSnipsPlayer chapters={[item]} accessChecker={allowAllAccess} onSourceJump={jump} />)
  const video = screen.getByTestId('demo-video') as HTMLVideoElement
  fireEvent.loadedMetadata(video)
  expect(video.currentTime).toBe(0)
  fireEvent.click(screen.getByText('Original @ 0:02'))
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ source_time_s: 2 }))
  fireEvent.change(screen.getByTestId('player-seek-input'), { target: { value: '12' } })
  fireEvent.click(screen.getByText('Original @ 0:12'))
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ source_time_s: 12 }))
  fireEvent.click(screen.getByTestId('player-open-original-btn'))
  expect(jump).toHaveBeenNthCalledWith(3, expect.objectContaining({ source_time_s: 12 }))
})

it('jumps to the highlighted sequence step before, between and after timestamps', () => {
  const item = structuredClone(buildSampleChapters()[2]!)
  const sequence = item.chapter.blocks[0]!
  if (sequence.format !== 'sequence') throw new Error('Expected sequence')
  sequence.original_time_range = null
  const jump = vi.fn()
  const ref = createRef<TinSnipsPlayerHandle>()
  render(<TinSnipsPlayer ref={ref} chapters={[item]} accessChecker={allowAllAccess} onSourceJump={jump} />)
  for (const [time, step, stamp] of [[0, 2, 3.2], [0.4, 1, 0.4], [4, 2, 3.2], [7, 3, 6], [1, 1, 0.4]] as const) {
    act(() => ref.current!.seek(time))
    expect(screen.getByTestId(`sequence-step-step-${step}`)).toHaveAttribute('aria-current', 'step')
    fireEvent.click(screen.getByTestId(`sequence-open-original-${sequence.block_id}`))
    expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ source_time_s: stamp }))
  }
})
