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
  if (blocks.length === 0) return null
  return (
    <div className="formats">
      {blocks.map((block) => {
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
              <MeasurementView block={block} onOpenOriginal={onOpenOriginal} />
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
