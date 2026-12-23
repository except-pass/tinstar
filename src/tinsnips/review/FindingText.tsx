import { LinkedText } from './links'
import { useLayoutEffect, useRef, useState } from 'react'

export function FindingText({ text, tester = false, onLeave }: { text: string; tester?: boolean; onLeave?: () => void }) {
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const sentences = text.split(/(?<=[.!?])\s+/)
  const shorten = sentences.length > 2
  const preview = shorten ? sentences.slice(0, 2).join(' ') : text
  const visible = expanded ? text : preview

  useLayoutEffect(() => {
    const node = content.current
    if (!node || expanded) return
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [expanded, text])

  return (
    <>
      <div ref={content} className={expanded ? 'finding-text' : 'finding-text compact'}>
        {(tester ? [visible] : visible.split(/\s+\|\s+/)).map((part, index) => {
          const label = !tester && /^([\p{L}][\p{L} -]{0,30}):\s+/u.exec(part)
          return <p key={index}>
            {label && <small>{label[1]}</small>}
            <LinkedText text={label ? part.slice(label[0].length) : part} onLeave={onLeave} />
          </p>
        })}
      </div>
      {(shorten || clipped || expanded) && (
        <button className="mint expand" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  )
}
