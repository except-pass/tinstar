import { useEffect, useRef, useState } from 'react'
import { FindingText } from './FindingText'
import { FormatStage } from './FormatStage'
import { readSwipe, swipeAllowed } from './gestures'
import { Icon } from './icons'
import { ContextAnchor, isSafeHttpUrl, sameOriginMediaUrl, sourceStateLabel } from './links'
import type { CardDetail } from './types'

export interface PlaybackSnapshot {
  chapterId: string | null
  playback?: 'original' | 'clip'
  recording?: string | null
  timeS: number
  playing: boolean
}

interface DetailViewProps {
  card: CardDetail
  sample: boolean
  actionsEnabled: boolean
  position: number
  total: number
  changedMeanwhile: boolean
  stagedApproval: boolean
  restore: PlaybackSnapshot | null
  busy: boolean
  actionError: string | null
  receiptMessage: string | null
  refreshing: boolean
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
  position,
  total,
  changedMeanwhile,
  stagedApproval,
  restore,
  busy,
  actionError,
  receiptMessage,
  refreshing,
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
  const showArea = card.area && card.area !== 'Not recorded'
  const canApprove = actionsEnabled && !card.hold && Boolean(card.destination) && !busy
  const dialogRef = useRef<HTMLDialogElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const [chapterId, setChapterId] = useState(restore?.chapterId ?? card.chapters[0]?.id ?? null)
  const [playback, setPlayback] = useState<'original' | 'clip'>(restore?.playback ?? (card.media.originalSrc ? 'original' : 'clip'))
  const initialTime = restore?.timeS ?? card.chapters[0]?.originalStartS ?? card.chapters[0]?.startS ?? 0
  const [timeS, setTimeS] = useState(initialTime)
  const [seek, setSeek] = useState<{ time: number; play: boolean } | null>(
    restore ? null : { time: initialTime, play: false },
  )
  const [playHint, setPlayHint] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [enlarge, setEnlarge] = useState<{ src: string; label: string } | null>(null)
  const recordings = card.recordings.filter(item => sameOriginMediaUrl(item.src))
  const [recording, setRecording] = useState(restore?.recording ?? null)
  const [picture, setPicture] = useState(0)
  const [paused, setPaused] = useState(true)
  const activeChapter = card.chapters.find(chapter => chapter.id === chapterId)
  const originalSrc = sameOriginMediaUrl(recording ?? (activeChapter ? activeChapter.originalSrc : card.media.originalSrc))
  const recordingIndex = recordings.findIndex(item => sameOriginMediaUrl(item.src) === originalSrc)
  const clipSrc = recording ? null : sameOriginMediaUrl(activeChapter ? activeChapter.clipSrc : card.media.clipSrc)
  const mediaSrc = playback === 'clip' ? clipSrc ?? originalSrc : originalSrc ?? clipSrc
  const [failure, setFailure] = useState<{ src: string; reason: string } | null>(null)
  const failed = failure && failure.src === mediaSrc ? failure.reason : null
  const sourceNotice = sourceStateLabel(card.media.sourceState)
  const fileFor = (chapter: CardDetail['chapters'][number]) =>
    (playback === 'clip' && chapter.clipSrc) || !chapter.originalSrc ? 'clip' : 'original'
  const chapterTime = (chapter: CardDetail['chapters'][number]) =>
    fileFor(chapter) === 'original' ? (chapter.originalStartS ?? chapter.startS) : chapter.startS
  const clipTime = activeChapter ? timeS - chapterTime(activeChapter) + activeChapter.startS : timeS
  const atTime = (item: { startS: number; endS: number }) => clipTime >= item.startS && clipTime < item.endS
  const silent = activeChapter?.silentStretches.find(atTime)
  const caption = activeChapter?.captions.find(atTime)?.text
  const cue = !silent ? activeChapter?.narrationCues.find(atTime)?.text : null
  const inChapter = activeChapter && clipTime >= activeChapter.startS && clipTime < activeChapter.startS + activeChapter.durationS
  const subtitle = playHint ? 'Press Play to listen.' : recording || (!inChapter && activeChapter)
    ? null : cue ?? caption ?? silent?.reason ?? activeChapter?.decisiveMoment ?? card.media.caption
  const formatBlocks = (activeChapter?.blocks ?? []).filter(
    (block) => block.format !== 'demonstration' || !(card.media.kind === 'video' && mediaSrc),
  )
  const localTime = Math.max(0, timeS - (activeChapter ? chapterTime(activeChapter) : 0))

  const pictures = card.pictures.filter(item => sameOriginMediaUrl(item.src))
  const mediaLabel = failed ? 'No media'
    : playback === 'clip' && clipSrc ? 'Narrated clip'
    : recordings.length > 1 ? 'Recording'
    : pictures.length > 1 && card.media.kind === 'image' ? 'Picture' : card.media.label
  const shot = pictures[picture] ?? pictures[0]
  const shotSrc = sameOriginMediaUrl(shot?.src ?? null)
  const leaveForEvidence = () => {
    const video = videoRef.current
    onLeaveForEvidence({
      chapterId,
      recording,
      playback,
      timeS: video?.currentTime ?? timeS,
      playing: video ? !video.paused : Boolean(restore?.playing),
    })
    video?.pause()
  }

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    if (restore) {
      setRecording(restore.recording ?? null)
      setChapterId(restore.recording ? null : restore.chapterId ?? card.chapters[0]?.id ?? null)
      setPlayback(restore.playback ?? (card.media.originalSrc ? 'original' : 'clip'))
      setTimeS(restore.timeS)
      setSeek({ time: restore.timeS, play: restore.playing })
      onRestoreUsed()
    }
  }, [restore, onRestoreUsed])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !seek) return
    video.currentTime = seek.time
    if (seek.play) {
      video.closest('figure')?.scrollIntoView?.({ block: 'nearest' })
      void video.play()?.catch(() => setPlayHint(true))
    }
    setSeek(null)
  }, [seek, mediaSrc])

  const sync = (next: number) => {
    setTimeS(next)
    const match = card.chapters.filter(chapter =>
      sameOriginMediaUrl(playback === 'clip' ? chapter.clipSrc : chapter.originalSrc) === mediaSrc &&
      next >= chapterTime(chapter) && next < chapterTime(chapter) + chapter.durationS,
    ).sort((a, b) => chapterTime(b) - chapterTime(a))[0]
    if (match) setChapterId(match.id)
  }

  const jump = (startS: number, id: string, file = playback, play = true) => {
    setFailure(null)
    setRecording(null)
    setPlayback(file)
    setChapterId(id)
    setTimeS(startS)
    setSeek({ time: startS, play })
  }

  const switchFile = (file: 'clip' | 'original') => {
    if (!activeChapter) return
    const origin = file === 'clip' ? activeChapter.startS : activeChapter.originalStartS ?? activeChapter.startS
    jump(origin + localTime, activeChapter.id, file, !paused)
  }

  const skip = () => {
    if (!actionsEnabled || busy) return
    videoRef.current?.pause()
    onSkip()
  }

  return (
    <dialog
      ref={dialogRef}
      className="reading"
      aria-labelledby="title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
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
        if (swipe === 'left') skip()
        if (swipe === 'right' && canApprove) onStageApproval()
      }}
      onPointerCancel={() => {
        swipeStart.current = null
      }}
    >
      {receiptMessage && <div className="toast" role="status">{receiptMessage}</div>}
      <nav>
        <div className="wrap">
          <button type="button" disabled={busy} onClick={onClose}>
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
          {showArea && card.area}
          {card.workItem ? (
            <>
              {showArea && <span> / </span>}
              <ContextAnchor link={card.workItem} onLeave={leaveForEvidence} />
            </>
          ) : null}
          {(showArea || card.workItem) && <span> · </span>}
          <ContextAnchor link={card.cardLink} onLeave={leaveForEvidence} />
        </div>
        <h2 id="title">{card.title}</h2>
        <div className="story">
          {card.problem && card.problem !== 'Not recorded' && (
            <div>
              <strong>The problem</strong>
              <p>{card.problem}</p>
            </div>
          )}
          <div>
            <strong>What we asked for</strong>
            <p>{card.askedFor}</p>
          </div>
        </div>
        <div className="demo">
          <figure className="jump" id="visual">
            <div className="ehead">
              <span>{mediaLabel}</span>
              {card.environment && <span>{card.environment}</span>}
            </div>
            {runLabel(card, refreshing) ? <p className="source-state">{runLabel(card, refreshing)}</p> : null}
            {card.voiceNotice ? <p className="source-state">{card.voiceNotice}</p> : null}
            {card.media.kind === 'video' && mediaSrc ? (
              <>
                {recordings.length > 1 && (
                  <div className="choices numbered">
                    {recordings.map((item, i) => (
                      <button key={item.src} type="button" aria-pressed={i === recordingIndex}
                        className={i === recordingIndex ? 'active' : ''} onClick={() => {
                          const chapter = card.chapters.find(entry => entry.originalSrc === item.src)
                          jump(chapter?.originalStartS ?? 0, chapter?.id ?? '', 'original', false)
                          if (!chapter) setRecording(item.src)
                        }}>
                        {recordings.length > 2 ? `${i + 1} of ${recordings.length}` : item.label}
                      </button>
                    ))}
                  </div>
                )}
                {originalSrc && clipSrc ? (
                  <div className="choices">
                    <button
                      type="button"
                      className={playback === 'original' ? 'active' : ''}
                      onClick={() => switchFile('original')}
                    >
                      Original recording
                    </button>
                    <button
                      type="button"
                      className={playback === 'clip' ? 'active' : ''}
                      onClick={() => switchFile('clip')}
                    >
                      Narrated clip
                    </button>
                  </div>
                ) : null}
                {failed ? (
                  <p className="source-state" role="alert">
                    {failed}{' '}
                    {originalSrc && <a href={originalSrc} target="_blank" rel="noopener noreferrer"
                      onClick={leaveForEvidence}>Open original</a>}
                  </p>
                ) : <div className="viewer">
                  <video
                    onError={event => {
                      const code = event.currentTarget.error?.code
                      const reason = code === 2 ? 'The recording could not be downloaded.' :
                        code === 3 ? 'This device could not decode the recording.' : 'The recording is missing or cannot be opened.'
                      setFailure({ src: mediaSrc, reason: card.media.sourceNote ?? reason })
                    }}
                    ref={videoRef}
                    playsInline
                    controls
                    preload="metadata"
                    src={mediaSrc}
                    poster={sameOriginMediaUrl(card.media.poster) ?? undefined}
                    aria-label={card.media.label}
                    onTimeUpdate={event => sync(event.currentTarget.currentTime)}
                    onPlay={() => { setPaused(false); setPlayHint(false) }}
                    onPause={() => setPaused(true)}
                  />
                </div>}
                {recordings.length > 1 && recordingIndex >= 0 && <div className="subtitle">{recordings[recordingIndex]?.label}</div>}
                {card.chapters.length > 0 ? (
                  <div className="chapters">
                    {card.chapters.map((chapter) => (
                      <button
                        key={chapter.id}
                        type="button"
                        className={inChapter && chapter.id === chapterId ? 'active' : ''}
                        disabled={!chapter.originalSrc && !chapter.clipSrc}
                        onClick={() => jump(chapterTime(chapter), chapter.id, fileFor(chapter))}
                      >
                        <b>{stamp(chapterTime(chapter))}</b>
                        {chapter.title}
                      </button>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}
            {shot && shotSrc && card.media.sourceState === 'available' ? (
              <>
                {pictures.length > 1 && <div className="choices numbered">
                  {pictures.map((item, i) => (
                    <button key={item.src} type="button" aria-pressed={i === picture}
                      className={i === picture ? 'active' : ''} onClick={() => setPicture(i)}>
                      {pictures.length > 2 ? `${i + 1} of ${pictures.length}` : item.label}
                    </button>
                  ))}
                </div>}
                <div className="viewer">
                  <button className="shot" type="button" aria-label="Enlarge evidence" onClick={() => setEnlarge({ src: shotSrc, label: shot.label })}>
                    <img alt={shot.label} src={shotSrc} />
                  </button>
                </div>
                <div className="ehead">
                  <span>{shot.label}</span>
                  <button type="button" className="mint" onClick={() => setEnlarge({ src: shotSrc, label: shot.label })}>Enlarge</button>
                </div>
              </>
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
            {subtitle && !failed ? <div className="subtitle">{subtitle}</div> : null}
            {card.media.sourceNote && !sourceNotice ? <div className="subtitle">{card.media.sourceNote}</div> : null}
            <FormatStage
              blocks={formatBlocks}
              currentTime={localTime}
              paused={paused}
              onTimeUpdate={(next) => {
                const origin = activeChapter ? chapterTime(activeChapter) : 0
                jump(origin + next, activeChapter?.id ?? '')
              }}
              onOpenOriginal={block => {
                const source = block.format === 'evidence_summary' ? block.sources[0]?.url :
                  block.format === 'measurement' ? block.rows.find(row => row.source_url)?.source_url :
                  block.format === 'before_after' ? block.after.media_url :
                  block.format === 'reference_actual' ? block.actual.media_url :
                  block.format === 'demonstration' ? block.jump_to_original_url : null
                if (source && isSafeHttpUrl(source)) {
                  leaveForEvidence()
                  window.open(source, '_blank', 'noopener,noreferrer')
                } else if (originalSrc) switchFile('original')
                else dialogRef.current?.querySelector('details')?.setAttribute('open', '')
              }}
              onEnlarge={(src, label) => {
                const safe = sameOriginMediaUrl(src)
                if (safe) setEnlarge({ src: safe, label })
              }}
            />
          </figure>
          <aside className="finding">
            {card.finding.form === 'recommend' ? (
              <>
                <h3>
                  Inspector <span className={card.finding.tone}>· {card.finding.recommendation}</span>
                </h3>
                <FindingText text={card.finding.observation} />
              </>
            ) : (
              <>
                <h3>What the tester saw</h3>
                <FindingText tester text={card.finding.testerSaw ?? card.finding.observation} />
                <div className="review-note">
                  <h3>
                    Inspector <span className="gold">· Unverified</span>
                  </h3>
                  {card.finding.unverifiedNote && <FindingText text={card.finding.unverifiedNote} />}
                </div>
              </>
            )}
            {card.finding.remainingQuestion ? (
              <div className="question">
                <h3 className="gold">Your decision</h3>
                <p>{card.finding.remainingQuestion}</p>
              </div>
            ) : null}
            {card.finding.requestNote ? <p className="subtitle">Evidence requested · {card.finding.requestNote}</p> : null}
            {card.finding.nextStep && <FindingText text={card.finding.nextStep} />}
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
            Acceptance criteria and evidence <small>{card.criteria.length} {card.criteria.length === 1 ? 'check' : 'checks'}</small>
          </summary>
          <button className="refresh" type="button" onClick={onRefreshEvidence} disabled={busy || refreshing || card.reviewRun.state === 'running'}>
            Refresh evidence
          </button>
          <p>{card.criteriaIntro}</p>
          {card.criteria.map((item) => (
            <div className="check" key={item.id}>
              <small>{item.id}</small>
              <div>
                <b>{item.expected}</b>
                {item.workerReport && item.independentResult ? (
                  <>
                    <p><small>Worker report</small><br />{item.workerReport}</p>
                    <p><small>Independent result</small><br />{item.independentResult}</p>
                  </>
                ) : <p>{item.workerReport || item.independentResult || 'No result is recorded.'}</p>}
                <small className={item.statusLabel === 'Verified' ? 'mint' : 'gold'}>{item.statusLabel}</small>
                {item.gap && item.gap !== item.workerReport && item.gap !== item.independentResult ? <p>{item.gap}</p> : null}
                {sourceStateLabel(item.sourceState) ? (
                  <p className="source-state">{sourceStateLabel(item.sourceState)}</p>
                ) : null}
                <div className="cite">
                  {item.citedTimeS !== null && card.chapters.some(chapter => chapter.criterionIds.includes(item.id) && chapter.originalSrc) ? (
                    <button
                      type="button"
                      onClick={() => {
                        const citing = card.chapters.find((chapter) => chapter.criterionIds.includes(item.id) && chapter.originalSrc)
                        jump(item.citedTimeS ?? 0, citing?.id ?? card.chapters[0]?.id ?? '', 'original')
                      }}
                    >
                      Play at {stamp(item.citedTimeS)}
                    </button>
                  ) : null}
                  {item.sourceUrl && item.sourceState === 'available' && isSafeHttpUrl(item.sourceUrl) ? (
                    <a
                      rel="noopener noreferrer"
                      target="_blank"
                      href={item.sourceUrl}
                      onClick={leaveForEvidence}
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
              <ContextAnchor key={`${index}-${link.label}-${link.url ?? ''}`} link={link} onLeave={leaveForEvidence} />
            ))}
            <ContextAnchor link={card.cardLink} onLeave={leaveForEvidence} />
          </div>
        </details>
        <details>
          <summary>Implementation and sources</summary>
          <p>{card.sourceLine}</p>
          {card.history.length > 0 && (
            <details className="source-history">
              <summary>Show all <small>Source history</small></summary>
              {card.history.map(entry => (
                <section key={entry.id}>
                  <b>{entry.title}</b>
                  <p>{entry.description}</p>
                  {entry.links.map((link, index) => (
                    <ContextAnchor key={index} link={link} onLeave={leaveForEvidence} />
                  ))}
                </section>
              ))}
            </details>
          )}
          <div className="cite">
            {card.sources.map((link, index) => (
              <ContextAnchor key={`${index}-${link.label}-${link.url ?? ''}`} link={link} onLeave={leaveForEvidence} />
            ))}
          </div>
        </details>
      </section>
      <footer>
        <div className="wrap">
          <div className="transit">
            {!actionsEnabled ? 'Read only. Live actions are off.' : card.destination ? (
              <>
                Approval moves this card to <b>{card.destination}</b>
              </>
            ) : (
              'No destination recorded.'
            )}
            {stagedApproval ? ' · Approval staged. Tap Approve to confirm.' : ''}
          </div>
          <div className="rc">
            {remainingApprovals > 0 ? (
              <button className="approveRest" type="button" onClick={onApproveRest} disabled={busy || !actionsEnabled}>
                Approve all {remainingApprovals}
              </button>
            ) : null}
            <button className="btn" type="button" onClick={skip} disabled={busy || !actionsEnabled}>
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
          ref={node => { if (node && !node.open) node.showModal() }}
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
          <img className={zoomed ? 'big' : ''} src={enlarge.src} alt={enlarge.label} onClick={() => setZoomed(!zoomed)} />
        </dialog>
      ) : null}
    </dialog>
  )
}
