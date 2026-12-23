import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  getActiveNarrationCue,
  isTimeInSilentStretch,
  type EvidenceSummaryBlock,
  type PresentationBlock,
} from '../presentation'
import {
  DEFAULT_CLOSED_ACCESS_CHECKER,
  buildSourceJumpEvent,
  checkChapterAccessSyncOrPending,
  extractAllSourceEvidenceIds,
  sourceRestriction,
} from './access'
import { BeforeAfterView } from './formats/BeforeAfterView'
import { DemonstrationView, formatPlayerTime } from './formats/DemonstrationView'
import { EvidenceSummaryView } from './formats/EvidenceSummaryView'
import { MeasurementView } from './formats/MeasurementView'
import { ReferenceActualView } from './formats/ReferenceActualView'
import { SequenceView } from './formats/SequenceView'
import type {
  ChapterFallbackNotice,
  PlaybackAccessResult,
  PlayerChapterItem,
  TinSnipsPlayerHandle,
  TinSnipsPlayerProps,
} from './types'

function buildFallbackSummaryBlock(
  chapter: PlayerChapterItem,
  notice: ChapterFallbackNotice,
): EvidenceSummaryBlock {
  const existingSummary = chapter.chapter.blocks.find(
    (b): b is EvidenceSummaryBlock => b.format === 'evidence_summary',
  )
  const closed = notice.kind === 'access_denied' || notice.kind === 'stale_build'
  if (!closed && existingSummary) {
    return existingSummary
  }
  const fallbackReason: EvidenceSummaryBlock['fallback_reason'] =
    notice.kind === 'missing_media'
      ? 'missing_media'
      : notice.kind === 'render_failed'
        ? 'render_failed'
        : 'blocked_capture'

  return {
    block_id: `${chapter.chapter.chapter_id}-fallback`,
    format: 'evidence_summary',
    title: `${chapter.chapter.card_key} · ${chapter.title}`,
    summary: notice.reason,
    source_evidence_ids: extractAllSourceEvidenceIds(chapter),
    criterion_ids: chapter.chapter.criterion_ids,
    original_time_range: null,
    timed_captions: [],
    narration_cues: [],
    silent_stretches: [],
    evidence_categories: [],
    fallback_reason: fallbackReason,
    supported_claims: [],
    unresolved_checks: chapter.chapter.criterion_ids.map((cid) => ({
      criterion_id: cid,
      state: notice.kind === 'stale_build' ? 'stale' : notice.kind === 'access_denied' ? 'inaccessible' : 'missing',
      gap: notice.reason,
    })),
    sources: closed ? [] : [
      {
        evidence_id: extractAllSourceEvidenceIds(chapter)[0] ?? null,
        label: `Source (${chapter.build_revision ?? 'unknown build'})`,
        url: chapter.primary_source_url ?? null,
        access_note: notice.reason,
      },
    ],
    reconstruction_disclaimer:
      'Summary card shown instead of media playback; no synthetic demonstration is substituted.',
  }
}

export const TinSnipsPlayer = forwardRef<TinSnipsPlayerHandle, TinSnipsPlayerProps>(
  function TinSnipsPlayer(
    {
      chapters,
      initialChapterIndex = 0,
      initialTimeS = 0,
      initialPaused = true,
      initialCaptionsOn = true,
      accessChecker = DEFAULT_CLOSED_ACCESS_CHECKER,
      onSourceJump,
      onChapterChange,
      onTimeChange,
      onPausedChange,
      onCaptionsChange,
    },
    ref,
  ) {
    const safeInitialIdx = Math.max(0, Math.min(chapters.length - 1, initialChapterIndex))
    const [chapterIndex, setChapterIndex] = useState(safeInitialIdx)
    const [currentTime, setCurrentTime] = useState(Math.max(0, initialTimeS))
    const [paused, setPaused] = useState(initialPaused)
    const [captionsOn, setCaptionsOnState] = useState(initialCaptionsOn)

    const currentChapter = chapters[chapterIndex] ?? null

    const sourceKey = JSON.stringify([
      currentChapter?.chapter, currentChapter?.build_revision, currentChapter?.expected_build_revision,
      currentChapter?.primary_source_url, currentChapter?.access_policy_note, currentChapter?.fallback,
    ])
    const [checked, setChecked] = useState<{
      sourceKey: string
      checker: typeof accessChecker
      result: PlaybackAccessResult
    } | null>(null)

    useEffect(() => {
      if (!currentChapter) return
      let cancelled = false
      const finish = (result: PlaybackAccessResult) => {
        if (!cancelled) setChecked({ sourceKey, checker: accessChecker, result })
      }
      const fail = (err: unknown) => finish({
        allowed: false,
        reason: err instanceof Error ? err.message : 'Access check failed (closed).',
      })
      try {
        const { syncResult, promise } = checkChapterAccessSyncOrPending(currentChapter, accessChecker)
        if (syncResult) finish(syncResult)
        else {
          setChecked(null)
          promise?.then(finish, fail)
        }
      } catch (err) {
        fail(err)
      }
      return () => { cancelled = true }
    }, [currentChapter, accessChecker, sourceKey])

    const accessReady = checked?.sourceKey === sourceKey && checked.checker === accessChecker
    const currentAccess = accessReady
      ? checked.result
      : { allowed: false, reason: 'Checking playback access…' }
    const effectiveFallback: ChapterFallbackNotice | null = currentChapter && (
      sourceRestriction(currentChapter) ?? (currentAccess.allowed
        ? currentChapter.fallback ?? null
        : { kind: 'access_denied', reason: currentAccess.reason ?? 'Source access closed at playback.' })
    )

    const chapterDuration = Math.max(1, currentChapter?.duration_s ?? 15)

    const currentTimeRef = useRef(currentTime)
    const setTime = useCallback((time: number) => {
      currentTimeRef.current = time
      setCurrentTime(time)
    }, [])

    const updatePaused = useCallback(
      (nextPaused: boolean) => {
        setPaused(nextPaused)
        onPausedChange?.(nextPaused)
      },
      [onPausedChange],
    )

    useEffect(() => {
      if (!paused && (accessReady || !currentChapter) && (effectiveFallback || !currentChapter)) {
        updatePaused(true)
      }
    }, [paused, accessReady, effectiveFallback, currentChapter, updatePaused])

    const updateCaptions = useCallback(
      (nextOn: boolean) => {
        setCaptionsOnState(nextOn)
        onCaptionsChange?.(nextOn)
      },
      [onCaptionsChange],
    )

    const updateTime = useCallback(
      (nextTimeS: number) => {
        const clamped = Math.max(0, Math.min(chapterDuration, nextTimeS))
        setTime(clamped)
        if (currentChapter) {
          onTimeChange?.(clamped, currentChapter)
        }
      },
      [chapterDuration, currentChapter, onTimeChange, setTime],
    )

    const handleOpenOriginal = useCallback(
      (block?: PresentationBlock) => {
        if (!currentChapter) return
        const event = buildSourceJumpEvent(
          currentChapter,
          currentTimeRef.current,
          currentAccess,
          block,
        )
        onSourceJump?.(event)
      },
      [currentChapter, currentAccess, onSourceJump],
    )

    const selectChapter = useCallback(
      (nextIndex: number) => {
        if (nextIndex < 0 || nextIndex >= chapters.length) return
        const target = chapters[nextIndex]!
        setChapterIndex(nextIndex)
        setTime(0)
        onChapterChange?.(target, nextIndex)
      },
      [chapters, onChapterChange, setTime],
    )

    useEffect(() => {
      if (chapters.length && chapterIndex >= chapters.length) selectChapter(0)
    }, [chapters.length, chapterIndex, selectChapter])

    useImperativeHandle(
      ref,
      () => ({
        play: () => {
          if (!currentChapter || effectiveFallback) return
          updatePaused(false)
        },
        pause: () => updatePaused(true),
        seek: updateTime,
        restorePosition: (index: number, time: number, nextPaused: boolean) => {
          setChapterIndex(index)
          setTime(time)
          setPaused(nextPaused)
        },
        getCurrentChapter: () => currentChapter,
        getCurrentTime: () => currentTimeRef.current,
        setCaptionsOn: (on: boolean) => updateCaptions(on),
        openOriginal: (block?: PresentationBlock) => handleOpenOriginal(block),
      }),
      [
        effectiveFallback,
        updatePaused,
        updateTime,
        setTime,
        currentChapter,
        updateCaptions,
        handleOpenOriginal,
      ],
    )

    // Advance timeline cleanly for non-video formats or when media isn't driving timeupdate.
    useEffect(() => {
      if (paused || !currentChapter || effectiveFallback) return
      const hasPrimaryVideo = currentChapter.chapter.blocks.some(
        (b) => b.format === 'demonstration',
      )
      if (hasPrimaryVideo) return
      const id = window.setInterval(() => {
        const next = currentTimeRef.current + 0.5
        if (next >= chapterDuration) {
          updateTime(0)
          updatePaused(true)
        } else {
          updateTime(next)
        }
      }, 500)
      return () => window.clearInterval(id)
    }, [paused, currentChapter, effectiveFallback, chapterDuration, updateTime, updatePaused])

    // Compute active synchronized caption & narration cue (silent during silent_stretches).
    const activeCaptionText = useMemo(() => {
      if (!currentChapter) return null
      for (const block of currentChapter.chapter.blocks) {
        const cap = block.timed_captions.find(
          (c) => currentTime >= c.start_s && currentTime < c.end_s,
        )
        if (cap) return cap.text
      }
      return null
    }, [currentChapter, currentTime])

    const activeNarrationText = useMemo(() => {
      if (!currentChapter) return null
      if (currentChapter.chapter.blocks.some((block) =>
        isTimeInSilentStretch(block.silent_stretches, currentTime))) return null
      for (const block of currentChapter.chapter.blocks) {
        const cue = getActiveNarrationCue(block, currentTime)
        if (cue) return cue.text
      }
      return null
    }, [currentChapter, currentTime])

    if (!currentChapter) {
      return (
        <div
          className="rounded-xl border border-slate-800 bg-surface-panel p-4 text-center text-xs text-ink-mid"
          data-testid="tinsnips-player-empty"
        >
          No chapters available to play.
        </div>
      )
    }

    return (
      <div
        className="space-y-2.5 rounded-2xl border border-slate-700/80 bg-surface-base p-3"
        data-testid="tinsnips-player"
      >
        {/* Header: Card key, build, site/device, separate outcome, time & CC toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="font-mono text-xs font-bold text-primary"
              data-testid="player-card-key"
            >
              {currentChapter.chapter.card_key}
            </span>
            {currentChapter.build_revision && (
              <span
                className="rounded border border-slate-700 bg-surface-panel px-2 py-0.5 font-mono text-[10px] text-ink-high"
                data-testid="player-build-label"
              >
                Build {currentChapter.build_revision}
              </span>
            )}
            {currentChapter.site_or_device && (
              <span
                className="rounded border border-slate-700 bg-surface-panel px-2 py-0.5 text-[10px] text-ink-mid"
                data-testid="player-site-label"
              >
                {currentChapter.site_or_device}
              </span>
            )}
            {currentChapter.card_outcome_label && (
              <span
                className="rounded border border-slate-700 bg-surface-raised px-2 py-0.5 text-[10px] font-semibold text-ink-high"
                data-testid="player-outcome-label"
              >
                {currentChapter.card_outcome_label}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <span
              className="font-mono text-[11px] text-ink-mid"
              data-testid="player-time-display"
            >
              {formatPlayerTime(currentTime)} / {formatPlayerTime(chapterDuration)}
            </span>
            <button
              type="button"
              onClick={() => updateCaptions(!captionsOn)}
              aria-pressed={captionsOn}
              className="min-h-[34px] rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-[11px] font-semibold text-ink-high"
              data-testid="player-cc-btn"
            >
              {captionsOn ? 'CC On' : 'CC Off'}
            </button>
          </div>
        </div>

        {/* Opening: what was asked for */}
        <div
          className="rounded-lg border border-slate-800 bg-surface-panel px-2.5 py-1.5"
          data-testid="player-opening-intent"
        >
          <div className="text-[10px] font-semibold uppercase tracking-wide text-ink-low">
            What was asked for
          </div>
          <p className="text-xs font-medium text-ink-high">{currentChapter.intent}</p>
        </div>

        {/* Chapter switcher when multiple chapters/cards exist */}
        {chapters.length > 1 && (
          <div
            className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
            role="tablist"
            aria-label="Clip chapters"
            data-testid="player-chapters"
          >
            {chapters.map((ch, idx) => {
              const active = idx === chapterIndex
              return (
                <button
                  key={JSON.stringify([ch.chapter.card_key, ch.chapter.chapter_id])}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => selectChapter(idx)}
                  className={`min-h-[38px] shrink-0 rounded-lg border px-2.5 py-1 text-left text-[11px] ${
                    active
                      ? 'border-primary bg-primary/15 text-primary font-semibold'
                      : 'border-slate-800 bg-surface-panel text-ink-mid'
                  }`}
                  data-testid={`player-chapter-tab-${ch.chapter.card_key}-${ch.chapter.chapter_id}`}
                >
                  <span className="font-mono">{ch.chapter.card_key}</span>
                  {' · '}
                  <span>{ch.title}</span>
                </button>
              )
            })}
          </div>
        )}

        {/* Active presentation blocks OR honest fallback summary card */}
        {effectiveFallback ? (
          <div data-testid="player-fallback-card">
            <EvidenceSummaryView
              block={buildFallbackSummaryBlock(currentChapter, effectiveFallback)}
              fallbackOverride={effectiveFallback}
              accessAllowed={currentAccess.allowed}
              onOpenOriginal={(blk) => handleOpenOriginal(blk)}
            />
          </div>
        ) : (
          <div
            key={JSON.stringify([currentChapter.chapter.card_key, currentChapter.chapter.chapter_id, currentChapter.build_revision])}
            className="space-y-2.5"
            data-testid="player-blocks"
          >
            {currentChapter.chapter.blocks.map((block) => {
              switch (block.format) {
                case 'demonstration':
                  return (
                    <DemonstrationView
                      key={block.block_id}
                      block={block}
                      currentTime={currentTime}
                      paused={paused}
                      onTimeUpdate={updateTime}
                      onOpenOriginal={(blk) => handleOpenOriginal(blk)}
                    />
                  )
                case 'before_after':
                  return (
                    <BeforeAfterView
                      key={block.block_id}
                      block={block}
                      currentTime={currentTime}
                      paused={paused}
                      onOpenOriginal={(blk) => handleOpenOriginal(blk)}
                    />
                  )
                case 'reference_actual':
                  return (
                    <ReferenceActualView
                      key={block.block_id}
                      block={block}
                      onOpenOriginal={(blk) => handleOpenOriginal(blk)}
                    />
                  )
                case 'measurement':
                  return (
                    <MeasurementView
                      key={block.block_id}
                      block={block}
                      onOpenOriginal={(blk) => handleOpenOriginal(blk)}
                    />
                  )
                case 'sequence':
                  return (
                    <SequenceView
                      key={block.block_id}
                      block={block}
                      currentTime={currentTime}
                      onSeek={updateTime}
                      onOpenOriginal={(blk) => handleOpenOriginal(blk)}
                    />
                  )
                case 'evidence_summary':
                  return (
                    <EvidenceSummaryView
                      key={block.block_id}
                      block={block}
                      accessAllowed={currentAccess.allowed}
                      onOpenOriginal={(blk) => handleOpenOriginal(blk)}
                    />
                  )
              }
            })}
          </div>
        )}

        {/* Timed captions and narration cue strip */}
        {!effectiveFallback && captionsOn && (activeCaptionText || activeNarrationText) && (
          <div
            className="space-y-1 rounded-lg border border-slate-800 bg-surface-panel px-2.5 py-1.5 text-xs"
            data-testid="player-captions-strip"
          >
            {activeCaptionText && (
              <div className="text-ink-high" data-testid="player-caption-text">
                {activeCaptionText}
              </div>
            )}
            {activeNarrationText && (
              <div className="text-[11px] text-primary" data-testid="player-narration-text">
                {activeNarrationText}
              </div>
            )}
          </div>
        )}

        {/* Seek scrubber & transport controls (Play/Pause, Seek, Open original) */}
        <div className="space-y-1.5">
          <input
            type="range"
            min={0}
            max={chapterDuration}
            step={0.25}
            value={Math.min(chapterDuration, currentTime)}
            onChange={(e) => updateTime(Number(e.target.value))}
            aria-label="Seek clip timeline"
            className="w-full accent-cyan-400"
            data-testid="player-seek-input"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={Boolean(effectiveFallback)}
                onClick={() => updatePaused(!paused)}
                className="min-h-[38px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high disabled:opacity-50"
                data-testid="player-play-pause-btn"
              >
                {paused ? 'Play' : 'Pause'}
              </button>
              <button
                type="button"
                onClick={() => handleOpenOriginal()}
                className="min-h-[38px] rounded-lg border border-primary/50 bg-primary/10 px-3 text-xs font-semibold text-primary"
                data-testid="player-open-original-btn"
              >
                Open original
              </button>
            </div>
            <span className="text-[11px] text-ink-low">
              {currentAccess.allowed ? 'Source verified' : 'Access closed'}
            </span>
          </div>
        </div>

        {/* Closing: open question & proposed action (no review decision buttons) */}
        {(currentChapter.open_question || currentChapter.proposed_action) && (
          <div
            className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs"
            data-testid="player-closing-decision"
          >
            {currentChapter.open_question && (
              <div className="font-medium text-amber-100" data-testid="player-open-question">
                Open question: {currentChapter.open_question}
              </div>
            )}
            {currentChapter.proposed_action && (
              <div className="text-[11px] text-ink-high" data-testid="player-proposed-action">
                Proposed action: {currentChapter.proposed_action}
              </div>
            )}
          </div>
        )}
      </div>
    )
  },
)
