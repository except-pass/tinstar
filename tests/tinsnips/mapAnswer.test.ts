import { describe, expect, it } from 'vitest'
import { mapCardAnswer, mapQueueAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

describe('TinSnips answer mapping', () => {
  it('maps queue counts from the same fixture answer', () => {
    const queue = mapQueueAnswer(TINSNIPS_API_FIXTURE_V1.queue)
    expect(queue.counts.needs).toBe(TINSNIPS_API_FIXTURE_V1.queue.counts.needs_input)
    expect(queue.counts.recommended).toBe(TINSNIPS_API_FIXTURE_V1.queue.counts.recommended)
    expect(queue.sample).toBe(true)
  })

  it('shows stale, missing and closed sources honestly', () => {
    const stale = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-205')
    const missing = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-204')
    const closed = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-206')
    expect(mapCardAnswer(stale!).card.media).toMatchObject({ sourceState: 'available', chapterUnavailable: true })
    const outdated = structuredClone(stale!)
    outdated.media.forEach(item => { item.current = false })
    expect(mapCardAnswer(outdated).card.media.sourceState).toBe('stale')
    expect(mapCardAnswer(missing!).card.criteria[0]?.sourceState).toBe('missing')
    expect(mapCardAnswer(closed!).card.media.sourceState).toBe('closed')
  })

  it('leaves a missing destination empty instead of inventing Done', () => {
    const gathering = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-204')
    expect(gathering?.packet.recommendation.destination).toBeNull()
    expect(mapCardAnswer(gathering!).card.destination).toBeNull()
    const queueCard = TINSNIPS_API_FIXTURE_V1.queue.cards.find((card) => card.card_key === 'DEMO-204')
    expect(mapQueueAnswer(TINSNIPS_API_FIXTURE_V1.queue).cards.find((card) => card.id === 'DEMO-204')?.destination).toBe(
      queueCard?.destination ?? null,
    )
  })

  it('prefers the clip and cites each criterion from its own chapter time', () => {
    const card = TINSNIPS_API_FIXTURE_V1.cards.find((item) => item.packet.card_key === 'DEMO-202')
    const mapped = mapCardAnswer(card!).card
    expect(mapped.media.originalSrc).toContain('/original')
    expect(mapped.media.clipSrc).toContain('/clip')
    expect(mapped.media.kind).toBe('video')
    expect(mapped.chapters[0]?.originalStartS).toBe(8)
    expect(mapped.chapters[0]?.startS).toBe(0)
    expect(mapped.criteria[0]?.citedTimeS).toBe(8)
  })

  it('maps area, problem and request from the presentation overlay', () => {
    const card = TINSNIPS_API_FIXTURE_V1.cards.find((item) => item.packet.card_key === 'DEMO-201')
    const mapped = mapCardAnswer(card!).card
    expect(mapped.area).toBe(card!.presentation?.context.area)
    expect(mapped.problem).toBe('Not recorded')
    expect(mapped.askedFor).toBe(card!.presentation?.context.original_design_intent)
    expect(mapped.problem).not.toBe(card!.packet.card_title)
    expect(mapped.area).not.toBe('Isolated review record')
    expect(mapped.chapters[0]?.blocks[0]?.format).toBe('demonstration')
  })

  it('keeps holds, non-approval destinations and worker-only passes out of approval', () => {
    const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
    answer.hold = { kind: 'decision', text: 'Choose a layout.' }
    answer.bucket = 'needs_input'
    answer.eligible = false
    answer.destination = 'Queued'
    answer.packet.findings[0]!.basis = 'reported'
    const card = mapCardAnswer(answer).card
    expect(card.destination).toBeNull()
    expect(card.finding.remainingQuestion).toBe(answer.hold.text)
    expect(card.finding.nextStep).toBeNull()
    expect(card.criteria[0]).toMatchObject({ statusLabel: 'Reported pass', gap: 'Not checked independently.' })
  })

  it('lists only recordings from the submitted version', () => {
    const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
    const video = answer.media[0]!
    answer.media = [video, { ...video, media_id: 'old', filename: 'old.mp4', current: false }]
    expect(mapCardAnswer(answer).card.recordings).toEqual([{ src: video.media_url, label: video.filename }])
  })

  it('prefers a recording over a picture and ignores non-media attachments', () => {
    const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
    const video = answer.media[0]!
    const image = { ...video, mime_type: 'image/png', media_url: '/picture' }
    const log = { ...video, mime_type: 'text/plain', media_url: '/log' }
    answer.chapters = []
    answer.media = [log, image, video]
    expect(mapCardAnswer(answer).card.media).toMatchObject({ kind: 'video', label: video.filename })
    answer.media.pop()
    expect(mapCardAnswer(answer).card.media.kind).toBe('image')
    answer.media.pop()
    expect(mapCardAnswer(answer).card.media).toMatchObject({ kind: 'none', label: 'No media' })
  })
})

it('uses queue posters and preserves an explicitly empty area on a card', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  const queue = structuredClone(TINSNIPS_API_FIXTURE_V1.queue)
  queue.cards[0]!.poster_url = '/media/poster'
  expect(mapQueueAnswer(queue).cards[0]?.poster).toBe('/media/poster')
  answer.area = 'Review tools'
  expect(mapCardAnswer(answer).card.area).toBe('Review tools')
  answer.area = ''
  expect(mapCardAnswer(answer).card.area).toBe('')
})

it('keeps blocked evidence requests and their reasons on the current review cycle', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  const request = {
    request_id: 'request-a', card_key: answer.packet.card_key, review_cycle_id: answer.packet.review_cycle_id,
    text: 'Show the retry.', requested_at: '2026-01-01T00:00:00Z', state: 'blocked' as const,
    result: { evidence_ids: [], blocker: 'The recording was deleted.' },
  }
  answer.evidence_requests = [
    request,
    { ...request, request_id: 'request-b', review_cycle_id: 'previous', text: 'Older request.' },
    { ...request, request_id: 'request-c', state: 'answered', result: { evidence_ids: ['proof'], blocker: null } },
  ]
  expect(mapCardAnswer(answer).card.finding.requestNote).toBe('Show the retry. · Blocked · The recording was deleted.')
})

it('attributes only worker comments to the tester, even with a reported Inspector finding', () => {
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  raw.packet.findings[0]!.basis = 'reported'
  raw.packet.findings[0]!.note = 'The evidence was inconclusive.'
  raw.verdict!.short_reason = 'The recording ended early.'
  const item = raw.packet.evidence[0]!
  Object.assign(item, { basis: 'reported', role: 'worker', reported_by: 'inspector:demo',
    observation: 'Reviewer notes.', source: { kind: 'jira_comment', id: 'comment', url: null } })
  expect(mapCardAnswer(raw).card.finding).toMatchObject({ observation: '', unverifiedNote: 'The recording ended early.' })
  raw.packet.submission_evidence_id = item.evidence_id
  item.reported_by = 'worker:demo'
  item.observation = 'I saw the green button.'
  expect(mapCardAnswer(raw).card.finding.observation).toBe(item.observation)
})

it('keeps the worker citation separate from the independent finding', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  const original = answer.packet.evidence[0]!
  answer.packet.evidence.push({ ...original, evidence_id: 'latest', observation: 'Blue lamp.', source: { ...original.source, id: 'latest' } })
  answer.worker_findings = [{ ...answer.packet.findings[0]!, basis: 'reported', note: '', evidence_ids: ['latest'] }]
  answer.presentation = null
  expect(mapCardAnswer(answer).card.criteria[0]).toMatchObject({
    workerReport: 'Blue lamp.', independentResult: answer.packet.findings[0]!.note,
  })
})

it('shows the proposed action and only explicitly recorded review limits', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  answer.verdict!.exception_record = { proposed_next_action: 'Check the blue lamp.' }
  answer.eligible = false
  expect(mapCardAnswer(answer).card.finding).toMatchObject({ nextStep: 'Check the blue lamp.', testGap: null })
  answer.verdict!.limits_named_by_reviewer = [{ criterion_id: 'AC-01', sentences: ['Night mode was not tested.'] }]
  expect(mapCardAnswer(answer).card.finding.testGap).toBe('Night mode was not tested.')
})

it('keeps a picture visible when a recording is missing or denied', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  answer.media[0]!.mime_type = 'image/png'
  for (const fallback_reason of ['missing_media', 'access_denied'] as const) {
    Object.assign(answer.chapters[0]!, { current: false, fallback_reason, media_url: null, original_url: null })
    expect(mapCardAnswer(answer).card.media).toMatchObject({ kind: 'image', originalSrc: answer.media[0]!.media_url, sourceState: 'available' })
  }
})

it('carries a current second_look_remark to the mapped card and drops it when stale', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  answer.second_look_remark = 'See https://example.org/no-criteria/log.'
  expect(mapCardAnswer(answer).card.secondLookRemark).toBe('See https://example.org/no-criteria/log.')
  answer.verdict_currency = 'stale'
  expect(mapCardAnswer(answer).card.secondLookRemark).toBeNull()
})

it('maps short_reading for queue and card answers and drops it when stale', () => {
  const queue = structuredClone(TINSNIPS_API_FIXTURE_V1.queue)
  queue.cards[0]!.short_reading = true
  const mappedQueue = mapQueueAnswer(queue)
  expect(mappedQueue.cards[0]!.shortReading).toBe(true)
  expect(mappedQueue.cards[1]?.shortReading).toBeUndefined()

  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  answer.short_reading = true
  expect(mapCardAnswer(answer).card.shortReading).toBe(true)
  answer.verdict_currency = 'stale'
  expect(mapCardAnswer(answer).card.shortReading).toBe(false)
})
