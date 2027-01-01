import { FilmRail, MobileFilm } from './MobileFilm'
import { displayedVersion, Feedback } from './Feedback'
import { cardDisplayTitle } from '../../shared/snipText'
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { TestRecordsBand } from './TestRecordsBand'
import { FindingText } from './FindingText'
import { FormatStage } from './FormatStage'
import { readSwipe, swipeAllowed } from './gestures'
import { Icon, ProtoIcon } from './icons'
import { ignoreKeyRepeat } from './tapGuard'
import { ContextAnchor, LinkedText, isSafeHttpUrl, sameOriginMediaUrl, sourceStateLabel } from './links'
import type { CardDetail, ChapterView } from './types'
import type { ReadingPlace } from './returnState'

export interface PlaybackSnapshot {
  chapterId: string | null
  playback?: 'original' | 'clip'
  recording?: string | null
  timeS: number
  playing: boolean
}

interface DetailViewProps {
  card: CardDetail
  gathering: boolean
  fromTopic?: boolean
  topic?: string | null
  topicLine?: string | null
  sample: boolean
  actionsEnabled: boolean
  /** Why this device may not decide. Shown in place of the buttons. */
  actionsNotice?: string | null
  changedMeanwhile: boolean
  stagedApproval: boolean
  restore: PlaybackSnapshot | null
  /** Where to open this card, after the page was loaded again. */
  place?: ReadingPlace | null
  busy: boolean
  actionError: string | null
  receiptMessage: ReactNode
  onClose: () => void
  onSkip: () => void
  onSendBack?: () => void
  onApprove: (undoable?: boolean) => void
  onStageApproval: () => void
  onOpenEvidence?: () => void
  onLeaveForEvidence: (snapshot: PlaybackSnapshot) => void
  onRestoreUsed: () => void
  onMakeSnip?: () => void
  pendingBanner?: ReactNode
  sessionAutoplay?: boolean
  onPlaybackStarted?: () => void
  soundMuted?: boolean
  onSoundChange?: (muted: boolean) => void
}

function firstSentence(text?: string | null): string | null {
  const clean = text?.trim()
  if (!clean) return null
  const match = clean.match(/^.+?[.!?](?=\s|$)/)
  return (match ? match[0] : clean).trim()
}

function stamp(t: number): string {
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
}

function runLabel(card: CardDetail): string | null {
  if (card.reviewRun.state === 'running') return 'Inspector is checking this card.'
  if (card.reviewRun.state === 'failed') return card.reviewRun.message ?? 'The Inspector run failed.'
  if (card.reviewRun.state === 'quota_exhausted') {
    return card.reviewRun.message ?? 'The model allowance is used up. Try again later.'
  }
  return card.reviewRun.message
}

export function DetailView({
  card,
  gathering,
  fromTopic = false,
  topic = null,
  topicLine = null,
  sample,
  actionsEnabled: enabled,
  actionsNotice: notice = null,
  changedMeanwhile,
  stagedApproval,
  restore,
  place = null,
  busy,
  actionError,
  receiptMessage,
  onClose,
  onSkip,
  onSendBack,
  onApprove,
  onStageApproval,
  onOpenEvidence,
  onLeaveForEvidence,
  onRestoreUsed,
  onMakeSnip,
  pendingBanner = null,
  sessionAutoplay = false,
  onPlaybackStarted,
  soundMuted = false,
  onSoundChange,
}: DetailViewProps) {
  const phoneQuery = '(max-width: 620px), (max-width: 960px) and (max-height: 500px) and (orientation: landscape)'
  const [phone, setPhone] = useState(() => window.matchMedia?.(phoneQuery).matches ?? false)
  const [fitWidth, setFitWidth] = useState(false)
  const [ratio, setRatio] = useState(0)
  const [cc, setCC] = useState(true)
  const [duration, setDuration] = useState(0)
  useEffect(() => {
    const query = window.matchMedia?.(phoneQuery)
    const resize = () => setPhone(query.matches)
    query?.addEventListener?.('change', resize)
    return () => query?.removeEventListener?.('change', resize)
  }, [])
  const stalePreparedClip = Boolean(card.stale && card.chapters.some(ch => ch.id === 'prepared'))
  const actionsNotice = notice === LIVE_ACTIONS_OFF_MESSAGE ? null : notice
  const actionsEnabled = enabled && !stalePreparedClip
  const showStillPreparing = gathering && !fromTopic && !card.stale && !card.fallbackLine && card.snipState !== 'fallback'
  const showArea = card.area && card.area !== 'Not recorded' &&
    card.area.trim().toLowerCase() !== card.workItem?.label.trim().toLowerCase()
  const showProblem = card.problem && card.problem !== 'Not recorded'
  const showRequest = card.askedFor && card.askedFor !== 'Not recorded'
  const canApprove = actionsEnabled && !gathering && !card.stale && !card.hold && Boolean(card.destination) && !busy
  const dialogRef = useRef<HTMLDialogElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const first = card.chapters.find(chapter => chapter.clipSrc) ?? card.chapters.find(chapter => chapter.originalSrc) ?? card.chapters[0]
  const defaultFile = (first ? first.clipSrc : card.media.clipSrc) ? 'clip' : 'original'
  const [chapterId, setChapterId] = useState(restore?.chapterId ?? first?.id ?? null)
  const [playback, setPlayback] = useState<'original' | 'clip'>(restore?.playback ?? defaultFile)
  const initialTime = restore?.timeS ?? (first?.clipSrc ? first.startS : first?.originalStartS ?? 0)
  const [timeS, setTimeS] = useState(initialTime)
  const [seek, setSeek] = useState<{ time: number; play: boolean; scroll?: boolean } | null>(
    restore ? null : { time: initialTime, play: !place?.scrollTop && (phone || (sessionAutoplay && defaultFile === 'clip')) },
  )
  const [player, setPlayer] = useState<'initial' | 'native' | 'blocked'>('initial')
  const [zoomed, setZoomed] = useState(false)
  const [enlarge, setEnlarge] = useState<{ src: string; label: string } | null>(null)
  const recordings = card.recordings.filter(item => sameOriginMediaUrl(item.src))
  const [recording, setRecording] = useState(restore?.recording ?? null)
  const [picture, setPicture] = useState(0)
  const [paused, setPaused] = useState(true)
  const [videoSize, setVideoSize] = useState<{ src: string; width: number; height: number } | null>(null)
  const [moreOpen, setMoreOpen] = useState(Boolean(place?.parts?.[0]))
  const heading = cardDisplayTitle({ ...card, line: topicLine?.trim() || card.line })
  const activeChapter = card.chapters.find(chapter => chapter.id === chapterId)
  const stills = activeChapter?.stills ?? []
  const still = !recording && playback === 'clip' ? stills[Math.min(stills.length - 1, Math.floor(timeS * stills.length / (activeChapter?.durationS || 1)))] : undefined
  const originalSrc = sameOriginMediaUrl(recording ?? (still ? null : activeChapter ? activeChapter.originalSrc : card.media.originalSrc))
  const recordingIndex = recordings.findIndex(item => sameOriginMediaUrl(item.src) === originalSrc)
  const hasOriginalRecording = Boolean(originalSrc && recordings.some(item => sameOriginMediaUrl(item.src) === originalSrc))
  const clipSrc = recording ? null : sameOriginMediaUrl(activeChapter ? activeChapter.clipSrc : card.media.clipSrc)
  const hasAnyClip = Boolean(clipSrc || card.chapters.some(ch => Boolean(sameOriginMediaUrl(ch.clipSrc))))
  const topContext = topic?.trim() || card.topicName?.trim() || ''
  const topLine = topContext ? `${card.id} · ${topContext}` : card.id
  const normEq = (a?: string | null, b?: string | null) =>
    Boolean(a && b && a.replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim().toLowerCase()
      === b.replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim().toLowerCase())
  const clipSentenceSource = card.finding.observation?.trim()
    || card.criteria.find(c => c.independentResult.trim())?.independentResult.trim()
    || card.criteria.find(c => c.workerReport.trim())?.workerReport.trim()
    || ''
  const findingCandidate = card.finding.observation?.trim()
    || (card.finding.unverifiedNote && !/^(Not checked yet\.|Checked before the card changed\.)$/.test(card.finding.unverifiedNote.trim())
      ? card.finding.unverifiedNote.trim() : '')
    || card.criteria.find(c => c.independentResult.trim())?.independentResult.trim()
    || card.criteria.find(c => c.workerReport.trim())?.workerReport.trim()
    || ''
  const mediaSrc = playback === 'clip' ? clipSrc ?? originalSrc : originalSrc ?? clipSrc
  useEffect(() => {
    setPlayer('initial')
    setPaused(true)
    if (videoRef.current) videoRef.current.muted = Boolean(soundMuted)
  }, [mediaSrc])
  useEffect(() => {
    if (videoRef.current) videoRef.current.muted = Boolean(soundMuted)
  }, [soundMuted])
  const play = (video: HTMLVideoElement) => {
    video.muted = Boolean(soundMuted)
    setPlayer('native')
    void video.play()?.catch(() => {
      if (videoRef.current === video && video.getAttribute('src') === mediaSrc) setPlayer('blocked')
    })
  }
  const [failure, setFailure] = useState<{ src: string; reason: string } | null>(null)
  const failed = failure && failure.src === mediaSrc ? failure.reason : null
  const sourceNotice = sourceStateLabel(card.media.sourceState)
  const fileFor = (chapter: CardDetail['chapters'][number]) =>
    (playback === 'clip' && chapter.clipSrc) || chapter.stills?.length || !chapter.originalSrc ? 'clip' : 'original'
  const chapterTime = (chapter: CardDetail['chapters'][number]) =>
    fileFor(chapter) === 'original' ? (chapter.originalStartS ?? chapter.startS) : chapter.startS
  const containsTime = (chapter: ChapterView, time: number) => {
    const start = chapterTime(chapter)
    const end = fileFor(chapter) === 'original' && chapter.originalEndS !== null
      ? chapter.originalEndS : start + chapter.durationS
    return time >= start && time < end
  }
  const clipTime = activeChapter && playback === 'original'
    ? timeS - (activeChapter.originalStartS ?? activeChapter.startS) + activeChapter.originalOffsetS : timeS
  const atTime = (item: { startS: number; endS: number }) => clipTime >= item.startS && clipTime < item.endS
  const silent = activeChapter?.silentStretches.find(atTime)
  const caption = activeChapter?.captions.find(atTime)?.text
  const cue = !silent ? activeChapter?.narrationCues.find(atTime)?.text : null
  const inChapter = activeChapter && containsTime(activeChapter, timeS)
  const preparedClip = activeChapter?.id === 'prepared'
  const spoken = recording || (!inChapter && activeChapter)
    ? null : cue ?? caption ?? silent?.reason ?? (preparedClip ? null : activeChapter?.decisiveMoment ?? card.media.caption)
  const track = playback === 'clip' && !recording && activeChapter?.cleanMedia
    ? activeChapter.narrationCues.length ? activeChapter.narrationCues : activeChapter.captions
    : []
  const currentCaption = track.find(atTime)?.text
  const subtitle = player === 'blocked' ? 'Press Play to listen.' : spoken
  const desktopCaption = playback !== 'clip' ? subtitle
    : activeChapter?.cleanMedia ? currentCaption
    : preparedClip || activeChapter?.cleanMedia === false ? null : subtitle
  const captionShownText = card.media.kind === 'video' && mediaSrc
    ? subtitle ?? activeChapter?.captions.map(c => c.text).join(' ') ?? activeChapter?.decisiveMoment ?? ''
    : ''
  const leadSentence = card.ownerNote?.lookingAt ? null : !hasAnyClip
    ? [topicLine?.trim(), card.line?.trim(), card.ownerNote?.got?.trim(), firstSentence(findingCandidate)]
        .find((text): text is string => Boolean(text && !normEq(text, heading))) ?? null
    : card.ownerNote?.got
      ? null
      : [topicLine?.trim(), card.line?.trim(), firstSentence(clipSentenceSource)]
          .find((text): text is string => Boolean(text && !normEq(text, heading) && !normEq(text, captionShownText))) ?? null
  const fallbackLine = card.fallbackLine?.trim() && !normEq(card.fallbackLine, leadSentence) && !normEq(card.fallbackLine, heading)
    ? card.fallbackLine.trim() : null
  const note = card.ownerNote
  const shownResult = note?.got && (note.lookingAt || ![leadSentence, heading, captionShownText].some(text => normEq(note.got, text)))
    ? note.got : null
  const shownQuestion = !card.finding.reservedQuestion && note?.question && (note.lookingAt || note.question.trim() !== 'Accept this?')
    ? note.question : null
  const versionText = hasAnyClip ? heading : [
    heading, leadSentence, fallbackLine, card.finding.reservedQuestion,
    note?.askedFor && 'You asked: ' + note.askedFor,
    shownResult && 'You got: ' + shownResult,
    note?.lookingAt && 'You are looking at: ' + note.lookingAt,
    note?.notPerfect && 'Doubt: ' + note.notPerfect,
    shownQuestion,
  ].filter(Boolean).join('\n\n')
  const formatBlocks = (activeChapter?.blocks ?? []).filter(
    (block) => block.format !== 'demonstration' || !(card.media.kind === 'video' && mediaSrc),
  )
  const localTime = Math.max(0, timeS - (activeChapter ? chapterTime(activeChapter) : 0))

  const pictures = card.pictures.filter(item => sameOriginMediaUrl(item.src))
  const extraMediaBehindMore = Boolean(
    (hasAnyClip && (pictures.length > 0 || recordings.length > 1))
    || (card.media.kind === 'video' && Boolean(mediaSrc) && (
      pictures.length > 0
      || recordings.length > 2
      || (recordings.length > 1 && Boolean(card.line || topicLine))
    )),
  )
  const leadPictures = extraMediaBehindMore ? [] : pictures
  const clipLabel = activeChapter?.narrated ? 'Narrated clip' : 'Clip'
  const noClipWords = fromTopic && !clipSrc
  const noClip = noClipWords ? null : activeChapter?.fallbackText
  const chapterNotes = noClipWords ? [] : card.chapterNotes.filter(note => note !== subtitle && note !== card.media.sourceNote &&
    !formatBlocks.some(block => block.summary === note) && note !== card.finding.remainingQuestion)
  const mediaLabel = hasAnyClip ? null
    : card.media.kind === 'video' && mediaSrc ? 'Verified result'
    : pictures.length > 6 && card.media.kind === 'image' ? null
    : recordings.length > 1 ? 'Recording'
    : pictures.length > 1 && card.media.kind === 'image' ? 'Picture' : card.media.label
  const shot = still ?? leadPictures[picture] ?? leadPictures[0]
  const shotSrc = sameOriginMediaUrl(shot?.src ?? null)
  const measuredSize = preparedClip && !recording && videoSize?.src === mediaSrc ? videoSize : null
  const sizedSource = [
    playback === 'clip' ? activeChapter : null,
    still,
    card.media,
    measuredSize,
  ].find(item => Boolean(item?.width && item.width > 0 && item.height && item.height > 0))
  const videoAspectRatio = sizedSource?.width && sizedSource?.height
    ? `${sizedSource.width} / ${sizedSource.height}`
    : '16 / 10'
  const tallClip = Boolean(preparedClip && !recording && sizedSource?.width && sizedSource?.height && sizedSource.height > sizedSource.width)
  const hasVisual = mediaSrc || shotSrc || formatBlocks.some(block =>
    block.format !== 'measurement' && block.format !== 'sequence')
  const missing = 'No recording or picture on this card.'
  const alternatives = recordings.filter(item => sameOriginMediaUrl(item.src) !== mediaSrc)
  const mediaMessage = failed ?? noClip ?? (sourceNotice || !hasVisual
    ? card.media.sourceNote ?? (card.media.sourceState === 'missing' ? missing : sourceNotice ?? missing)
    : null)
  const mobile = phone && card.media.kind === 'video' && !!mediaSrc && !mediaMessage && !still
  const hideMissingAbove = mediaMessage === missing && !failed && !(!sourceNotice && Boolean(originalSrc))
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
      setChapterId(restore.recording ? null : restore.chapterId ?? first?.id ?? null)
      setPlayback(restore.playback ?? defaultFile)
      setTimeS(restore.timeS)
      setSeek({ time: restore.timeS, play: restore.playing })
      onRestoreUsed()
    }
  }, [restore, onRestoreUsed, card.id])

  // Only another card starts at the top. Coming back from a link keeps the place, also when the page was loaded again.
  useEffect(() => {
    const body = dialogRef.current?.querySelector('.body')
    if (!body) return
    body.querySelectorAll('details').forEach((item, index) => { if (place?.parts?.[index]) item.open = true })
    const top = place?.scrollTop ?? 0
    const toPlace = () => { body.scrollTop = top }
    toPlace()
    if (!top) return
    // Pictures and clips get their height later. The place is kept until the owner scrolls.
    const listening = new AbortController()
    const stop = () => listening.abort()
    for (const event of ['load', 'loadedmetadata']) body.addEventListener(event, toPlace, { capture: true, signal: listening.signal })
    for (const event of ['pointerdown', 'wheel', 'keydown']) body.addEventListener(event, stop, { signal: listening.signal })
    return stop
  }, [card.id])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !seek) return
    video.currentTime = seek.time
    if (seek.scroll) (video.closest('figure') ?? video).scrollIntoView?.({ block: 'nearest' })
    if (seek.play) play(video)
    setSeek(null)
  }, [seek, mediaSrc])

  const sync = (next: number) => {
    setTimeS(next)
    const match = card.chapters.filter(chapter =>
      sameOriginMediaUrl(playback === 'clip' ? chapter.clipSrc : chapter.originalSrc) === mediaSrc &&
      containsTime(chapter, next),
    ).sort((a, b) => chapterTime(b) - chapterTime(a))[0]
    if (match) setChapterId(match.id)
  }

  const jump = (startS: number, id: string, file = playback, play = true, scroll = play) => {
    setFailure(null)
    setRecording(null)
    setPlayback(file)
    setChapterId(id)
    setTimeS(startS)
    setSeek({ time: startS, play, scroll })
  }

  const switchFile = (file: 'clip' | 'original') => {
    if (!activeChapter || playback === file) return
    const at = videoRef.current?.currentTime ?? timeS
    const start = activeChapter.originalStartS ?? activeChapter.startS
    const offset = activeChapter.originalOffsetS
    const end = activeChapter.originalEndS ?? start + activeChapter.durationS
    const elapsed = Math.min(end - start, Math.max(0, at - (file === 'original' ? offset : start)))
    const target = (file === 'original' ? start : offset) + elapsed
    jump(Math.max(0, target), activeChapter.id, file, !paused, false)
  }

  const skip = () => {
    if (!actionsEnabled || busy) return
    videoRef.current?.pause()
    onSkip()
  }

  const prose = (text: string) => <LinkedText text={text} onLeave={leaveForEvidence} />
  const formats = (
    <FormatStage
      blocks={formatBlocks}
      currentTime={localTime}
      paused={paused}
      onTimeUpdate={(next) => {
        const origin = activeChapter ? chapterTime(activeChapter) : 0
        jump(origin + next, activeChapter?.id ?? '')
      }}
      onOpenOriginal={block => {
        const source = block.format === 'measurement' ? block.rows.find(row => row.source_url)?.source_url :
          still ? still.src :
          block.format === 'before_after' ? block.after.media_url :
          block.format === 'reference_actual' ? block.actual.media_url :
          block.format === 'demonstration' ? block.jump_to_original_url : null
        if (block.format === 'demonstration' && originalSrc) switchFile('original')
        else if (source && isSafeHttpUrl(source)) {
          leaveForEvidence()
          window.open(source, '_blank', 'noopener,noreferrer')
        } else if (originalSrc) switchFile('original')
        else setMoreOpen(true)
      }}
      onEnlarge={(src, label) => {
        const safe = sameOriginMediaUrl(src)
        if (safe) setEnlarge({ src: safe, label })
      }}
    />
  )

  const outcome = showStillPreparing ? 'This card is still being prepared.' : !enabled ? (notice === LIVE_ACTIONS_OFF_MESSAGE ? notice : null) : card.stale ? 'Accept card waits until the new check finishes.' : card.destination ? (
              card.approvalText ?? <>Accepting moves this card to <b>{card.destination}</b></>
            ) : (
              card.approvalBlocker
                ?? (card.finding.questionIncomplete ? 'Accept card is off until Inspector asks again.' : null)
                ?? (card.finding.toFix ? 'This card cannot be accepted until the fix is made.' : null)
                ?? (card.finding.remainingQuestion ? 'This card needs an answer before it can be accepted.' : null)
                ?? 'Accept card is off because the next Jira step is missing.'
            )
  const film = mediaSrc && (
    <video
      onError={event => {
        if (mediaSrc === clipSrc && originalSrc && originalSrc !== clipSrc) switchFile('original')
        const code = event.currentTarget.error?.code
        const reason = code === 2 ? 'The recording could not be downloaded.' :
          code === 3 ? 'This device could not decode the recording.' : 'The recording is missing or cannot be opened.'
        setFailure({ src: mediaSrc, reason: card.media.sourceNote ?? reason })
      }}
      ref={videoRef}
      className={tallClip ? 'tall' : undefined}
      style={{ aspectRatio: videoAspectRatio }}
      playsInline
      controls={!mobile && player !== 'initial'}
      muted={Boolean(soundMuted)}
      preload="metadata"
      src={mediaSrc}
      poster={playback === 'clip' ? sameOriginMediaUrl(activeChapter?.poster ?? null) ?? undefined : undefined}
      aria-label={card.media.label}
      onSeeked={event => sync(event.currentTarget.currentTime)}
      onLoadedMetadata={event => {
        setDuration(event.currentTarget.duration)
        const { videoWidth, videoHeight } = event.currentTarget
        setRatio(videoWidth / videoHeight)
        if (preparedClip && !recording && mediaSrc && videoWidth > 0 && videoHeight > 0) {
          setVideoSize(videoHeight > videoWidth ? { src: mediaSrc, width: videoWidth, height: videoHeight } : null)
        }
      }}
      onTimeUpdate={event => sync(event.currentTarget.currentTime)}
      onPlay={() => {
        setPaused(false)
        setPlayer('native')
        onPlaybackStarted?.()
      }}
      onVolumeChange={event => {
        onSoundChange?.(event.currentTarget.muted)
      }}
      onPause={() => setPaused(true)}
      onEnded={event => {
        const start = card.chapters.find(chapter =>
          sameOriginMediaUrl(playback === 'clip' ? chapter.clipSrc : chapter.originalSrc) === mediaSrc)
        const replayAt = start ? chapterTime(start) : 0
        event.currentTarget.currentTime = replayAt
        sync(replayAt)
        setPaused(true)
        setPlayer('initial')
      }}
    />
  )
  const accept = canApprove ? () => onApprove(true) : undefined
  const sendBack = actionsEnabled && !busy && onSendBack ? () => {
    videoRef.current?.pause()
    onSendBack()
  } : undefined
  return (
    <dialog
      ref={dialogRef}
      className={mobile ? 'reading film-review' : 'reading'}
      aria-labelledby="title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onPointerDown={(event) => {
        if (mobile || !swipeAllowed(event.target, event.pointerType)) {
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
      {receiptMessage}
      {mobile ? <FilmRail close={onClose} captions={cc} toggleCC={track.length ? () => setCC(value => !value) : undefined}
        fitWidth={fitWidth} toggleWidth={ratio > 1 ? () => {
          setFitWidth(value => !value)
          dialogRef.current?.querySelector('.body')?.scrollTo({ top: 0 })
        } : undefined}
        muted={soundMuted} toggleSound={() => onSoundChange?.(!soundMuted)}
        accept={accept} skip={actionsEnabled && !busy ? skip : undefined} sendBack={sendBack} /> : <nav>
        {sample && <TestRecordsBand />}
        <div className="wrap">
          <small className="top-id">{topLine}</small>
          <button type="button" onKeyDown={ignoreKeyRepeat} onClick={onClose}>
            Close <Icon id="close" size={16} />
          </button>
        </div>
      </nav>}
      {pendingBanner}
      <section className="wrap body" onScroll={event => {
        const video = videoRef.current
        if (mobile && video && event.currentTarget.scrollTop > video.offsetHeight * 0.7) video.pause()
      }} onClickCapture={event => {
        if (!(event.target as Element).closest('.feedback') && (event.target as Element).closest('button, summary, video')) onOpenEvidence?.()
      }}>
        {mobile && <>
          <MobileFilm widthRatio={fitWidth && ratio > 1 ? ratio : undefined} title={card.preparedTitle || card.title} identity={topLine} outcome={actionsNotice || outcome}
            paused={paused} time={timeS} duration={duration} caption={cc ? currentCaption : null}
            toggle={() => {
              const video = videoRef.current
              if (video) { if (video.paused) play(video); else video.pause() }
            }}
            seek={seconds => {
              if (videoRef.current) videoRef.current.currentTime = seconds
              sync(seconds)
            }}
            accept={accept} sendBack={sendBack}>{film}</MobileFilm>
          {sample && <TestRecordsBand />}
          <small className="film-id">{topLine}</small>
        </>}
        {changedMeanwhile ? (
          <p className="question">This card changed. Take a fresh look before you decide.</p>
        ) : null}
        {actionError ? <p className="action-error">{actionError}</p> : null}
        <div className="card-layout">
          {(fromTopic && (!hasVisual || sourceNotice)) || (gathering && mediaMessage === missing) || hideMissingAbove ? null : <figure className="jump" id="visual">
            {mediaMessage ? (
              <p className="subtitle" role={failed ? 'alert' : undefined}>
                {mediaMessage}
                {failed && [...alternatives, ...pictures].map(item =>
                  <a key={item.src} href={item.src} target="_blank" rel="noopener noreferrer" onClick={leaveForEvidence}>{item.label}</a>)}
                {!sourceNotice && originalSrc && <> <a href={originalSrc} target="_blank" rel="noopener noreferrer"
                  onClick={leaveForEvidence}>Open original</a></>}
              </p>
            ) : <>
            {((card.media.chapterUnavailable && !noClipWords) || (clipSrc && failure?.src === clipSrc)) &&
              <p className="subtitle">The saved clip needs to be refreshed.</p>}
            {mediaLabel && <div className="ehead"><span className={mediaLabel === 'Verified result' ? 'mint' : undefined}>{mediaLabel}</span></div>}
            {hasAnyClip && card.voiceNotice && !noClipWords && card.media.kind === 'video' && mediaSrc ? <p className="source-state">{card.voiceNotice}</p> : null}
            {card.media.kind === 'video' && mediaSrc ? (
              <>
                {!extraMediaBehindMore && recordings.length > 1 && (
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
                {still && shotSrc && <a href={shotSrc} target="_blank" rel="noopener noreferrer" onClick={leaveForEvidence}>
                  Open original · {still.label}
                </a>}
                {hasOriginalRecording && clipSrc ? (
                  <div className="choices">
                    {(['clip', 'original'] as const).map(file => (
                      <button key={file} type="button" aria-pressed={playback === file}
                        className={playback === file ? 'active' : ''} onClick={() => switchFile(file)}>
                        {file === 'clip' ? clipLabel : 'Original recording'}
                      </button>
                    ))}
                  </div>
                ) : null}
                {preparedClip && card.stale && <p role="alert">This card changed after the clip was made. Decisions are disabled.</p>}
                {!mobile && <div className="viewer clip">
                  <div className="stage">
                    {player === 'initial' && (
                      <button className="play-clip" type="button" aria-label="Play clip with sound" onClick={() => {
                        const video = videoRef.current
                        if (!video) return
                        onPlaybackStarted?.()
                        play(video)
                      }}>
                        <Icon id="play" size={28} />
                      </button>
                    )}
                    {film}
                  </div>
                  {card.media.kind === 'video' && mediaSrc
                    ? <div className="subtitle caption-room">{desktopCaption}</div>
                    : null}
                </div>}
                {card.chapters.length > 1 ? (
                  <div className="chapters">
                    {card.chapters.map((chapter) => (
                      <button
                        key={chapter.id}
                        type="button"
                        className={inChapter && chapter.id === chapterId ? 'active' : ''}
                        disabled={!chapter.originalSrc && !chapter.clipSrc}
                        onClick={() => jump(chapterTime(chapter), chapter.id, fileFor(chapter))}
                      >
                        {chapter.originalStartS !== null && <b>{stamp(chapter.originalStartS)}</b>}
                        {chapter.title}
                      </button>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}
            {shot && shotSrc && card.media.sourceState === 'available' ? (
              <>
                {still ? null : leadPictures.length > 6 ? (
                  <div className="chapters picture-nav">
                    <button type="button" disabled={picture === 0} onClick={() => setPicture(picture - 1)}>Previous</button>
                    <span aria-live="polite">Picture {picture + 1} of {leadPictures.length}</span>
                    <button type="button" disabled={picture === leadPictures.length - 1} onClick={() => setPicture(picture + 1)}>Next</button>
                  </div>
                ) : leadPictures.length > 1 && <div className="choices numbered">
                  {leadPictures.map((item, i) => (
                    <button key={item.src} type="button" aria-pressed={i === picture}
                      className={i === picture ? 'active' : ''} onClick={() => setPicture(i)}>
                      {leadPictures.length > 2 ? `${i + 1} of ${leadPictures.length}` : item.label}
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
            {!(card.media.kind === 'video' && mediaSrc) && subtitle ? <div className="subtitle">{subtitle}</div> : null}
            {card.media.sourceNote && !noClipWords && card.media.sourceNote !== subtitle && !sourceNotice && card.media.kind !== 'none' ? <div className="subtitle">{card.media.sourceNote}</div> : null}
            {!hasAnyClip && formats}
            {chapterNotes.map(note => <p className="subtitle" key={note}>{prose(note)}</p>)}
            </>}
          </figure>}
          <div className="card-copy">
        <h2 id="title">{heading}</h2>
        {leadSentence ? <p className="lead">{prose(leadSentence)}</p> : null}
        {fallbackLine ? (
          <p className="subtitle fallback-line">{fallbackLine}</p>
        ) : null}
        {!fromTopic && card.secondLookRemark?.trim() ? (
          <section className="second-look-remark">
            <h3>Additional findings from the checks (not acceptance criteria)</h3>
            {card.secondLookRemark.split('\n').map((line, index) => <p className="subtitle" key={index}>{line}</p>)}
          </section>
        ) : null}
        {card.finding.reservedQuestion && <p className="owner-question">{card.finding.reservedQuestion}</p>}
        {card.shortReading ? (
          <p className="subtitle short-reading-note">checked on the short reading</p>
        ) : null}
        {card.ownerNote ? (
          <div className="owner-note">
            {card.ownerNote.askedFor ? <div><strong>You asked</strong><p>{prose(card.ownerNote.askedFor)}</p></div> : null}
            {shownResult ? <div><strong>You got</strong><p>{prose(shownResult)}</p></div> : null}
            {card.ownerNote.lookingAt ? <div><strong>You are looking at</strong><p>{prose(card.ownerNote.lookingAt)}</p></div> : null}
            {card.ownerNote.notPerfect ? <div><strong>Doubt</strong><p>{prose(card.ownerNote.notPerfect)}</p></div> : null}
            {shownQuestion ? <p className="owner-question">{shownQuestion}</p> : null}
          </div>
        ) : null}
        {actionsEnabled && !hasAnyClip && !gathering && !card.stale && onMakeSnip ? (
          <div className="detail-actions">
            <button
              type="button"
              className="mint"
              disabled={busy}
              onKeyDown={ignoreKeyRepeat}
              onClick={() => {
                videoRef.current?.pause()
                onMakeSnip()
              }}
            >
              <ProtoIcon id="film" />
              Make Snip
            </button>
          </div>
        ) : null}
        <details open={mobile || moreOpen}>
          <summary onClick={event => { event.preventDefault(); setMoreOpen(open => !open) }}>more</summary>
        {mobile || moreOpen ? <>
        {card.preparedTitle ? <p>{card.title}</p> : null}
        {(hasAnyClip || (card.media.kind === 'video' && Boolean(mediaSrc))) && recordingIndex >= 0 ? <p className="subtitle">{recordings[recordingIndex]?.label}</p> : null}
        {hasAnyClip && !mediaMessage && !sourceNotice && originalSrc && !formatBlocks.some(b => b.format === 'demonstration' || b.format === 'sequence') ? <p><a href={originalSrc} target="_blank" rel="noopener noreferrer" onClick={leaveForEvidence}>Open original</a></p> : null}
        {hasAnyClip && formats}
        <div className="crumb">
          {showArea && <span className="area">{card.area}</span>}
          {card.workItem ? (
            <>
              {showArea && <span> / </span>}
              <span className="area"><ContextAnchor link={card.workItem} onLeave={leaveForEvidence} /></span>
            </>
          ) : null}
          {(showArea || card.workItem) && <span> · </span>}
          <span className="card-key"><ContextAnchor link={card.cardLink} onLeave={leaveForEvidence} /></span>
        </div>
        {(showProblem || showRequest || card.fromCard) && (
          <div className="story">
            {card.fromCard && <div><strong>From the card</strong><p>{prose(card.fromCard)}</p></div>}
            {showProblem && <div>
              <strong>The problem</strong>
              <p>{prose(card.problem)}</p>
            </div>}
            {showRequest && <div>
              <strong>What we asked for</strong>
              <p>{prose(card.askedFor)}</p>
            </div>}
          </div>
        )}
        <div className="demo">
          <aside className="finding">
            {!fromTopic && runLabel(card) && <p className="source-state">{runLabel(card)}</p>}
            {fromTopic ? null : card.finding.form === 'recommend' ? (
              <>
                <h3>
                  Inspector <span className={card.finding.tone}>· {card.finding.recommendation}</span>
                </h3>
                {card.finding.observation && card.finding.observation.trim() !== leadSentence && <FindingText onLeave={leaveForEvidence} text={card.finding.observation} />}
              </>
            ) : (
              <>
                {card.finding.observation && card.finding.observation.trim() !== leadSentence && <>
                  <h3>What the tester saw</h3>
                  <FindingText onLeave={leaveForEvidence} tester text={card.finding.observation} />
                </>}
                <div className="review-note">
                  <h3>
                    Inspector <span className="gold">· Unverified</span>
                  </h3>
                  {card.finding.unverifiedNote && card.finding.unverifiedNote.trim() !== leadSentence && <FindingText onLeave={leaveForEvidence} text={card.finding.unverifiedNote} />}
                </div>
              </>
            )}
            {!fromTopic && card.finding.remainingQuestion && (!card.finding.reservedQuestion || card.finding.questionDetails.length
              || card.finding.whatWasDone || card.finding.approved || card.finding.openPoints.length) ? (
              <div className="question">
                <h3 className="gold">Your decision</h3>
                {!card.finding.reservedQuestion && <p>{prose(card.finding.remainingQuestion)}</p>}
                {([
                  ['What was said', card.finding.questionDetails.join('\n')],
                  ['What was done', card.finding.whatWasDone],
                  [card.finding.approved?.day ? `What you approved on ${card.finding.approved.day}` : 'What you approved', card.finding.approved?.text],
                  ['Also open', card.finding.openPoints.join('\n')],
                ] as const).map(([title, text]) => text && (
                  <div className="review-note" key={title}>
                    <h3>{title}</h3>
                    <FindingText onLeave={leaveForEvidence} tester text={text} />
                  </div>
                ))}
              </div>
            ) : null}
            {!fromTopic && card.finding.toFix && (
              <div className="review-note">
                <h3>What has to be fixed</h3>
                <p>{prose(card.finding.toFix)}</p>
              </div>
            )}
            {!fromTopic && card.finding.questionIncomplete && <p className="subtitle">{QUESTION_INCOMPLETE}</p>}
            {!fromTopic && card.finding.requestNote ? <p className="subtitle">Evidence requested · {prose(card.finding.requestNote)}</p> : null}
            {!fromTopic && card.finding.nextStep && <FindingText onLeave={leaveForEvidence} text={card.finding.nextStep} />}
            {!fromTopic && card.finding.testGap ? (
              <div className="testnote">
                <h3>
                  Test gap <span>· Non-blocking</span>
                </h3>
                <p>{prose(card.finding.testGap)}</p>
              </div>
            ) : null}
          </aside>
        </div>
        <details open={mobile || undefined}>
          <summary>
            Checks and evidence <small>{card.criteria.length} {card.criteria.length === 1 ? 'check' : 'checks'}</small>
          </summary>
          {!hasVisual && !sourceNotice && formats}
          <p>{card.criteria.length ? card.criteriaIntro : 'The card states no checks.'}</p>
          {card.criteria.map((item) => (
            <div className="check" key={item.id}>
              <small>{item.id}</small>
              <div>
                <b>{prose(item.expected)}</b>
                {item.workerReport && item.independentResult ? (
                  <>
                    <p><small>Worker report</small><br />{prose(item.workerReport)}</p>
                    <p><small>Independent result</small><br />{prose(item.independentResult)}</p>
                  </>
                ) : <p>{prose(item.workerReport || item.independentResult || (fromTopic ? '' : 'No result is recorded.'))}</p>}
                <small className={item.statusLabel === 'Verified' ? 'mint' : 'gold'}>{item.statusLabel}</small>
                {item.gap && item.gap !== item.workerReport && item.gap !== item.independentResult ? <p>{prose(item.gap)}</p> : null}
                {sourceStateLabel(item.sourceState) ? (
                  <p className="source-state">{sourceStateLabel(item.sourceState)}</p>
                ) : null}
                <div className="cite">
                  {item.citedTimeS !== null && card.chapters.some(chapter => chapter.criterionIds.includes(item.id) && !chapter.stills?.length && chapter.originalSrc) ? (
                    <button
                      type="button"
                      onClick={() => {
                        const citing = card.chapters.find((chapter) => chapter.criterionIds.includes(item.id) && !chapter.stills?.length && chapter.originalSrc)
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
                      {item.sourceUnavailableReason && (item.sourceLabel ? ' · ' : '') + item.sourceUnavailableReason}
                    </span>
                  )}
                  {item.proof.filter(link => !link.url || link.url !== item.sourceUrl).map(link => (
                    <ContextAnchor key={link.label + (link.url ?? '')} link={link} onLeave={leaveForEvidence} />
                  ))}
                </div>
              </div>
            </div>
          ))}
        </details>
        <details>
          <summary>Original design and background</summary>
          {card.background.map((line, index) => (
            <p key={`${index}-${line}`}>{prose(line)}</p>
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
          {card.sourceLine && <p>{card.sourceLine}</p>}
          {card.history.length > 0 && (
            <details className="source-history">
              <summary>Show all <small>Source history</small></summary>
              {card.history.map(entry => (
                <section key={entry.id}>
                  <b>{entry.title}</b>
                  {entry.description && <p>{prose(entry.description)}</p>}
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
        {card.ownerNote?.more ? <p>{prose(card.ownerNote.more)}</p> : null}
        {hideMissingAbove && !gathering ? <p className="subtitle">{missing}</p> : null}
        {extraMediaBehindMore ? (
          <div className="extra-media">
            {recordings.length > 1 ? (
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
            ) : null}
            {pictures.length > 0 && card.media.sourceState === 'available' ? (
              <>
                {pictures.length > 6 ? (
                  <div className="chapters picture-nav">
                    <button type="button" disabled={picture === 0} onClick={() => setPicture(picture - 1)}>Previous</button>
                    <span aria-live="polite">Picture {picture + 1} of {pictures.length}</span>
                    <button type="button" disabled={picture === pictures.length - 1} onClick={() => setPicture(picture + 1)}>Next</button>
                  </div>
                ) : pictures.length > 1 ? <div className="choices numbered">
                  {pictures.map((item, i) => (
                    <button key={item.src} type="button" aria-pressed={i === picture}
                      className={i === picture ? 'active' : ''} onClick={() => setPicture(i)}>
                      {pictures.length > 2 ? `${i + 1} of ${pictures.length}` : item.label}
                    </button>
                  ))}
                </div> : null}
                {pictures[picture] ?? pictures[0] ? (
                  <>
                    <div className="viewer">
                      <button className="shot" type="button" aria-label="Enlarge evidence" onClick={() => {
                        const item = pictures[picture] ?? pictures[0]!
                        const src = sameOriginMediaUrl(item.src)
                        if (src) setEnlarge({ src, label: item.label })
                      }}>
                        <img alt={(pictures[picture] ?? pictures[0])!.label} src={sameOriginMediaUrl((pictures[picture] ?? pictures[0])!.src) ?? undefined} loading="lazy" />
                      </button>
                    </div>
                    <div className="ehead">
                      <span>{(pictures[picture] ?? pictures[0])!.label}</span>
                      <button type="button" className="mint" onClick={() => {
                        const item = pictures[picture] ?? pictures[0]!
                        const src = sameOriginMediaUrl(item.src)
                        if (src) setEnlarge({ src, label: item.label })
                      }}>Enlarge</button>
                    </div>
                  </>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        {card.readAt ? <p>Last read {new Date(card.readAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</p> : null}
        </> : null}
        </details>
          </div>
        </div>
        {card.snipVersion === 'unknown' && !sample
          ? <small role="status">Preparing clip feedback…</small>
          : <Feedback subject={{ type: hasAnyClip ? 'snip' : 'summary', version: displayedVersion(card, versionText) }} />}
        {mobile && <button type="button" className="film-top"
          onClick={event => event.currentTarget.closest('.body')?.scrollTo({ top: 0, behavior: 'smooth' })}>↑ Back to video</button>}
      </section>
      {!mobile && <footer>
        <div className="wrap">
          <div className="transit">
            {outcome}
            {stagedApproval ? ' · Approval staged. Tap Accept card to confirm.' : ''}
          </div>
          {actionsNotice ? <p className="notice" role="status">{actionsNotice}</p> : <div className="rc">
            {actionsEnabled && onSendBack ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onKeyDown={ignoreKeyRepeat}
                onClick={() => {
                  videoRef.current?.pause()
                  onSendBack()
                }}
              >
                Send Back
              </button>
            ) : null}
            {actionsEnabled ? (
              <button className="btn" type="button" onClick={skip} onKeyDown={ignoreKeyRepeat} disabled={busy}>
                Skip
              </button>
            ) : null}
            {canApprove || (actionsEnabled && !card.hold && Boolean(card.destination) && busy) ? (
              <button className="btn green" type="button" onClick={() => onApprove()} onKeyDown={ignoreKeyRepeat} disabled={!canApprove}>
                Accept card
              </button>
            ) : null}
          </div>}
        </div>
      </footer>}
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
            <button className="icon" type="button" aria-label="Close panel" onKeyDown={ignoreKeyRepeat} onClick={() => setEnlarge(null)}>
              <Icon id="close" />
            </button>
          </div>
          <img className={zoomed ? 'big' : ''} src={enlarge.src} alt={enlarge.label} onClick={() => setZoomed(!zoomed)} />
        </dialog>
      ) : null}
    </dialog>
  )
}
