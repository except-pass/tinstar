import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { inspectorChecks } from '../../src/server/tinsnips/findings'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { DetailView } from '../../src/tinsnips/review/DetailView'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'

it('lists what Inspector found, with its proof links, on a card without a list of criteria', () => {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  answer.packet.plan[0]!.criterion_id = 'no-criteria'
  const finding = (criterion_id: string, state: string, evidence_ids: string[], extra: object) => ({ criterion_id, state, evidence_ids, ...extra })
  const failed = finding('OMITTED-02', 'fail', ['comment-7', 'opened-pr-demo/lamps-12'], { note: 'The red lamp is off. | proof: The picture is dark.', remaining_gap: 'Repair the red lamp.' })
  Object.assign(answer.verdict!, {
    findings: [finding('no-criteria', 'unknown', [], { note: 'No list.' }), failed],
    omitted_criteria_caught: ['OMITTED-01: The blue lamp is on.', 'OMITTED-02: The red lamp is on.'],
    proof_links: [{ label: 'comment-7', url: 'https://example.org/card?comment=7', kind: 'jira_comment' }, { label: 'opened-image-original', url: '/api/tinsnips/media/DEMO-202/original', kind: 'image' }],
    model_draft: { findings: [finding('OMITTED-01', 'pass', ['opened-image-original'], { note: 'It is on.', opened_proof: 'The picture is blue.' }), { ...failed, state: 'pass' },
      finding('OMITTED-09', 'pass', [], { note: 'Named nowhere.' })] },
  })
  answer.checks = inspectorChecks(answer.packet, answer.verdict!, answer.media)
  const none = vi.fn()
  render(<DetailView card={mapCardAnswer(answer).card} gathering={false} sample actionsEnabled position={1} total={1} changedMeanwhile={false} stagedApproval={false}
    restore={null} busy={false} actionError={null} receiptMessage={null} refreshing={false} remainingApprovals={0} onClose={none} onSkip={none}
    onApprove={none} onStageApproval={none} onRefreshEvidence={none} onLeaveForEvidence={none} onRestoreUsed={none} onApproveRest={none} />)
  fireEvent.click(screen.getByText('more'))
  fireEvent.click(screen.getByText(/Checks and evidence/))
  expect(screen.getByText('2 checks')).toBeInTheDocument()
  expect(screen.queryByText(/OMITTED|no-criteria|Named nowhere/)).not.toBeInTheDocument()
  const row = (name: string) => within(screen.getByText(name).closest('.check') as HTMLElement)
  const blue = row('The blue lamp is on.')
  expect(blue.getByText('It is on. Proof: The picture is blue.')).toBeInTheDocument()
  expect(blue.getByText('Seen by Inspector, not confirmed')).toBeInTheDocument()
  expect(blue.getByRole('link', { name: 'sample.mp4', hidden: true })).toHaveAttribute('href', '/api/tinsnips/media/DEMO-202/original')
  const red = row('The red lamp is on.')
  expect(red.getByText('Failed')).toBeInTheDocument()
  expect(red.getByText('Repair the red lamp.')).toBeInTheDocument()
  expect(red.getByRole('link', { name: 'Comment 7', hidden: true })).toHaveAttribute('href', 'https://example.org/card?comment=7')
  expect(red.getByRole('link', { name: 'PR 12', hidden: true })).toHaveAttribute('href', 'https://github.com/demo/lamps/pull/12')
})
