// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_SCHEMA, tinsnipsCardAnswerSchema, tinsnipsQueueAnswerSchema } from '../../shared/tinsnipsApi'
import { DetailView } from './DetailView'
import { FeedbackContext, VersionContent } from './Feedback'
import { FeedbackQueue } from './feedbackQueue'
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
  it('shows empty counts and then the full bulk line when a card arrives', () => {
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

    const queue = (answer: typeof emptyQueue) => (
      <QueueView
        answer={answer}
        tab="bulk"
        onTab={vi.fn()}
        acceptedCount={0}
        savingCount={0}
        failedCards={[]}
        openTopic="Settings"
        onToggleTopic={vi.fn()}
        topicTicks={{}}
        onToggleTick={vi.fn()}
        onAcceptTopic={vi.fn()}
        onMakeSnip={vi.fn()}
        onOpenCard={vi.fn()}
      />
    )

    const { rerender } = render(queue(emptyQueue))
    expect(screen.getByText('0 of 0 accepted · 0 saving')).toBeVisible()
    expect(screen.getByText('Nothing to accept right now')).toBeVisible()
    expect(document.body.textContent).not.toMatch(/check is running|checking this card/i)

    const line = Array.from({ length: 120 }, (_, i) => `change${i}`).join(' ')
    rerender(queue({
      ...emptyQueue,
      topics: [{ name: 'Settings', cards: [{
        id: 'DEMO-951', title: 'Save settings', line, destination: 'Done',
        cardUrl: null, liveActionAllowed: true, packetVersion: 'v1',
      }] }],
    }))
    expect(screen.getByText(line)).toBeVisible()
  })

  it('shows the five individual parts in order with doubt once before accept and no empty video box when there is no clip', () => {
    const doubt = 'D'.repeat(1500)
    const answer = makePlacedCardAnswer(doubt)
    const note = {
      question: 'Accept this?',
      not_perfect: doubt,
      asked_for: 'A'.repeat(1500),
      got: 'G'.repeat(1500),
      looking_at: 'L'.repeat(1500),
      more: 'M'.repeat(1500),
    }
    const mapped = mapCardAnswer({ ...answer, owner_note: note })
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

    expect(screen.getByText(note.asked_for)).toBeVisible()
    expect(screen.getAllByText(note.got)).toHaveLength(1)
    expect(screen.getByText(note.looking_at)).toBeVisible()
    fireEvent.click(screen.getByText('more'))
    expect(screen.getByText(note.more)).toBeVisible()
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

function makeMediaCardAnswer({
  chapters = [],
  media = [],
}: {
  chapters?: Record<string, unknown>[]
  media?: Record<string, unknown>[]
}) {
  const base = makePlacedCardAnswer(null)
  return tinsnipsCardAnswerSchema.parse({
    ...base,
    chapters,
    media,
  })
}

function makePreparedChapter(overrides: Record<string, unknown> = {}) {
  return {
    chapter_id: 'prepared',
    card_key: 'DEMO-950',
    title: 'Clip',
    start_s: 0,
    end_s: 6,
    duration_s: 6,
    criterion_ids: [],
    open_question: null,
    proposed_action: null,
    request: 'Watch the clip.',
    decisive_moment: 'Prepared clip',
    media_url: '/api/tinsnips/media/DEMO-950/prepared',
    original_url: null,
    original_start_s: null,
    media_id: 'prepared',
    poster_url: '/api/tinsnips/media/DEMO-950/prepared-poster',
    captions: [{ start_s: 0, end_s: 6, text: 'Toast appears after save.' }],
    narration_cues: [],
    silent_stretches: [],
    voice_available: true,
    current: true,
    fallback_reason: null,
    ...overrides,
  }
}

it('keeps the original written explanation in remake history after acceptance', () => {
  const answer = makePlacedCardAnswer('Only checked on desktop.')
  const queue = new FeedbackQueue(false)
  vi.spyOn(queue, 'watch').mockImplementation(() => () => {})
  const save = vi.spyOn(queue, 'add').mockImplementation(() => {})
  const ui = renderCardDetail(mapCardAnswer(answer), queue)
  fireEvent.click(screen.getByLabelText('Thumbs down'))
  fireEvent.click(screen.getByText('Remake Snip'))
  const [original] = save.mock.calls.find(([, change]) => change.kind === 'remake')!
  fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
  ui.unmount()

  render(<VersionContent subject={original} />)
  expect(screen.getByText(/Show confirmation toast/)).toHaveTextContent('Toast appears after save.')
  expect(screen.getByText(/Only checked on desktop/)).toBeVisible()
})

function renderCardDetail(mapped: ReturnType<typeof mapCardAnswer>, queue: FeedbackQueue | null = null) {
  return render(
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
    { wrapper: ({ children }) => <FeedbackContext.Provider value={queue}>{children}</FeedbackContext.Provider> },
  )
}

describe('prepared clip availability and framing', () => {
  it('shows a prepared clip as available without stale text when attachments are all non-current', () => {
    const mapped = mapCardAnswer(makeMediaCardAnswer({
      chapters: [makePreparedChapter()],
      media: [{
        media_id: 'att-old',
        card_key: 'DEMO-950',
        filename: 'old-recording.mp4',
        mime_type: 'video/mp4',
        size_bytes: 12000,
        duration_s: 12,
        access: 'inaccessible',
        access_reason: 'Superseded recording',
        current: false,
        media_url: '/api/tinsnips/media/DEMO-950/att-old',
      }],
    }))

    expect(mapped.card.media.clipSrc).toBe('/api/tinsnips/media/DEMO-950/prepared')
    expect(mapped.card.media.originalSrc).toBeNull()
    expect(mapped.card.media.sourceState).toBe('available')
    expect(mapped.card.media.sourceNote).toBeNull()
    expect(mapped.card.media.kind).toBe('video')
    expect(mapped.card.media.label).toBe('Clip')

    renderCardDetail(mapped)
    const video = document.querySelector('video')
    expect(video).not.toBeNull()
    expect(video?.getAttribute('src')).toBe('/api/tinsnips/media/DEMO-950/prepared')
    expect(screen.queryByText('This source is stale.')).toBeNull()
    expect(screen.queryByText('This source is closed.')).toBeNull()
    expect(screen.queryByText('Superseded recording')).toBeNull()
    expect(screen.queryByRole('link', { name: /Open original/i })).toBeNull()
  })

  it('shows a prepared clip without offering a current attachment as its original', () => {
    const mapped = mapCardAnswer(makeMediaCardAnswer({
      chapters: [makePreparedChapter()],
      media: [
        {
          media_id: 'att-old',
          card_key: 'DEMO-950',
          filename: 'old-shot.png',
          mime_type: 'image/png',
          size_bytes: 1000,
          duration_s: null,
          access: 'available',
          access_reason: 'Old shot',
          current: false,
          media_url: '/api/tinsnips/media/DEMO-950/att-old',
        },
        {
          media_id: 'att-cur',
          card_key: 'DEMO-950',
          filename: 'current-shot.png',
          mime_type: 'image/png',
          size_bytes: 2000,
          duration_s: null,
          access: 'available',
          access_reason: null,
          current: true,
          media_url: '/api/tinsnips/media/DEMO-950/att-cur',
        },
      ],
    }))

    expect(mapped.card.media.clipSrc).toBe('/api/tinsnips/media/DEMO-950/prepared')
    expect(mapped.card.media.originalSrc).toBeNull()
    expect(mapped.card.media.sourceState).toBe('available')
    expect(mapped.card.media.sourceNote).toBeNull()
    expect(mapped.card.media.kind).toBe('video')
    expect(mapped.card.media.label).toBe('Clip')

    renderCardDetail(mapped)
    expect(document.querySelector('video')?.getAttribute('src')).toBe('/api/tinsnips/media/DEMO-950/prepared')
    expect(screen.queryByText('This source is stale.')).toBeNull()
    expect(screen.queryByRole('link', { name: /Open original/i })).toBeNull()
  })

  it('keeps stale attachment handling for ordinary chapters with or without source references', () => {
    const answer = makeMediaCardAnswer({
      chapters: [makePreparedChapter({
        chapter_id: 'ch-1',
        original_url: '/api/tinsnips/media/DEMO-950/att-old',
        source_media_id: 'att-old',
      })],
      media: [{
        media_id: 'att-old',
        card_key: 'DEMO-950',
        filename: 'old-recording.mp4',
        mime_type: 'video/mp4',
        size_bytes: 12000,
        duration_s: 12,
        access: 'available',
        access_reason: null,
        current: false,
        media_url: '/api/tinsnips/media/DEMO-950/att-old',
      }],
    })
    const byOriginalUrl = mapCardAnswer(answer)
    const unrelated = mapCardAnswer(makeMediaCardAnswer({
      media: answer.media, chapters: [makePreparedChapter({ chapter_id: 'other' })],
    }))
    expect(unrelated.card.media.sourceState).toBe('stale')
    expect(unrelated.card.media.clipSrc).toBeNull()
    expect(byOriginalUrl.card.media.sourceState).toBe('stale')
    expect(byOriginalUrl.card.media.clipSrc).toBeNull()

    const bySourceIds = mapCardAnswer(makeMediaCardAnswer({
      chapters: [makePreparedChapter({
        chapter_id: 'ch-2',
        original_url: null,
        source_media_ids: ['att-old'],
      })],
      media: [{
        media_id: 'att-old',
        card_key: 'DEMO-950',
        filename: 'old-shot.png',
        mime_type: 'image/png',
        size_bytes: 1000,
        duration_s: null,
        access: 'available',
        access_reason: null,
        current: false,
        media_url: '/api/tinsnips/media/DEMO-950/att-old',
      }],
    }))
    expect(bySourceIds.card.media.sourceState).toBe('stale')
    expect(bySourceIds.card.media.clipSrc).toBeNull()

    renderCardDetail(bySourceIds)
    expect(screen.getByText('This source is stale.')).toBeVisible()
    expect(document.querySelector('video')).toBeNull()
  })

  it('keeps cards without a clip unchanged', () => {
    const withCurrentImage = mapCardAnswer(makeMediaCardAnswer({
      chapters: [],
      media: [{
        media_id: 'att-cur',
        card_key: 'DEMO-950',
        filename: 'proof.png',
        mime_type: 'image/png',
        size_bytes: 2000,
        duration_s: null,
        access: 'available',
        access_reason: null,
        current: true,
        media_url: '/api/tinsnips/media/DEMO-950/att-cur',
      }],
    }))
    expect(withCurrentImage.card.media.clipSrc).toBeNull()
    expect(withCurrentImage.card.media.originalSrc).toBe('/api/tinsnips/media/DEMO-950/att-cur')
    expect(withCurrentImage.card.media.kind).toBe('image')
    expect(withCurrentImage.card.media.sourceState).toBe('available')

    const withStaleAttachment = mapCardAnswer(makeMediaCardAnswer({
      chapters: [],
      media: [{
        media_id: 'att-old',
        card_key: 'DEMO-950',
        filename: 'old.png',
        mime_type: 'image/png',
        size_bytes: 2000,
        duration_s: null,
        access: 'available',
        access_reason: null,
        current: false,
        media_url: '/api/tinsnips/media/DEMO-950/att-old',
      }],
    }))
    expect(withStaleAttachment.card.media.clipSrc).toBeNull()
    expect(withStaleAttachment.card.media.sourceState).toBe('stale')

    renderCardDetail(withStaleAttachment)
    expect(screen.getByText('This source is stale.')).toBeVisible()
  })

  it('uses the loaded clip dimensions and keeps the original recording framing', () => {
    const preparedMapped = mapCardAnswer(makeMediaCardAnswer({
      chapters: [makePreparedChapter()],
      media: [],
    }))
    renderCardDetail(preparedMapped)
    const video = document.querySelector('video')!
    expect(video.style.aspectRatio).toBe('16 / 10')
    expect(video.classList.contains('tall')).toBe(false)

    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1080 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1350 })
    fireEvent.loadedMetadata(video)
    expect(video.style.aspectRatio).toBe('1080 / 1350')
    expect(video.classList.contains('tall')).toBe(true)

    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1080 })
    fireEvent.loadedMetadata(video)
    expect(video.style.aspectRatio).toBe('1920 / 1080')
    expect(video.classList.contains('tall')).toBe(false)

    cleanup()

    const attachmentClip = mapCardAnswer(makeMediaCardAnswer({
      chapters: [makePreparedChapter({
        chapter_id: 'ch-1',
        captions: [{ start_s: 1, end_s: 2, text: 'Saving changes.' }],
        media_url: '/api/tinsnips/media/DEMO-950/clip-1',
        original_url: '/api/tinsnips/media/DEMO-950/att-1',
      })],
      media: [{
        media_id: 'att-1',
        card_key: 'DEMO-950',
        filename: 'rec.mp4',
        mime_type: 'video/mp4',
        size_bytes: 12000,
        duration_s: 12,
        access: 'available',
        access_reason: null,
        current: true,
        media_url: '/api/tinsnips/media/DEMO-950/att-1',
      }],
    }))
    renderCardDetail(attachmentClip)
    const nonPreparedVideo = document.querySelector('video')!
    Object.defineProperty(nonPreparedVideo, 'videoWidth', { configurable: true, value: 1080 })
    Object.defineProperty(nonPreparedVideo, 'videoHeight', { configurable: true, value: 1350 })
    fireEvent.loadedMetadata(nonPreparedVideo)
    expect(nonPreparedVideo.style.aspectRatio).toBe('1080 / 1350')
    expect(nonPreparedVideo.classList.contains('tall')).toBe(true)
    const subtitle = document.querySelector('.caption-room')!
    expect(subtitle).toBeEmptyDOMElement()
    fireEvent.timeUpdate(nonPreparedVideo, { target: { currentTime: 1 } })
    expect(subtitle).toHaveTextContent('Saving changes.')
    fireEvent.timeUpdate(nonPreparedVideo, { target: { currentTime: 2 } })
    expect(subtitle).toBeEmptyDOMElement()

    fireEvent.click(screen.getByRole('button', { name: 'Original recording' }))
    expect(nonPreparedVideo.getAttribute('src')).toBe('/api/tinsnips/media/DEMO-950/att-1')
    fireEvent.loadedMetadata(nonPreparedVideo)
    expect(nonPreparedVideo.style.aspectRatio).toBe('16 / 10')
    expect(nonPreparedVideo.classList.contains('tall')).toBe(false)
  })
})
