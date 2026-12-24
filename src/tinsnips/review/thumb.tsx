import { useState } from 'react'
import { sameOriginMediaUrl } from './links'
import type { QueueCard } from './types'

export function CardThumb({ card, sample }: { card: QueueCard; sample: boolean }) {
  const [failed, setFailed] = useState<string[]>([])
  const supplied = sameOriginMediaUrl(card.poster)
  const prepared = sample ? null : sameOriginMediaUrl(`/api/tinsnips/media/${encodeURIComponent(card.id)}/prepared-poster`)
  const poster = [supplied, prepared].find(url => url && !failed.includes(url)) ?? null
  if (poster) {
    return <span className="thumb">
      <img loading="lazy" alt="" src={poster} onError={() => setFailed(current => current.includes(poster) ? current : [...current, poster])} />
    </span>
  }
  return sample ? <span className="thumb"><ThumbArt seed={card.area} label={card.id} /></span> : null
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
