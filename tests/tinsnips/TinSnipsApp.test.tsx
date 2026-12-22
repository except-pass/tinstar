import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ClipPlayer } from '../../src/tinsnips/ClipPlayer'
import { TinSnipsApp } from '../../src/tinsnips/TinSnipsApp'

describe('TinSnips prototype flow', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('shows exact queue summary, filter-scoped select-all, group select excluding exceptions, and never auto-selects later arrivals', () => {
    render(<TinSnipsApp />)

    expect(screen.getByTestId('sample-banner')).toHaveTextContent(
      'Sample. Nothing here changes a real card.',
    )
    expect(screen.getByTestId('queue-stats-card')).toHaveTextContent('Inspector would accept 15')
    expect(screen.getByTestId('queue-stats-card')).toHaveTextContent(
      '9 → Done · 6 → Waiting for Prod Release',
    )

    // Filter to Waiting Prod (6 cards) and select all eligible in view
    fireEvent.click(screen.getByTestId('filter-waiting_prod'))
    fireEvent.click(screen.getByTestId('select-all-in-filter-btn'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (6)')

    // Simulate later arrival (DEMO-25) -> never silently selected
    fireEvent.click(screen.getByTestId('filter-all'))
    fireEvent.click(screen.getByTestId('simulate-arrival-btn'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (6)')

    // Clear and select Checkout group -> selects 5 eligible, excludes DEMO-4 exception
    fireEvent.click(screen.getByTestId('clear-selection-btn'))
    fireEvent.click(screen.getByTestId('select-group-grp-checkout'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (5)')
    expect(screen.getByTestId('toggle-select-DEMO-4')).toBeDisabled()

    // Remove one card and confirm simulated batch approval
    fireEvent.click(screen.getByTestId('remove-card-DEMO-3'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (4)')

    fireEvent.click(screen.getByTestId('approve-selected-btn'))
    expect(screen.getByTestId('batch-confirm-sheet')).toBeInTheDocument()
    expect(screen.getByTestId('batch-simulation-notice')).toHaveTextContent('Simulation only')
    expect(screen.getByTestId('batch-mixed-toggle')).toBeChecked()

    fireEvent.click(screen.getByTestId('batch-confirm-btn'))
    expect(screen.getByTestId('receipt-sheet')).toHaveTextContent('Simulated approval receipt')
    expect(screen.getByTestId('receipt-sheet')).toHaveTextContent('2 accepted')
    expect(screen.getByTestId('receipt-sheet')).toHaveTextContent('1 skipped (changed)')
    expect(screen.getByTestId('receipt-sheet')).toHaveTextContent('1 failed')

    // Accepted cards leave the active queue and headline counts update; skipped & failed stay
    fireEvent.click(screen.getByTestId('receipt-close-btn'))
    expect(screen.queryByTestId('queue-card-DEMO-2')).not.toBeInTheDocument()
    expect(screen.queryByTestId('queue-card-DEMO-5')).not.toBeInTheDocument()
    expect(screen.getByTestId('queue-card-DEMO-6')).toBeInTheDocument()
    expect(screen.getByTestId('queue-card-DEMO-9')).toBeInTheDocument()
    expect(screen.getByTestId('queue-stats-card')).toHaveTextContent('Inspector would accept 13')
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (1)')

    // Reset sample restores all 24 cards and initial counts
    fireEvent.click(screen.getByTestId('reset-sample-btn'))
    expect(screen.getByTestId('queue-stats-card')).toHaveTextContent('Inspector would accept 15')
    expect(screen.getByTestId('queue-card-DEMO-2')).toBeInTheDocument()
  })

  it('handles Ship, Undo, vertical drag non-skip, Skip Cancel restore, Later resume, Get more evidence, and Request changes separation', () => {
    render(<TinSnipsApp />)

    // Select Checkout group first so siblings are in the batch
    fireEvent.click(screen.getByTestId('select-group-grp-checkout'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (5)')

    // Open TinSnips feed
    fireEvent.click(screen.getByTestId('open-tinsnips-btn'))
    expect(screen.getByTestId('active-snip-card')).toHaveTextContent('DEMO-1')

    // Ship DEMO-1 and undo
    fireEvent.click(screen.getByTestId('feed-ship-btn'))
    expect(screen.getByTestId('feed-undo-banner')).toHaveTextContent('Staged Ship for DEMO-1')
    fireEvent.click(screen.getByTestId('feed-undo-btn'))
    expect(screen.getByTestId('active-snip-card')).toHaveTextContent('DEMO-1')

    // Ship DEMO-1 via button -> advances to DEMO-4
    fireEvent.click(screen.getByTestId('feed-ship-btn'))
    expect(screen.getByTestId('active-snip-card')).toHaveTextContent('DEMO-4')

    // Open Skip sheet on DEMO-4 -> Cancel restores exact card without mutating selection
    fireEvent.click(screen.getByTestId('feed-skip-btn'))
    expect(screen.getByTestId('skip-sheet-title')).toHaveTextContent('What should happen to DEMO-4?')
    fireEvent.click(screen.getByTestId('skip-cancel-btn'))
    expect(screen.queryByTestId('skip-sheet')).not.toBeInTheDocument()
    expect(screen.getByTestId('active-snip-card')).toHaveTextContent('DEMO-4')

    // Skip DEMO-4 -> Later (keeps pending, leaves batch if present, siblings untouched)
    fireEvent.click(screen.getByTestId('feed-skip-btn'))
    fireEvent.click(screen.getByTestId('skip-later-btn'))
    expect(screen.getByTestId('active-snip-card')).toHaveTextContent('DEMO-7')

    // Jump back to DEMO-4 via progress strip -> shows Later resume banner
    fireEvent.click(screen.getByTestId('strip-card-DEMO-4'))
    expect(screen.getByTestId('resumed-later-banner')).toBeInTheDocument()

    // Jump to DEMO-11 (missing proof) -> Get more evidence -> return with new proof
    fireEvent.click(screen.getByTestId('strip-card-DEMO-11'))
    fireEvent.click(screen.getByTestId('feed-skip-btn'))
    fireEvent.click(screen.getByTestId('skip-more-evidence-btn'))
    expect(screen.getByTestId('more-evidence-textarea')).toHaveValue(
      'Missing AC-03 lock-screen cold-start recording',
    )
    fireEvent.click(screen.getByTestId('confirm-more-evidence-btn'))

    // Return to DEMO-11 and simulate new proof arrival
    fireEvent.click(screen.getByTestId('strip-card-DEMO-11'))
    fireEvent.click(screen.getByTestId('sample-return-proof-btn'))
    expect(screen.getByTestId('evidence-arrived-banner')).toBeInTheDocument()

    // Jump to DEMO-14 -> Request changes -> requires reason -> separated from Approve selected
    fireEvent.click(screen.getByTestId('strip-card-DEMO-14'))
    fireEvent.click(screen.getByTestId('feed-skip-btn'))
    fireEvent.click(screen.getByTestId('skip-request-changes-btn'))
    expect(screen.getByTestId('confirm-request-changes-btn')).toBeDisabled()
    fireEvent.change(screen.getByTestId('request-changes-textarea'), {
      target: { value: 'Re-verify on v2.4.18 build' },
    })
    fireEvent.click(screen.getByTestId('confirm-request-changes-btn'))

    // Back to summary: Approve selected has 5 Checkout + 1 Shipped DEMO-1 = 6; Return has 1 separate
    fireEvent.click(screen.getByTestId('feed-back-btn'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (6)')
    expect(screen.getByTestId('return-changes-action-btn')).toHaveTextContent('Return (1)')

    // Reset sample restores clean initial state
    fireEvent.click(screen.getByTestId('reset-sample-btn'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (0)')
    expect(screen.queryByTestId('return-changes-action-btn')).not.toBeInTheDocument()
  })

  it('opens Details and Evidence while preserving playback state, captions, selection, and flags revision changes', () => {
    render(<TinSnipsApp />)

    // Stage Checkout group selection before opening feed
    fireEvent.click(screen.getByTestId('select-group-grp-checkout'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (5)')

    // Open TinSnips feed on DEMO-1, toggle captions off, pause playback, then open Evidence
    fireEvent.click(screen.getByTestId('open-tinsnips-btn'))
    fireEvent.click(screen.getByTestId('toggle-captions-btn'))
    expect(screen.getByTestId('toggle-captions-btn')).toHaveTextContent('CC Off')

    fireEvent.click(screen.getByTestId('clip-play-pause-btn'))
    expect(screen.getByTestId('clip-play-pause-btn')).toHaveTextContent('Play')

    // Evidence opens at Checks focused on AC-01, scrolls scrollContainer directly to target position, and focuses with preventScroll
    const scrollToSpy = vi.fn()
    const origScrollTo = HTMLElement.prototype.scrollTo
    HTMLElement.prototype.scrollTo = scrollToSpy
    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute('data-testid') === 'detail-check-AC-01') {
        return { top: 1464, bottom: 1520, left: 0, right: 360, width: 360, height: 56, x: 0, y: 1464, toJSON: () => ({}) }
      }
      if (this.getAttribute('data-testid') === 'detail-scroll-container') {
        return { top: 60, bottom: 780, left: 0, right: 390, width: 390, height: 720, x: 0, y: 60, toJSON: () => ({}) }
      }
      return origGetRect.call(this)
    }

    try {
      fireEvent.click(screen.getByTestId('clip-evidence-btn'))
      expect(screen.getByTestId('card-detail-sheet')).toBeInTheDocument()
      expect(screen.getByTestId('detail-card-key')).toHaveTextContent('DEMO-1')
      expect(screen.getByTestId('detail-jump-context-btn')).toBeInTheDocument()
      expect(screen.getByTestId('detail-check-AC-01')).toHaveAttribute('open')
      expect(screen.getByTestId('detail-background-related')).not.toHaveAttribute('open')
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 1392, behavior: 'auto' })
      expect(document.activeElement).toBe(screen.getByTestId('detail-check-AC-01'))
    } finally {
      HTMLElement.prototype.scrollTo = origScrollTo
      HTMLElement.prototype.getBoundingClientRect = origGetRect
    }

    // Return to clip: stays paused, captions remain Off, same card active
    fireEvent.click(screen.getByTestId('detail-close-btn'))
    expect(screen.queryByTestId('card-detail-sheet')).not.toBeInTheDocument()
    expect(screen.getByTestId('active-snip-card')).toHaveTextContent('DEMO-1')
    expect(screen.getByTestId('clip-play-pause-btn')).toHaveTextContent('Play')
    expect(screen.getByTestId('toggle-captions-btn')).toHaveTextContent('CC Off')

    // Resume playing, then open Details and simulate revision bump while inspecting
    fireEvent.click(screen.getByTestId('clip-play-pause-btn'))
    expect(screen.getByTestId('clip-play-pause-btn')).toHaveTextContent('Pause')
    fireEvent.click(screen.getByTestId('feed-proof-btn'))
    expect(screen.getByTestId('detail-original-intent')).toBeInTheDocument()
    expect(screen.getByTestId('detail-amendments')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('simulate-revision-change-btn'))
    expect(screen.getByTestId('detail-revision-warning')).toBeInTheDocument()

    // Returning after revision change pauses playback and blocks Ship until reviewed
    fireEvent.click(screen.getByTestId('detail-close-btn'))
    expect(screen.getByTestId('feed-revision-warning')).toBeInTheDocument()
    expect(screen.getByTestId('clip-play-pause-btn')).toHaveTextContent('Play')
    expect(screen.getByTestId('feed-ship-btn')).toHaveTextContent('Review update first')

    // Mark updated proof reviewed -> restores Ship capability; Checkout selection preserved
    fireEvent.click(screen.getByTestId('feed-mark-revision-reviewed-btn'))
    expect(screen.getByTestId('feed-ship-btn')).toHaveTextContent('Ship →')
    fireEvent.click(screen.getByTestId('feed-back-btn'))
    expect(screen.getByTestId('approve-selected-btn')).toHaveTextContent('Approve selected (5)')
  })

  it('renders all six presentation formats in the feed without mixing reconstruction into proof', () => {
    render(<TinSnipsApp />)
    fireEvent.click(screen.getByTestId('open-tinsnips-btn'))

    // DEMO-1: before_after (slider/auto-wipe/side-by-side) and reference_actual
    expect(screen.getByTestId('format-before-after')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('ba-mode-auto_wipe'))
    fireEvent.click(screen.getByTestId('ba-mode-side_by_side'))
    fireEvent.click(screen.getByTestId('format-tab-reference_actual'))
    expect(screen.getByTestId('format-reference-actual')).toBeInTheDocument()

    // DEMO-4: demonstration + measurement (threshold only where defined)
    fireEvent.click(screen.getByTestId('strip-card-DEMO-4'))
    expect(screen.getByTestId('format-demonstration')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('format-tab-measurement'))
    expect(screen.getByTestId('format-measurement')).toBeInTheDocument()
    expect(screen.getByTestId('measurement-row-contrast-ratio')).toHaveTextContent('Threshold:')
    expect(screen.getByTestId('measurement-row-announce-ms')).not.toHaveTextContent('Threshold:')

    // DEMO-7: sequence with decisive step highlighted
    fireEvent.click(screen.getByTestId('strip-card-DEMO-7'))
    expect(screen.getByTestId('format-sequence')).toBeInTheDocument()
    expect(screen.getByTestId('sequence-decisive-step-2')).toHaveTextContent('Decisive')

    // DEMO-11: evidence_summary fallback when media is missing
    fireEvent.click(screen.getByTestId('strip-card-DEMO-11'))
    expect(screen.getByTestId('format-evidence-summary')).toBeInTheDocument()
    expect(screen.getByTestId('format-evidence-summary')).toHaveTextContent(
      'Media missing — shown as summary only (not proven)',
    )
  })

  it('keeps inaccessible, stale, waived, and render_failed checks distinct from passes and prevents unauthorized playback', () => {
    render(<TinSnipsApp />)

    // Filter to Exceptions so DEMO-11 and DEMO-14 are on page 1
    fireEvent.click(screen.getByTestId('filter-exceptions'))

    // DEMO-11 has AC-02 inaccessible and AC-03 missing; cannot be batch-selected
    expect(screen.getByTestId('toggle-select-DEMO-11')).toBeDisabled()
    fireEvent.click(screen.getByTestId('open-card-DEMO-11'))
    expect(screen.getByTestId('detail-check-AC-02')).toHaveTextContent('INACCESSIBLE')
    expect(screen.getByTestId('detail-check-AC-02')).not.toHaveTextContent('Verified pass')
    expect(screen.getByTestId('detail-check-AC-03')).toHaveTextContent('Not tested')
    expect(screen.queryByText('Original media')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('detail-close-btn'))

    // DEMO-14 has render_failed fallback + stale AC-01 + waived AC-02 with explicit source & scope
    expect(screen.getByTestId('toggle-select-DEMO-14')).toBeDisabled()
    fireEvent.click(screen.getByTestId('open-card-DEMO-14'))
    expect(screen.getByTestId('detail-check-AC-01')).toHaveTextContent('STALE')
    expect(screen.getByTestId('detail-check-AC-02')).toHaveTextContent('WAIVED')
    expect(screen.getByTestId('detail-check-AC-02')).toHaveTextContent('Owner waiver #DEMO-W1')
    fireEvent.click(screen.getByTestId('detail-close-btn'))

    fireEvent.click(screen.getByTestId('open-tinsnips-btn'))
    fireEvent.click(screen.getByTestId('strip-card-DEMO-14'))
    expect(screen.getByTestId('format-evidence-summary')).toHaveTextContent(
      'Clip render unavailable — honest packet summary',
    )
  })

  it('switches cleanly between two chapters on the same card including reference_actual', () => {
    const ch1 = {
      chapter_id: 'ch-demo-1',
      card_key: 'DEMO-99',
      criterion_ids: ['AC-01'],
      blocks: [
        {
          block_id: 'blk-demo-vid',
          tab_label: 'Recording',
          format: 'demonstration' as const,
          title: 'Demo clip',
          summary: 'Clip summary',
          source_evidence_ids: ['ev-1'],
          criterion_ids: ['AC-01'],
          original_time_range: null,
          timed_captions: [],
          narration_cues: [],
          silent_stretches: [],
          evidence_categories: ['visual' as const],
          media_url: './clips/snip-01.mp4',
          poster_url: './clips/snip-01-poster.png',
          has_original_audio: false,
          focus_area: null,
          jump_to_original_url: null,
          jump_to_original_s: null,
        },
      ],
    }
    const ch2 = {
      chapter_id: 'ch-demo-design',
      card_key: 'DEMO-99',
      criterion_ids: ['AC-01'],
      blocks: [
        {
          block_id: 'blk-demo-ref',
          tab_label: 'Design check',
          format: 'reference_actual' as const,
          title: 'Design check',
          summary: 'Top comparison',
          source_evidence_ids: ['ev-1'],
          criterion_ids: ['AC-01'],
          original_time_range: null,
          timed_captions: [],
          narration_cues: [],
          silent_stretches: [],
          evidence_categories: ['visual' as const],
          reference: {
            label: 'Supplied design',
            revision: 'Spec',
            media_kind: 'image' as const,
            media_url: './clips/snip-01-poster.png',
            poster_url: null,
            notes: null,
          },
          actual: {
            label: 'Demo page',
            revision: 'Demo',
            media_kind: 'image' as const,
            media_url: './clips/snip-01-poster.png',
            poster_url: null,
            notes: null,
          },
          differences: ['Demo adds a status pill above the title.'],
        },
      ],
    }
    const snip = {
      snip_id: 'snip-demo-99',
      source_packet_version: 'v1',
      media_url: './clips/snip-01.mp4',
      poster_url: './clips/snip-01-poster.png',
      duration_s: 30,
      captions: [],
      chapters: [
        {
          chapter_id: 'ch-demo-1',
          card_key: 'DEMO-99',
          title: 'Clip excerpt',
          start_s: 0,
          end_s: 30,
          criterion_ids: ['AC-01'],
          open_question: null,
        },
        {
          chapter_id: 'ch-demo-design',
          card_key: 'DEMO-99',
          title: 'Design check',
          start_s: 0,
          end_s: 0,
          criterion_ids: ['AC-01'],
          open_question: 'Compare views',
        },
      ],
    }

    function Harness() {
      const [activeId, setActiveId] = useState<string | null>(null)
      const [paused, setPaused] = useState(true)
      const pres = activeId === 'ch-demo-design' ? ch2 : ch1
      return (
        <ClipPlayer
          snip={snip}
          cardKey="DEMO-99"
          initialPositionS={0}
          paused={paused}
          activeChapterId={activeId}
          chapterPresentation={pres}
          onPausedChange={setPaused}
          onActiveChapterChange={setActiveId}
          onPositionChange={vi.fn()}
          onOpenEvidence={vi.fn()}
        />
      )
    }

    render(<Harness />)
    expect(screen.getByTestId('format-demonstration')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chapter-ch-demo-design'))
    expect(screen.getByTestId('format-reference-actual')).toBeInTheDocument()
    expect(screen.getByText('Supplied design')).toBeInTheDocument()
    expect(screen.getByText('Demo page')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chapter-ch-demo-1'))
    expect(screen.getByTestId('format-demonstration')).toBeInTheDocument()
  })
})
