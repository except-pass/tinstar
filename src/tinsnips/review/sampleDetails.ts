import { SAMPLE_QUEUE } from './sampleQueue'
import type { CardAnswer, CardDetail, CriterionView, QueueCard, SourceState } from './types'

function criterion(
  card: QueueCard,
  extras: Partial<CriterionView> & Pick<CriterionView, 'sourceState'>,
): CriterionView {
  const needs = card.group === 'needs_input'
  return {
    id: 'AC-01',
    expected: card.title,
    workerReport: `The worker reported that ${card.title.toLowerCase()}.`,
    independentResult: needs ? 'Not checked independently' : 'The sample check matched the request.',
    statusLabel: needs ? 'Reported, no saved proof' : 'Verified in sample',
    gap: needs ? 'No saved picture or recording for this sample check.' : null,
    sourceLabel: 'Sample note',
    sourceUrl: null,
    sourceUnavailableReason: extras.sourceState === 'available' ? null : 'This sample source is not available.',
    citedTimeS: card.hasPlayableMedia ? 4 : null,
    ...extras,
  }
}

function mediaState(card: QueueCard): { state: SourceState; note: string | null } {
  if (card.id === 'DEMO-22') return { state: 'missing', note: 'No screenshot or recording was saved for this sample card.' }
  if (card.id === 'DEMO-23') return { state: 'stale', note: 'The saved sample capture is from a replaced build.' }
  if (card.id === 'DEMO-34') return { state: 'closed', note: 'This sample source is closed.' }
  if (card.hasPlayableMedia) return { state: 'available', note: null }
  return { state: 'available', note: 'Sample result is a written check only.' }
}

function detailFor(card: QueueCard): CardDetail {
  const needs = card.group === 'needs_input'
  const media = mediaState(card)
  return {
    id: card.id,
    area: card.area,
    title: card.title,
    revision: `rev-${card.id.toLowerCase()}-1`,
    destination: card.destination,
    group: card.group,
    batchEligible: card.batchEligible,
    workItem: {
      label: `${card.area} work`,
      url: null,
      unavailableReason: 'Sample record has no live card link.',
    },
    cardLink: { label: card.id, url: null, unavailableReason: 'Sample record has no live card link.' },
    related: [],
    problem: `${card.title} was failing in the sample flow.`,
    askedFor: `Make ${card.title.toLowerCase()} hold in the sample flow.`,
    media: {
      kind: card.hasPlayableMedia && media.state === 'available' ? 'image' : media.state === 'available' ? 'metrics' : 'none',
      src: null,
      poster: null,
      label: `${card.thumbLabel} · sample capture`,
      caption: card.hasPlayableMedia ? 'Generated sample picture. No live recording.' : null,
      sourceState: media.state,
      sourceNote: media.note,
      metrics:
        !card.hasPlayableMedia && media.state === 'available'
          ? [
              { value: '12 / 12', label: 'Sample checks held' },
              { value: '0', label: 'Sample regressions' },
            ]
          : undefined,
      wideNote: !card.hasPlayableMedia && media.state === 'available' ? 'Written sample result only' : null,
    },
    chapters: card.hasPlayableMedia
      ? [
          { id: 'open', title: 'Open', startS: 0 },
          { id: 'change', title: 'Change', startS: 4 },
        ]
      : [],
    finding: {
      recommendation: needs ? 'Needs your input' : 'Recommend approval',
      tone: needs ? 'gold' : 'mint',
      observation: needs
        ? 'The sample result is incomplete, so this card still needs a decision.'
        : 'The sample result matches the requested behaviour.',
      remainingQuestion: needs ? `Does ${card.title.toLowerCase()} meet the sample requirement?` : null,
      nextStep: needs
        ? 'Review the missing proof, then skip or approve.'
        : 'Spot-check the sample result, then approve or skip.',
      testGap:
        card.id === 'DEMO-32'
          ? 'The sample suite does not cover a second site switch. The observed chart range still held.'
          : null,
    },
    criteriaIntro: needs
      ? 'These are the sample worker results. Independent review has not closed every check.'
      : 'Independent review checked the sample result against the request.',
    criteria: [criterion(card, { sourceState: media.state === 'available' ? 'available' : media.state })],
    background: [
      `Sample objective for ${card.area}.`,
      'This invented record is separate from the live review queue.',
    ],
    sources: [{ label: 'Sample source', url: null, unavailableReason: 'Sample records have no live source.' }],
    sourceLine: 'Sample lab · generated fixture',
  }
}

const details = new Map(SAMPLE_QUEUE.cards.map((card) => [card.id, detailFor(card)]))

export function sampleCard(id: string): CardAnswer | null {
  const card = details.get(id)
  if (!card) return null
  return {
    snapshotId: SAMPLE_QUEUE.snapshotId,
    sample: true,
    liveActionsEnabled: false,
    card,
  }
}
