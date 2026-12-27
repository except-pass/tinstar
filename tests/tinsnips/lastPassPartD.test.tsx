import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { DetailView } from '../../src/tinsnips/review/DetailView'

const noop = () => {}

it('D5: shows only top line, clip, caption, title/result once, and moves extras behind more', () => {
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(c => c.packet.card_key === 'DEMO-202')!)
  const clipSentence = 'The updated counter skipped both repeats.'
  raw.chapters = [{
    ...raw.chapters[0]!,
    chapter_id: 'clip-1',
    media_url: '/api/tinsnips/media/DEMO-202/clip-1',
    original_url: '/api/tinsnips/media/DEMO-202/rec-1',
    narrated: true,
    decisive_moment: clipSentence,
    captions: [{ start_s: 0, end_s: 3, text: clipSentence }],
    narration_cues: [{ cue_id: 'c1', start_s: 0, end_s: 3, text: clipSentence }],
    blocks: [{
      block_id: 'blk-1',
      format: 'sequence',
      title: raw.packet.card_title,
      summary: clipSentence,
      source_evidence_ids: ['rec-1'],
      criterion_ids: ['AC-01'],
      original_time_range: { start_s: 0, end_s: 3 },
      timed_captions: [{ start_s: 0, end_s: 3, text: clipSentence }],
      narration_cues: [{ cue_id: 'c1', start_s: 0, end_s: 3, text: clipSentence }],
      silent_stretches: [],
      evidence_categories: ['visual'],
      steps: [{
        step_id: 's1',
        timestamp_label: '0.0s',
        timestamp_s: 0,
        actor: 'Recording',
        action: 'rec-1.mp4',
        observation: 'Skipped repeat samples cleanly.',
        decisive: true,
        source_evidence_id: 'rec-1',
        media_url: '/api/tinsnips/media/DEMO-202/rec-1',
        poster_url: null,
        media_caption: 'rec-1.mp4',
      }],
    }],
  }]
  raw.media = [
    { media_id: 'rec-1', card_key: 'DEMO-202', filename: 'rec-1.mp4', mime_type: 'video/mp4', size_bytes: 100, duration_s: 3, access: 'available', access_reason: null, current: true, media_url: '/api/tinsnips/media/DEMO-202/rec-1' },
    { media_id: 'rec-2', card_key: 'DEMO-202', filename: 'rec-2.mp4', mime_type: 'video/mp4', size_bytes: 100, duration_s: 3, access: 'available', access_reason: null, current: true, media_url: '/api/tinsnips/media/DEMO-202/rec-2' },
    { media_id: 'rec-3', card_key: 'DEMO-202', filename: 'rec-3.mp4', mime_type: 'video/mp4', size_bytes: 100, duration_s: 3, access: 'available', access_reason: null, current: true, media_url: '/api/tinsnips/media/DEMO-202/rec-3' },
  ]
  const detail = mapCardAnswer(raw).card
  detail.finding.observation = clipSentence

  render(
    <DetailView
      card={detail}
      sample={false}
      gathering={false}
      actionsEnabled
      changedMeanwhile={false}
      stagedApproval={false}
      restore={null}
      busy={false}
      actionError={null}
      receiptMessage={null}
      refreshing={false}
      onClose={noop}
      onSkip={noop}
      onApprove={noop}
      onStageApproval={noop}
      onRefreshEvidence={noop}
      onOpenEvidence={noop}
      onLeaveForEvidence={noop}
      onRestoreUsed={noop}
    />,
  )

  const dialog = screen.getByRole('dialog')
  // Recording switch is shown cleanly, WITHOUT "Narrated clip" label or "1 of 3" row
  expect(within(dialog).getByRole('button', { name: 'Narrated clip' })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Original recording' })).toBeInTheDocument()
  expect(dialog.querySelector('#visual .ehead')).toBeNull()
  expect(within(dialog).queryByText('1 of 3')).toBeNull()
  // Sentence shown only once (caption), not repeated below
  expect(within(dialog).getAllByText(clipSentence)).toHaveLength(1)
  // No Decisive moment / Proof badges / step list / Open original / 0.0s / filename above more
  expect(within(dialog).queryByText(/Decisive moment/i)).toBeNull()
  expect(within(dialog).queryByText(/Proof recording/i)).toBeNull()
  expect(within(dialog).queryByText('Open original')).toBeNull()
  expect(within(dialog).queryByText('0.0s')).toBeNull()
  expect(within(dialog).queryByText('rec-1.mp4')).toBeNull()

  // Opening more reveals Open original and step details (still without Decisive moment badge)
  fireEvent.click(within(dialog).getByText('more'))
  expect(within(dialog).getByRole('link', { name: 'Open original' })).toBeInTheDocument()
  expect(within(dialog).getByText('rec-1.mp4')).toBeInTheDocument()
  expect(within(dialog).queryByText(/Decisive moment/i)).toBeNull()
})

it('D5: hides the Narrated clip / Original recording switch when original is a text file', () => {
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(c => c.packet.card_key === 'DEMO-202')!)
  raw.chapters = [{
    ...raw.chapters[0]!,
    chapter_id: 'clip-txt',
    media_url: '/api/tinsnips/media/DEMO-202/clip-txt',
    original_url: '/api/tinsnips/media/DEMO-202/m-txt',
    narrated: true,
    blocks: [],
  }]
  raw.media = [
    { media_id: 'm-txt', card_key: 'DEMO-202', filename: 'counter.txt', mime_type: 'text/plain', size_bytes: 50, duration_s: null, access: 'available', access_reason: null, current: true, media_url: '/api/tinsnips/media/DEMO-202/m-txt' },
  ]
  const detail = mapCardAnswer(raw).card
  render(
    <DetailView
      card={detail}
      sample={false}
      gathering={false}
      actionsEnabled
      changedMeanwhile={false}
      stagedApproval={false}
      restore={null}
      busy={false}
      actionError={null}
      receiptMessage={null}
      refreshing={false}
      onClose={noop}
      onSkip={noop}
      onApprove={noop}
      onStageApproval={noop}
      onRefreshEvidence={noop}
      onOpenEvidence={noop}
      onLeaveForEvidence={noop}
      onRestoreUsed={noop}
    />,
  )
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).queryByRole('button', { name: 'Original recording' })).toBeNull()
  expect(within(dialog).queryByRole('button', { name: 'Narrated clip' })).toBeNull()
})
