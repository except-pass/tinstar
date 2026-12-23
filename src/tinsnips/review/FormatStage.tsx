import { useState } from 'react'
import { sameOriginMediaUrl } from './links'
import { BeforeAfterView } from '../player/formats/BeforeAfterView'
import { DemonstrationView } from '../player/formats/DemonstrationView'
import { EvidenceSummaryView } from '../player/formats/EvidenceSummaryView'
import { MeasurementView } from '../player/formats/MeasurementView'
import { ReferenceActualView } from '../player/formats/ReferenceActualView'
import { SequenceView } from '../player/formats/SequenceView'
import type { PresentationBlock } from '../presentation'

interface FormatStageProps {
  blocks: PresentationBlock[]
  currentTime: number
  paused: boolean
  onTimeUpdate: (timeS: number) => void
  onOpenOriginal: (block: PresentationBlock) => void
  onEnlarge: (src: string, label: string) => void
}

function imageFrom(block: PresentationBlock): { src: string; label: string } | null {
  if (block.format === 'before_after' && block.after.media_kind === 'image') {
    return { src: block.after.media_url, label: block.after.label }
  }
  if (block.format === 'reference_actual' && block.actual.media_kind === 'image') {
    return { src: block.actual.media_url, label: block.actual.label }
  }
  if (block.format === 'sequence') {
    const step = block.steps.find((item) => item.media_url)
    if (step?.media_url) return { src: step.media_url, label: step.media_caption ?? step.action }
  }
  return null
}

export function FormatStage({
  blocks,
  currentTime,
  paused,
  onTimeUpdate,
  onOpenOriginal,
  onEnlarge,
}: FormatStageProps) {
  const [tab, setTab] = useState(0)
  const [after, setAfter] = useState(true)
  const choices = blocks.filter(block => block.tab_label)
  const selected = choices[tab] ?? choices[0]
  if (blocks.length === 0) return null
  return (
    <div className="formats">
      {choices.length > 1 && <div className="choices">
        {choices.map((item, index) => <button key={item.block_id} type="button" aria-pressed={item === selected}
          className={item === selected ? 'active' : ''} onClick={() => setTab(index)}>{item.tab_label}</button>)}
      </div>}
      {blocks.filter(block => !block.tab_label || block === selected).map((block) => {
        if (block.format === 'before_after' && block.before.media_kind === 'image' && block.after.media_kind === 'image') {
          const side = after ? block.after : block.before
          const src = sameOriginMediaUrl(side.media_url)
          return <div key={block.block_id}>
            <div className="choices">
              {[false, true].map(value => <button type="button" key={String(value)} aria-pressed={after === value}
                className={after === value ? 'active' : ''} onClick={() => setAfter(value)}>{value ? 'After' : 'Before'}</button>)}
            </div>
            {src ? <div className="viewer"><button className="shot" type="button" aria-label="Enlarge evidence"
              onClick={() => onEnlarge(src, side.label)}><img src={src} alt={side.label} /></button></div> :
              <p className="source-state">This source cannot be opened.</p>}
            <div className="ehead">{side.label}{src && <button type="button" className="mint" onClick={() => onEnlarge(src, side.label)}>Enlarge</button>}</div>
          </div>
        }
        const image = imageFrom(block)
        return (
          <div key={block.block_id}>
            {block.format === 'demonstration' ? (
              <DemonstrationView
                block={block}
                currentTime={currentTime}
                paused={paused}
                onTimeUpdate={onTimeUpdate}
                onOpenOriginal={onOpenOriginal}
              />
            ) : null}
            {block.format === 'before_after' ? (
              <BeforeAfterView
                block={block}
                currentTime={currentTime}
                paused={paused}
                onOpenOriginal={onOpenOriginal}
              />
            ) : null}
            {block.format === 'reference_actual' ? (
              <ReferenceActualView block={block} onOpenOriginal={onOpenOriginal} />
            ) : null}
            {block.format === 'measurement' ? (
              <>
                <div className="viewer metrics">
                  {block.rows.map(row => <span key={row.metric_id}>
                    <strong className={row.status === 'exceeded' ? 'gold' : ''}>{row.observed} {row.unit}</strong>{row.label}
                  </span>)}
                  <span className="wide">{block.summary}</span>
                </div>
                <details><summary>Measurement details</summary>
                  <MeasurementView block={block} onOpenOriginal={onOpenOriginal} />
                </details>
              </>
            ) : null}
            {block.format === 'sequence' ? (
              <SequenceView
                block={block}
                currentTime={currentTime}
                onSeek={onTimeUpdate}
                onOpenOriginal={onOpenOriginal}
              />
            ) : null}
            {block.format === 'evidence_summary' ? (
              <EvidenceSummaryView
                block={block}
                accessAllowed
                onOpenOriginal={onOpenOriginal}
              />
            ) : null}
            {image ? (
              <button className="shot" type="button" aria-label="Enlarge evidence" onClick={() => onEnlarge(image.src, image.label)}>
                Enlarge
              </button>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
