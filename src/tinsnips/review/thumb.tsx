import { useEffect, useRef, useState } from 'react'
import type { TinSnipsClient } from './client'
import { Icon } from './icons'
import { sameOriginMediaUrl } from './links'
import type { QueueCard } from './types'

// Queue summaries describe availability but only the card has authorized file URLs.
export function CardThumb({ client, card }: { client: TinSnipsClient; card: QueueCard }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [preview, setPreview] = useState<{ src: string; video: boolean } | null>(null)
  const [playable, setPlayable] = useState(false)
  useEffect(() => {
    setPreview(null)
    setPlayable(false)
    if (!ref.current || !card.hasEvidence || typeof IntersectionObserver === 'undefined') return
    let closed = false
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      void client.loadCard(card.id).then(({ card: detail }) => {
        if (closed || detail.packetVersion !== card.packetVersion || detail.media.sourceState !== 'available') return
        const image = sameOriginMediaUrl(detail.pictures[0]?.src ?? detail.media.poster)
        const video = detail.media.kind === 'video' ? sameOriginMediaUrl(detail.media.src) : null
        if (image) setPreview({ src: image, video: false })
        else if (video) setPreview({ src: video, video: true })
      }).catch(() => setPreview(null))
    })
    observer.observe(ref.current)
    return () => { closed = true; observer.disconnect() }
  }, [client, card.id, card.packetVersion, card.hasEvidence])
  return (
    <span className="thumb" ref={ref}>
      {!preview ? <ThumbArt seed={card.area} label={card.thumbLabel} /> :
        preview.video ? <video aria-hidden="true" playsInline preload="metadata" src={preview.src + '#t=0.1'}
          onLoadedData={() => setPlayable(true)} onError={() => setPreview(null)} /> :
          <img alt="" src={preview.src} onError={() => setPreview(null)} />}
      {preview?.video && playable && <span className="play"><Icon id="play" size={16} /></span>}
    </span>
  )
}

const fills = ['#58efd0', '#98adff', '#65c6ff', '#c8a1ff', '#86e6ad', '#ffab89']

function ThumbArt({ seed, label }: { seed: string; label: string }) {
  const n = [...seed].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)
  const fill = fills[n % fills.length]
  return (
    <svg viewBox="0 0 320 180" className="art" aria-hidden="true">
      <rect width="320" height="180" fill="#172233" />
      <rect width="320" height="180" fill={`${fill}24`} />
      <rect x="18" y="22" width="284" height="136" rx="12" fill="#111b2a" />
      <text x="32" y="52" fill="#e2e9f4" fontFamily="system-ui" fontSize="18" fontWeight="600">
        {label}
      </text>
      {n % 3 === 0 ? <path d="M32 132L85 90L140 109L204 71L278 96" stroke={fill} strokeWidth="7" fill="none" /> :
        n % 3 === 1 ? [50, 31, 67, 42, 56].map((height, i) => (
          <rect key={i} x={34 + i * 49} y={140 - height} width="34" height={height} rx="5" fill={fill} />
        )) : <>
      <rect x="32" y="72" width="160" height="10" rx="4" fill="#91a1b6" />
      <rect x="32" y="94" width="112" height="10" rx="4" fill="#61728a" />
      <rect x="32" y="122" width="72" height="18" rx="6" fill={fill} />
        </>}
    </svg>
  )
}
