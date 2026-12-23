import { render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { PRESENTATION_FIXTURE_V1 } from '../../src/tinsnips/presentation'
import { FormatStage } from '../../src/tinsnips/review/FormatStage'

const blocks = PRESENTATION_FIXTURE_V1.overlays.flatMap(overlay => overlay.chapters.flatMap(chapter => chapter.blocks))

it.each(['before_after', 'reference_actual', 'measurement', 'demonstration', 'sequence', 'evidence_summary'])(
  'renders the supplied %s evidence', format => {
    const block = blocks.find(item => item.format === format)!
    const view = render(<FormatStage blocks={[block]} currentTime={0} paused
      onTimeUpdate={vi.fn()} onOpenOriginal={vi.fn()} onEnlarge={vi.fn()} />)
    expect(view.container).toHaveTextContent(block.title)
  },
)
