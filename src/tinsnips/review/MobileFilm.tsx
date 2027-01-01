import { useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Icon, ProtoIcon } from './icons'
import { ignoreKeyRepeat } from './tapGuard'

interface FilmProps {
  children: ReactNode
  widthRatio?: number
  title: string
  identity: string
  outcome: ReactNode
  paused: boolean
  caption?: string | null
  time: number
  duration: number
  toggle: () => void
  seek: (seconds: number) => void
  accept?: () => void
  sendBack?: () => void
}

export function MobileFilm(props: FilmProps) {
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null)
  const [hint, setHint] = useState('')
  function cancel() {
    drag.current = null
    setHint('')
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    const dx = event.clientX - start.x
    const dy = Math.abs(event.clientY - start.y)
    if (Math.hypot(dx, dy) >= 9) start.moved = true
    // Once reading or selecting, a turn at the end must never become a decision.
    if ((dy > 10 && dy * 2 >= Math.abs(dx)) || window.getSelection()?.isCollapsed === false) {
      cancel()
      return
    }
    const action = Math.abs(dx) > event.currentTarget.clientWidth * 0.26
      ? dx > 0 ? props.accept && 'Accept' : props.sendBack && 'Send Back'
      : undefined
    setHint(action ?? '')
    return action
  }

  return <>
    <div className={props.widthRatio ? "mobile-film fit-width" : "mobile-film"} style={props.widthRatio ? { aspectRatio: props.widthRatio } : undefined}
      onPointerDown={event => {
        if (drag.current || !event.isPrimary || event.button !== 0 ||
          (event.target as Element).closest('button,input,a') || window.getSelection()?.isCollapsed === false) return cancel()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
      }}
      onPointerMove={move}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onPointerUp={event => {
        if (drag.current?.id !== event.pointerId) return
        const action = move(event)
        const tap = drag.current && !drag.current.moved
        cancel()
        if (action === 'Accept' && hint === action) props.accept?.()
        else if (action === 'Send Back' && hint === action) props.sendBack?.()
        else if (tap) props.toggle()
      }}>
      {props.children}
      {props.paused && <div className="film-info">
        <small>{props.identity}</small>{props.title}
        <p>{props.outcome}</p>
        <p>{props.accept && 'Swipe → Accept · '}{props.sendBack && '← Send Back · '}↕ Scroll</p>
      </div>}
      <button type="button" className="film-toggle" aria-label={props.paused ? 'Play clip with sound' : 'Pause'}
        onKeyDown={ignoreKeyRepeat} onClick={props.toggle}>
        {props.paused && <Icon id="play" size={26} />}
      </button>
      {props.caption && <div className="film-caption">{props.caption}</div>}
      <input type="range" className="film-progress" aria-label="Playback position" min={0}
        max={props.duration || 1} step="any" value={props.time}
        style={{ backgroundSize: (props.duration ? props.time / props.duration * 100 : 0) + '% 3px, 100% 3px' }}
        onChange={event => props.seek(event.currentTarget.valueAsNumber)} />
      {hint && <div className="film-hint" role="status">Release to {hint}</div>}
    </div>
    <button type="button" className="film-more" onClick={event => {
      const body = event.currentTarget.parentElement!
      body.scrollTo({ top: event.currentTarget.offsetTop + event.currentTarget.offsetHeight, behavior: 'smooth' })
    }}>Full write-up <ProtoIcon id="down" /></button>
  </>
}

export function FilmRail({ close, captions, toggleCC, muted, toggleSound, fitWidth, toggleWidth, accept, sendBack, skip }: {
  close: () => void
  captions: boolean
  toggleCC?: () => void
  muted: boolean
  toggleSound: () => void
  fitWidth: boolean
  toggleWidth?: () => void
  accept?: () => void
  sendBack?: () => void
  skip?: () => void
}) {
  return <aside className="film-rail" aria-label="Review">
    <button type="button" onKeyDown={ignoreKeyRepeat} aria-label="Close" onClick={close}><Icon id="close" size={22} /></button>
    <button type="button" onKeyDown={ignoreKeyRepeat} aria-label="Captions" aria-pressed={captions && !!toggleCC} disabled={!toggleCC}
      title={toggleCC ? 'Captions' : 'No separate captions available'} onClick={toggleCC}>CC</button>
    <button type="button" onKeyDown={ignoreKeyRepeat} aria-label={muted ? 'Unmute' : 'Mute'} onClick={toggleSound}>
      <Icon id={muted ? 'muted' : 'sound'} />
    </button>
    {toggleWidth && <button className="film-size" type="button" onClick={toggleWidth}
      aria-label={fitWidth ? 'Fit whole video' : 'Fit video to width'}>{fitWidth ? 'Fit' : 'Width'}</button>}
    <div />
    <button type="button" onKeyDown={ignoreKeyRepeat} disabled={!sendBack} onClick={sendBack}><Icon id="sendBack" size={22} />Send Back</button>
    <button type="button" onKeyDown={ignoreKeyRepeat} disabled={!skip} onClick={skip}><Icon id="skip" size={22} />Skip</button>
    <button type="button" onKeyDown={ignoreKeyRepeat} disabled={!accept} onClick={accept}><Icon id="yes" size={43} />Accept</button>
  </aside>
}
