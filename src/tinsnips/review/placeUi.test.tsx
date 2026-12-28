// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_SCHEMA, tinsnipsCardAnswerSchema, tinsnipsQueueAnswerSchema } from '../../shared/tinsnipsApi'
import { DetailView } from './DetailView'
import { QueueView } from './QueueView'
import { mapCardAnswer, mapQueueAnswer } from './mapAnswer'

afterEach(() => cleanup())

function makePlacedCardAnswer(doubt: string | null) {
  return tinsnipsCardAnswerSchema.parse({
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: 'snap-1',
    record_kind: 'live',
    record_label: null,
    packet: {
      schema: 'tinstar.review-packet.v1',
      card_key: 'DEMO-950',
      card_title: 'Show confirmation toast',
      review_cycle_id: 'rc-950-1',
      contract_version: null,
      build: { kind: 'app', revision: 'rev-950', url: null },
      packet_version: 'pkt-950-1',
      assembled_at: '2026-12-27T10:00:00Z',
      import_kind: 'live',
      related_cards: [],
      plan: [{
        criterion_id: 'no-criteria',
        source_kind: 'placeholder',
        outcome: { given: 'Action', when: 'Submit', expect: 'Toast appears', fails_if: 'No toast' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'tester', data: 'sample', equipment: 'browser', steps: [] },
        proof_required: 'Screenshot',
        reviewer: 'agent',
        owner_reserved: null,
        release_checks: [],
      }],
      evidence: [],
      findings: [],
      recommendation: {
        action: 'accept',
        destination: 'Done',
        eligible: false,
        blockers: [],
        remaining_question: null,
        intent: 'Toast appears after save.',
        unmet_criterion_ids: [],
      },
      tin_snip: null,
      owner_choice: null,
      playback_position_s: 0,
      evidence_requests: [],
    },
    presentation: null,
    verdict: {
      review_cycle_id: 'rc-950-1',
      packet_version: 'pkt-950-1',
      logged_at: '2026-12-27T10:05:00Z',
      recommendation: {
        action: 'accept',
        destination: 'Done',
        eligible: false,
        blockers: [],
        remaining_question: null,
        intent: 'Toast appears after save.',
        unmet_criterion_ids: [],
      },
      owner_note: {
        asked_for: 'Show a save toast.',
        got: 'Toast appears after save.',
        looking_at: 'The save bar screenshot in the settings page.',
        not_perfect: doubt,
        question: 'Accept this?',
        more: 'Verified in screenshot.',
      },
      placement: { place: 'individual', doubt },
    },
    verdict_currency: 'current',
    bucket: 'needs_input',
    eligible: false,
    destination: 'Done',
    hold: null,
    decision: null,
    approval_text: null,
    open_text: doubt,
    coverage: { complete: true, expected: 1, read: 1, reason: null },
    chapters: [],
    media: [],
    history: [],
    review_run: {
      card_key: 'DEMO-950',
      state: 'idle',
      kind: null,
      message: null,
      started_at: null,
      finished_at: null,
      packet_version: 'pkt-950-1',
    },
    evidence_requests: [],
    skip_path: null,
    live_actions_enabled: true,
    voice_available: true,
    voice_notice: null,
    owner_note: {
      asked_for: 'Show a save toast.',
      got: 'Toast appears after save.',
      looking_at: 'The save bar screenshot in the settings page.',
      not_perfect: doubt,
      question: 'Accept this?',
      more: 'Verified in screenshot.',
    },
  })
}

describe('TinSnips review page placement rendering', () => {
  it('shows empty text and counts without saying a check is running', () => {
    const emptyQueue = mapQueueAnswer(tinsnipsQueueAnswerSchema.parse({
      schema: TINSNIPS_API_SCHEMA,
      snapshot_id: 'snap-empty',
      taken_at: '2026-12-27T10:00:00Z',
      scope: 'live',
      coverage: { complete: true, expected: 0, read: 0, reason: null },
      counts: { needs_input: 0, recommended: 0, gathering: 0 },
      live_actions_enabled: true,
      live_actions_notice: null,
      cards: [],
      topics: [],
    }))

    render(
      <QueueView
        answer={emptyQueue}
        tab="bulk"
        onTab={vi.fn()}
        acceptedCount={0}
        savingCount={0}
        failedCards={[]}
        openTopic={null}
        onToggleTopic={vi.fn()}
        topicTicks={{}}
        onToggleTick={vi.fn()}
        onAcceptTopic={vi.fn()}
        acceptLocked={false}
        onMakeSnip={vi.fn()}
        onOpenCard={vi.fn()}
      />,
    )

    expect(screen.getByText('0 of 0 accepted · 0 saving')).toBeVisible()
    expect(screen.getByText('Nothing to accept right now')).toBeVisible()
    expect(document.body.textContent).not.toMatch(/check is running|checking this card/i)
  })

  it('shows the five individual parts in order with doubt once before accept and no empty video box when there is no clip', () => {
    const doubt = 'The confirmation toast disappears quickly on narrow screens.'
    const mapped = mapCardAnswer(makePlacedCardAnswer(doubt))
    render(
      <DetailView
        card={mapped.card}
        gathering={false}
        sample={false}
        actionsEnabled={true}
        changedMeanwhile={false}
        stagedApproval={false}
        restore={null}
        busy={false}
        actionError={null}
        receiptMessage={null}
        onClose={vi.fn()}
        onSkip={vi.fn()}
        onApprove={vi.fn()}
        onStageApproval={vi.fn()}
        onLeaveForEvidence={vi.fn()}
        onRestoreUsed={vi.fn()}
      />,
    )

    const asked = screen.getByText('You asked')
    const got = screen.getByText('You got')
    const lookingAt = screen.getByText('You are looking at')
    const doubtHeading = screen.getByText('Doubt')
    const acceptThis = screen.getByText('Accept this?')
    const acceptButton = screen.getByRole('button', { name: 'Accept card' })

    expect(asked.compareDocumentPosition(got) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(got.compareDocumentPosition(lookingAt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(lookingAt.compareDocumentPosition(doubtHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(doubtHeading.compareDocumentPosition(acceptThis) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(acceptThis.compareDocumentPosition(acceptButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    expect(screen.getAllByText('Toast appears after save.')).toHaveLength(1)
    expect(document.querySelector('.lead')).toBeNull()
    expect(screen.getAllByText(doubt)).toHaveLength(1)
    expect(document.querySelector('video')).toBeNull()
    expect(document.querySelector('#visual')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Unverified|hasn’t independently verified|check is running/i)
  })

  it('omits Doubt when doubt is null while showing the remaining four parts in order', () => {
    const mapped = mapCardAnswer(makePlacedCardAnswer(null))
    render(
      <DetailView
        card={mapped.card}
        gathering={false}
        sample={false}
        actionsEnabled={true}
        changedMeanwhile={false}
        stagedApproval={false}
        restore={null}
        busy={false}
        actionError={null}
        receiptMessage={null}
        onClose={vi.fn()}
        onSkip={vi.fn()}
        onApprove={vi.fn()}
        onStageApproval={vi.fn()}
        onLeaveForEvidence={vi.fn()}
        onRestoreUsed={vi.fn()}
      />,
    )

    expect(screen.getByText('You asked')).toBeVisible()
    expect(screen.getByText('You got')).toBeVisible()
    expect(screen.getByText('You are looking at')).toBeVisible()
    expect(screen.queryByText('Doubt')).toBeNull()
    expect(screen.getByText('Accept this?')).toBeVisible()
  })
})
