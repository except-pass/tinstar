import { useEffect, useRef, useState } from 'react'
import { FormatStage } from './FormatStage'
import { readSwipe, swipeAllowed } from './gestures'
import { Icon } from './icons'
import { ContextAnchor, sameOriginMediaUrl, sourceStateLabel } from './links'
import { ThumbArt } from './thumb'
import type { CardDetail } from './types'

export interface PlaybackSnapshot {
  chapterId: string | null
  timeS: number
  playing: boolean
}

interface DetailViewProps {
  card: CardDetail
  sample: boolean
  actionsEnabled: boolean
  liveActionsNotice: string | null
  position: number
  total: number
  changedMeanwhile: boolean
  stagedApproval: boolean
  restore: PlaybackSnapshot | null
  busy: boolean
  actionError: string | null
  onClose: () => void
  onSkip: () => void
  onApprove: () => void
  onStageApproval: () => void
  onRefreshEvidence: () => void
  onLeaveForEvidence: (snapshot: PlaybackSnapshot) => void
  onRestoreUsed: () => void
  remainingApprovals: number
  onApproveRest: () => void
}

function stamp(t: number): string {
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
}

function silentAt(card: CardDetail, timeS: number, playback: 'original' | 'clip'): boolean {
  return card.chapters.some((chapter) =>
    chapter.silentStretches.some((stretch) => {
      const start = playback === 'original' ? stretch.startS : stretch.startS
      return timeS >= start && timeS < stretch.endS
    }),
  )
}

function runLabel(card: CardDetail, busy: boolean): string | null {
  if (busy || card.reviewRun.state === 'running') return 'Inspector is checking this card.'
  if (card.reviewRun.state === 'failed') return card.reviewRun.message ?? 'The Inspector run failed.'
  if (card.reviewRun.state === 'quota_exhausted') {
    return card.reviewRun.message ?? 'The model allowance is used up. Try again later.'
  }
  return card.reviewRun.message
}

export function DetailView({
  card,
  sample,
  actionsEnabled,
  liveActionsNotice,
  position,
  total,
  changedMeanwhile,
  stagedApproval,
  restore,
  busy,
  actionError,
  onClose,
  onSkip,
  onApprove,
  onStageApproval,
  onRefreshEvidence,
  onLeaveForEvidence,
  onRestoreUsed,
  remainingApprovals,
  onApproveRest,
}: DetailViewProps) {
  const canApprove = actionsEnabled && Boolean(card.destination) && !busy
  const dialogRef = useRef<HTMLDialogElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const [chapterId, setChapterId] = useState(restore?.chapterId ?? card.chapters[0]?.id ?? null)
  const [playback, setPlayback] = useState<'original' | 'clip'>('original')
  const [timeS, setTimeS] = useState(restore?.timeS ?? 0)
  const [enlarge, setEnlarge] = useState<{ src: string; label: string } | null>(null)
  const [paused, setPaused] = useState(true)
  const originalSrc = sameOriginMediaUrl(card.media.originalSrc)
  const clipSrc = sameOriginMediaUrl(card.media.clipSrc)
  const mediaSrc = playback === 'clip' ? clipSrc ?? originalSrc : originalSrc ?? sameOriginMediaUrl(card.media.src)
  const sourceNotice = sourceStateLabel(card.media.sourceState)
  const activeChapter = card.chapters.find((chapter) => chapter.id === chapterId) ?? card.chapters[0] ?? null
  const chapterTime = (chapter: (typeof card.chapters)[number]) =>
    playback === 'original' ? (chapter.originalStartS ?? chapter.startS) : chapter.startS
  const silent = activeChapter?.silentStretches.find((stretch) => timeS >= stretch.startS && timeS < stretch.endS) ?? null
  const caption = activeChapter?.captions.find((item) => timeS >= item.startS && timeS < item.endS)?.text ?? null
  const cue = silent ? null : activeChapter?.narrationCues.find((item) => timeS >= item.startS && timeS < item.endS)?.text ?? null
  const subtitle = cue ?? caption ?? (silent ? silent.reason : card.media.caption)
  const formatBlocks = (activeChapter?.blocks ?? []).filter(
    (block) => block.format !== 'demonstration' || !(card.media.kind === 'video' && mediaSrc),
  )
  const localTime = Math.max(0, timeS - (activeChapter ? chapterTime(activeChapter) : 0))

  const snapshot = (): PlaybackSnapshot => {
    const video = videoRef.current
    return {
      chapterId,
      timeS: video?.currentTime ?? restore?.timeS ?? 0,
      playing: video ? !video.paused : Boolean(restore?.playing),
    }
  }

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    setChapterId(restore?.chapterId ?? card.chapters[0]?.id ?? null)
    const video = videoRef.current
    if (video && restore) {
      video.currentTime = restore.timeS
      setTimeS(restore.timeS)
      if (restore.playing) void video.play().catch(() => undefined)
      else video.pause()
      onRestoreUsed()
    }
  }, [card.id, card.chapters, restore, onRestoreUsed])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const sync = () => {
      const next = video.currentTime
      setTimeS(next)
      const match = [...card.chapters].reverse().find((chapter) => next >= chapterTime(chapter))
      if (match) setChapterId(match.id)
      if (silentAt(card, next, playback) && playback === 'clip') video.muted = true
      else video.muted = false
    }
    video.addEventListener('timeupdate', sync)
    return () => video.removeEventListener('timeupdate', sync)
  }, [card, playback, mediaSrc])

  const jump = (startS: number, id: string) => {
    setChapterId(id)
    setTimeS(startS)
    const video = videoRef.current
    if (!video) return
    video.currentTime = startS
    void video.play().catch(() => undefined)
  }

  return (
    <dialog
      ref={dialogRef}
      className="reading"
      aria-labelledby="title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onPointerDown={(event) => {
        if (!swipeAllowed(event.target, event.pointerType)) {
          swipeStart.current = null
          return
        }
        swipeStart.current = { x: event.clientX, y: event.clientY }
      }}
      onPointerUp={(event) => {
        const start = swipeStart.current
        swipeStart.current = null
        if (!start) return
        if (!swipeAllowed(event.target, event.pointerType)) return
        const swipe = readSwipe(start.x, start.y, event.clientX, event.clientY)
        if (swipe === 'left') onSkip()
        if (swipe === 'right') onStageApproval()
      }}
      onPointerCancel={() => {
        swipeStart.current = null
      }}
    >
      <nav>
        <div className="wrap">
          <button type="button" onClick={onClose}>
            <Icon id="close" size={18} /> Queue
          </button>
          <span className="progress">
            {position} of {total}
          </span>
          {sample ? <small>Sample</small> : <small />}
        </div>
      </nav>
      <section className="wrap body">
        {changedMeanwhile ? (
          <p className="question">This card changed. Take a fresh look before you decide.</p>
        ) : null}
        {actionError ? <p className="action-error">{actionError}</p> : null}
        <div className="crumb">
          {card.area}
          {card.workItem ? (
            <>
              <span> / </span>
              <ContextAnchor link={card.workItem} onLeave={() => onLeaveForEvidence(snapshot())} />
            </>
          ) : null}
          <span> · </span>
          <ContextAnchor link={card.cardLink} onLeave={() => onLeaveForEvidence(snapshot())} />
        </div>
        <h2 id="title">{card.title}</h2>
        <div className="story">
          <div>
            <strong>The problem</strong>
            <p>{card.problem}</p>
          </div>
          <div>
            <strong>What we asked for</strong>
            <p>{card.askedFor}</p>
          </div>
        </div>
        <div className="demo">
          <figure className="jump" id="visual">
            <div className="ehead">
              <span>{card.media.label}</span>
              <button className="refresh" type="button" onClick={onRefreshEvidence} disabled={busy}>
                {busy ? 'Refreshing evidence…' : 'Refresh evidence'}
              </button>
            </div>
            {runLabel(card, busy) ? <p className="source-state">{runLabel(card, busy)}</p> : null}
            {card.voiceNotice ? <p className="source-state">{card.voiceNotice}</p> : null}
            {card.media.kind === 'video' && mediaSrc ? (
              <>
                {originalSrc && clipSrc ? (
                  <div className="choices">
                    <button
                      type="button"
                      className={playback === 'original' ? 'active' : ''}
                      onClick={() => setPlayback('original')}
                    >
                      Original recording
                    </button>
                    <button
                      type="button"
                      className={playback === 'clip' ? 'active' : ''}
                      onClick={() => setPlayback('clip')}
                    >
                      Narrated clip
                    </button>
                  </div>
                ) : null}
                <div className="viewer">
                  <video
                    ref={videoRef}
                    playsInline
                    controls
                    preload="metadata"
                    src={mediaSrc}
                    poster={sameOriginMediaUrl(card.media.poster) ?? undefined}
                    aria-label={card.media.label}
                    onPlay={() => setPaused(false)}
                    onPause={() => setPaused(true)}
                  />
                </div>
                {card.chapters.length > 0 ? (
                  <div className="chapters">
                    {card.chapters.map((chapter) => (
                      <button
                        key={chapter.id}
                        type="button"
                        className={chapter.id === chapterId ? 'active' : ''}
                        onClick={() => jump(chapterTime(chapter), chapter.id)}
                      >
                        <b>{stamp(chapterTime(chapter))}</b>
                        {chapter.title}
                      </button>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}
            {card.media.kind === 'image' ? (
              <div className="viewer">
                {mediaSrc ? (
                  <button className="shot" type="button" aria-label="Enlarge evidence" onClick={() => setEnlarge({ src: mediaSrc, label: card.media.label })}>
                    <img alt={card.media.label} src={mediaSrc} />
                  </button>
                ) : (
                  <ThumbArt seed={card.id} label={card.area} />
                )}
              </div>
            ) : null}
            {card.media.kind === 'metrics' && card.media.metrics ? (
              <div className="viewer metrics">
                {card.media.metrics.map((metric) => (
                  <span key={metric.label}>
                    <strong>{metric.value}</strong>
                    {metric.label}
                  </span>
                ))}
                {card.media.wideNote ? <span className="wide">{card.media.wideNote}</span> : null}
              </div>
            ) : null}
            {card.media.kind === 'none' || sourceNotice ? (
              <p className="source-state">{sourceNotice ?? card.media.sourceNote ?? 'No media is available for this card.'}</p>
            ) : null}
            {subtitle ? <div className="subtitle">{subtitle}</div> : null}
            {card.media.sourceNote && !sourceNotice ? <div className="subtitle">{card.media.sourceNote}</div> : null}
            <FormatStage
              blocks={formatBlocks}
              currentTime={localTime}
              paused={paused}
              onTimeUpdate={(next) => {
                const origin = activeChapter ? chapterTime(activeChapter) : 0
                jump(origin + next, activeChapter?.id ?? '')
              }}
              onOpenOriginal={() => setPlayback('original')}
              onEnlarge={(src, label) => setEnlarge({ src, label })}
            />
          </figure>
          <aside className="finding">
            {card.finding.form === 'recommend' ? (
              <>
                <h3>
                  Inspector <span className={card.finding.tone}>· {card.finding.recommendation}</span>
                </h3>
                <p>{card.finding.observation}</p>
              </>
            ) : (
              <>
                <h3>What the tester saw</h3>
                <p>{card.finding.testerSaw ?? card.finding.observation}</p>
                <div className="review-note">
                  <h3>
                    Inspector <span className="gold">· Unverified</span>
                  </h3>
                  <p>{card.finding.unverifiedNote}</p>
                </div>
              </>
            )}
            {card.finding.remainingQuestion ? (
              <div className="review-note">
                <div className="question">
                  <h3 className="gold">Your decision</h3>
                  <p>{card.finding.remainingQuestion}</p>
                </div>
              </div>
            ) : null}
            {card.finding.requestNote ? <p className="subtitle">{card.finding.requestNote}</p> : null}
            {card.finding.nextStep ? <p>{card.finding.nextStep}</p> : null}
            {card.finding.testGap ? (
              <div className="testnote">
                <h3>
                  Test gap <span>· Non-blocking</span>
                </h3>
                <p>{card.finding.testGap}</p>
              </div>
            ) : null}
          </aside>
        </div>
        <details>
          <summary>
            Acceptance criteria and evidence <small>{card.criteria.length} checks</small>
          </summary>
          <p>{card.criteriaIntro}</p>
          {card.criteria.map((item) => (
            <div className="check" key={item.id}>
              <small>{item.id}</small>
              <div>
                <b>{item.expected}</b>
                <p>
                  <small>Worker report</small>
                  <br />
                  {item.workerReport}
                </p>
                <p>
                  <small>Independent result</small>
                  <br />
                  {item.independentResult}
                </p>
                <small className={item.gap ? 'gold' : 'mint'}>{item.statusLabel}</small>
                {item.gap ? <p>{item.gap}</p> : null}
                {sourceStateLabel(item.sourceState) ? (
                  <p className="source-state">{sourceStateLabel(item.sourceState)}</p>
                ) : null}
                <div className="cite">
                  {item.citedTimeS !== null ? (
                    <button
                      type="button"
                      onClick={() => {
                        const citing = card.chapters.find((chapter) => chapter.criterionIds.includes(item.id))
                        jump(item.citedTimeS ?? 0, citing?.id ?? card.chapters[0]?.id ?? '')
                      }}
                    >
                      Play at {stamp(item.citedTimeS)}
                    </button>
                  ) : null}
                  {item.sourceUrl && sameOriginMediaUrl(item.sourceUrl) === null && item.sourceUrl.startsWith('http') ? (
                    <a
                      rel="noopener noreferrer"
                      target="_blank"
                      href={item.sourceUrl}
                      onClick={() => onLeaveForEvidence(snapshot())}
                    >
                      View source
                    </a>
                  ) : (
                    <span>
                      {item.sourceLabel}
                      {item.sourceUnavailableReason ? ` · ${item.sourceUnavailableReason}` : ''}
                    </span>
                  )}
                </div>
              </div>
            </div>
          ))}
        </details>
        <details>
          <summary>Original design and background</summary>
          {card.background.map((line, index) => (
            <p key={`${index}-${line}`}>{line}</p>
          ))}
          <div className="cite">
            {card.related.map((link, index) => (
              <ContextAnchor key={`${index}-${link.label}-${link.url ?? ''}`} link={link} onLeave={() => onLeaveForEvidence(snapshot())} />
            ))}
            <ContextAnchor link={card.cardLink} onLeave={() => onLeaveForEvidence(snapshot())} />
          </div>
        </details>
        <details>
          <summary>Implementation and sources</summary>
          <p>{card.sourceLine}</p>
          <div className="cite">
            {card.sources.map((link, index) => (
              <ContextAnchor key={`${index}-${link.label}-${link.url ?? ''}`} link={link} onLeave={() => onLeaveForEvidence(snapshot())} />
            ))}
          </div>
        </details>
      </section>
      <footer>
        <div className="wrap">
          <div className="transit">
            {card.destination ? (
              <>
                Approval moves this card to <b>{card.destination}</b>
              </>
            ) : (
              'No destination is recorded.'
            )}
            {!actionsEnabled ? ` · ${liveActionsNotice ?? 'Live actions are switched off.'}` : ''}
            {stagedApproval ? ' · Approval staged. Tap Approve to confirm.' : ''}
          </div>
          <div className="rc">
            {remainingApprovals > 0 ? (
              <button className="btn" type="button" onClick={onApproveRest} disabled={busy || !actionsEnabled}>
                Approve all {remainingApprovals}
              </button>
            ) : null}
            <button className="btn" type="button" onClick={onSkip} disabled={busy || !actionsEnabled}>
              Skip
            </button>
            <button className="btn green" type="button" onClick={onApprove} disabled={!canApprove}>
              <Icon id="yes" size={18} />
              Approve
            </button>
          </div>
        </div>
      </footer>
      {enlarge ? (
        <dialog
          id="sheet"
          className="zoom"
          open
          aria-label={enlarge.label}
          onCancel={(event) => {
            event.preventDefault()
            setEnlarge(null)
          }}
        >
          <div className="space">
            <h2>{enlarge.label}</h2>
            <button className="icon" type="button" aria-label="Close panel" onClick={() => setEnlarge(null)}>
              <Icon id="close" />
            </button>
          </div>
          <img src={enlarge.src} alt={enlarge.label} />
        </dialog>
      ) : null}
    </dialog>
  )
}
