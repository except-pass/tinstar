import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ownerDecision, QUESTION_INCOMPLETE } from '../../src/shared/ownerDecision'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { DetailView } from '../../src/tinsnips/review/DetailView'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'

function show(question: string, extra: object = {}, change: Partial<(typeof TINSNIPS_API_FIXTURE_V1.cards)[number]> = {}, action: 'needs_owner' | 'return' = 'needs_owner') {
  const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  answer.verdict!.recommendation.action = action
  answer.verdict!.recommendation.remaining_question = question
  answer.decision = ownerDecision({ ...answer.verdict!, ...extra })
  if (!answer.decision!.answerable) answer.destination = null
  const { card } = mapCardAnswer({ ...answer, ...change })
  const none = vi.fn()
  render(<DetailView card={card} gathering={false} sample actionsEnabled changedMeanwhile={false} stagedApproval={false}
    restore={null} busy={false} actionError={null} receiptMessage={null} onClose={none} onSkip={none}
    onApprove={none} onStageApproval={none} onLeaveForEvidence={none} onRestoreUsed={none} />)
  fireEvent.click(screen.getByText('more'))
  return screen.queryByRole('heading', { name: 'Your decision' })?.parentElement ?? null
}

it('shows what was done and what was approved in the decision box, with the rest behind Show all', () => {
  const box = within(show('Do you approve the action shown below?', { exception_record: { comparison: {
    what_was_done: 'Repainted the first lamp. Repainted the second lamp. Repainted the door.',
    owner: { text: 'Repaint lamp 2 only.', day: '2026-01-05', recorder: 'owner' },
  } } })!)
  expect(box.getByText('Do you approve this?')).toBeInTheDocument()
  expect(box.getByRole('heading', { name: 'What was done' })).toBeInTheDocument()
  expect(box.queryByText(/Repainted the door/)).not.toBeInTheDocument()
  expect(box.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
  expect(box.getByRole('heading', { name: 'What you approved on 5 January 2026' })).toBeInTheDocument()
  expect(box.getByText('Repaint lamp 2 only.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled()
})

it('lists the other open points under the question', () => {
  const findings = [{ state: 'unknown', remaining_gap: 'Show the red lamp.' }, { state: 'unknown', remaining_gap: 'Show the door handle.' }]
  const box = show('Do you accept the red lamp, and 1 more, see the notes?', { findings })!
  expect(box).toHaveTextContent('Do you accept the red lamp?Also openShow the door handle.')
  expect(box).not.toHaveTextContent('see the notes')
})

it('shows no decision box and keeps Accept card off when the question names nothing', () => {
  expect(show('Do you approve the action shown below?')).toBeNull()
  expect(screen.getByText(QUESTION_INCOMPLETE)).toBeInTheDocument()
  expect(screen.getByText('Accept card is off until Inspector asks again.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Accept card' })).not.toBeInTheDocument()
})

it('shows the work for the worker on a returned card, not as a question to the owner', () => {
  expect(show('Can you repaint the red lamp and show a photo, and 3 more, see the notes?', {}, { destination: null }, 'return')).toBeNull()
  const block = screen.getByRole('heading', { name: 'What has to be fixed' }).parentElement!
  expect(block).toHaveTextContent('Repaint the red lamp and show a photo.')
  expect(block).not.toHaveTextContent('?')
  expect(screen.queryByRole('button', { name: 'Accept card' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled()
})

it('keeps the decision box on a returned card that asks the owner for an approval', () => {
  expect(show('Do you approve keeping the red lamp?', {}, { destination: null }, 'return')).toHaveTextContent('Do you approve keeping the red lamp?')
  expect(screen.queryByRole('heading', { name: 'What has to be fixed' })).not.toBeInTheDocument()
})

it('shows the reason of a hold instead of the question', () => {
  const box = show('Do you approve the action shown below?', {}, { hold: { kind: 'blocker', text: 'Waits for the paint.' } })!
  expect(box).toHaveTextContent('Waits for the paint.')
  expect(screen.queryByText(QUESTION_INCOMPLETE)).not.toBeInTheDocument()
})

it('shows the reserved question once on the Individual row and immediately on opening, even without an owner note', async () => {
  const client = new SampleTinSnipsClient()
  const load = client.loadCard.bind(client)
  client.loadCard = async id => {
    const answer = await load(id)
    answer.card.ownerNote = null
    return answer
  }
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  const question = 'Does the sample spacing feel balanced?'
  const row = await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ })
  expect(within(row).getByText(question)).toBeVisible()
  fireEvent.click(row)
  const card = within(await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' }))
  expect(card.getByText(question)).toBeVisible()
  fireEvent.click(card.getByText('more'))
  expect(card.getAllByText(question)).toHaveLength(1)
})

it('keeps ordinary owner questions off Individual rows', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  const row = queue.cards.find(card => card.id === 'DEMO-201')!
  row.ownerReserved = false
  row.ownerQuestion = 'Should we change the color?'
  client.loadQueue = async () => queue
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  const button = await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ })
  expect(button).not.toHaveTextContent(row.ownerQuestion)
})
