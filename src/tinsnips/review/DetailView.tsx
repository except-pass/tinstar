import { useEffect, useRef, useState } from 'react'
import { Icon } from './icons'
import { ContextAnchor, sameOriginMediaUrl, sourceStateLabel } from './links'
import { ThumbArt } from './thumb'
import type { CardDetail } from './types'

interface DetailViewProps {
  card: CardDetail
  sample: boolean
  liveActionsEnabled: boolean
  position: number
  total: number
  changedMeanwhile: boolean
  onClose: () => void
  onSkip: () => void
  onApprove: () => void
  onRefreshEvidence: () => void
}

function stamp(t: number): string {
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
}

export function DetailView({
  card,
  sample,
  liveActionsEnabled,
  position,
  total,
  changedMeanwhile,
  onClose,
  onSkip,
  onApprove,
  onRefreshEvidence,
}: DetailViewProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [chapterId, setChapterId] = useState(card.chapters[0]?.id ?? null)
  const mediaSrc = sameOriginMediaUrl(card.media.src)
  const sourceNotice = sourceStateLabel(card.media.sourceState)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    setChapterId(card.chapters[0]?.id ?? null)
  }, [card.id, card.chapters])

  const jump = (startS: number, id: string) => {
    setChapterId(id)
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
        <div className="crumb">
          {card.area}
          {card.workItem ? (
            <>
              <span> / </span>
              <ContextAnchor link={card.workItem} />
            </>
          ) : null}
          <span> · </span>
          <ContextAnchor link={card.cardLink} />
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
              <button className="refresh" type="button" onClick={onRefreshEvidence}>
                Refresh evidence
              </button>
            </div>
            {card.media.kind === 'video' && mediaSrc ? (
              <>
                <div className="viewer">
                  <video
                    ref={videoRef}
                    playsInline
                    controls
                    preload="metadata"
                    src={mediaSrc}
                    poster={sameOriginMediaUrl(card.media.poster) ?? undefined}
                    aria-label={card.media.label}
                  />
                </div>
                {card.chapters.length > 0 ? (
                  <div className="chapters">
                    {card.chapters.map((chapter) => (
                      <button
                        key={chapter.id}
                        type="button"
                        className={chapter.id === chapterId ? 'active' : ''}
                        onClick={() => jump(chapter.startS, chapter.id)}
                      >
                        <b>{stamp(chapter.startS)}</b>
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
                  <img className="shot" alt={card.media.label} src={mediaSrc} />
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
            {card.media.caption ? <div className="subtitle">{card.media.caption}</div> : null}
            {card.media.sourceNote && !sourceNotice ? <div className="subtitle">{card.media.sourceNote}</div> : null}
          </figure>
          <aside className="finding">
            <h3>
              Inspector <span className={card.finding.tone}>· {card.finding.recommendation}</span>
            </h3>
            <p>{card.finding.observation}</p>
            {card.finding.remainingQuestion ? (
              <div className="review-note">
                <div className="question">
                  <h3 className="gold">Your decision</h3>
                  <p>{card.finding.remainingQuestion}</p>
                </div>
              </div>
            ) : null}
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
                    <button type="button" onClick={() => jump(item.citedTimeS ?? 0, card.chapters[0]?.id ?? '')}>
                      Play at {stamp(item.citedTimeS)}
                    </button>
                  ) : null}
                  {item.sourceUrl && sameOriginMediaUrl(item.sourceUrl) === null && item.sourceUrl.startsWith('http') ? (
                    <a rel="noopener noreferrer" target="_blank" href={item.sourceUrl}>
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
          {card.background.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <div className="cite">
            {card.related.map((link) => (
              <ContextAnchor key={link.label} link={link} />
            ))}
            <ContextAnchor link={card.cardLink} />
          </div>
        </details>
        <details>
          <summary>Implementation and sources</summary>
          <p>{card.sourceLine}</p>
          <div className="cite">
            {card.sources.map((link) => (
              <ContextAnchor key={link.label} link={link} />
            ))}
          </div>
        </details>
      </section>
      <footer>
        <div className="wrap">
          <div className="transit">
            Approve to <b>{card.destination}</b>
            {!liveActionsEnabled ? ' · Live actions are switched off.' : ''}
          </div>
          <div className="rc">
            <button className="btn" type="button" onClick={onSkip}>
              Skip
            </button>
            <button className="btn green" type="button" onClick={onApprove}>
              <Icon id="yes" size={18} />
              Approve
            </button>
          </div>
        </div>
      </footer>
    </dialog>
  )
}
