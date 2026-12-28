import { fireEvent, render, screen, within } from '@testing-library/react'

import { describe, expect, it, vi } from 'vitest'
import { DetailView } from '../../src/tinsnips/review/DetailView'
import { QueueView } from '../../src/tinsnips/review/QueueView'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips detail screen', () => {
  it('opens the same detail view from a row with top ID/context, Close, and deduplicated written result', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    const opened = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(opened).getByText(/^DEMO-201/)).toBeInTheDocument()
    expect(within(opened).getByRole('button', { name: 'Close' })).toBeInTheDocument()
    expect(within(opened).queryByRole('button', { name: /Queue/ })).toBeNull()
    expect(screen.getByText('You asked for')).toBeVisible()
    expect(screen.getByText('You got')).toBeVisible()
    expect(opened.querySelector('.owner-question')).toBeTruthy()
    expect(opened.querySelector('.owner-question')?.closest('.question')).toBeNull()
    expect(screen.queryByText('The problem')).toBeNull()
    expect(screen.queryByText('What we asked for')).toBeNull()
    expect(screen.queryByRole('heading', { name: /Inspector/ })).toBeNull()
    expect(screen.queryByText('Original design and background')).toBeNull()
    fireEvent.click(screen.getByText('more'))
    expect(screen.getByText('What we asked for')).toBeVisible()
    expect(screen.getByRole('heading', { name: /Inspector/ })).toBeVisible()
    expect(screen.getByText('Original design and background')).toBeVisible()
    expect(screen.queryByText(/Checks and evidence/)).toBeVisible()
    expect(screen.getByText('Implementation and sources')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Send Back' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeInTheDocument()
    fireEvent.click(within(opened).getByRole('button', { name: 'Close' }))

    fireEvent.click(screen.getByRole('button', { name: /Keep sample export jobs idempotent/ }))
    const detail = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    expect(within(detail).queryByText('1 of 2')).toBeNull()
    expect(within(detail).getByRole('heading', { level: 2, name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
  })

  it('shows topic in top line or card ID alone when topic is absent', async () => {
    const client = new SampleTinSnipsClient()
    const base = (await client.loadCard('DEMO-201')).card
    const props = {
      gathering: false, sample: false, actionsEnabled: true, changedMeanwhile: false,
      stagedApproval: false, restore: null, busy: false, actionError: null,
      receiptMessage: null,
      onClose: vi.fn(), onSkip: vi.fn(), onApprove: vi.fn(), onStageApproval: vi.fn(),
      onLeaveForEvidence: vi.fn(), onRestoreUsed: vi.fn(),
    }
    const { rerender } = render(<DetailView {...props} card={{ ...base, area: 'Portal' }} topic="Fleet portal" />)
    expect(screen.getByText('DEMO-201 · Fleet portal')).toBeInTheDocument()

    rerender(<DetailView {...props} card={{ ...base, area: 'Portal' }} topic={null} />)
    expect(screen.getByText('DEMO-201')).toBeInTheDocument()
    expect(screen.queryByText(/DEMO-201 ·/)).toBeNull()
  })

  it('shows one deduplicated lead result sentence under the title on written cards only', async () => {
    const client = new SampleTinSnipsClient()
    const base = (await client.loadCard('DEMO-202')).card
    const written = {
      ...base,
      chapters: [],
      recordings: [],
      media: { ...base.media, kind: 'none' as const, clipSrc: null, originalSrc: null },
      ownerNote: { askedFor: 'Fix export', got: 'Got line from owner note.', notPerfect: null, question: '', more: '' },
      finding: { ...base.finding, form: 'recommend' as const, observation: 'First finding sentence. Second sentence.' },
    }
    const props = {
      gathering: false, sample: false, actionsEnabled: true, changedMeanwhile: false,
      stagedApproval: false, restore: null, busy: false, actionError: null,
      receiptMessage: null,
      onClose: vi.fn(), onSkip: vi.fn(), onApprove: vi.fn(), onStageApproval: vi.fn(),
      onLeaveForEvidence: vi.fn(), onRestoreUsed: vi.fn(),
    }

    // 1. Shows the plain sentence as consistent title and ownerNote.got once under it.
    const { rerender } = render(<DetailView {...props} card={written} topicLine="Line shown in topic list." />)
    expect(screen.getByRole('heading', { name: 'Line shown in topic list.' })).toBeInTheDocument()
    expect(screen.getAllByText('Got line from owner note.')).toHaveLength(1)
    expect(screen.queryByText('You got')).toBeNull()

    // 2. Falls back to ownerNote.got without showing You got twice.
    rerender(<DetailView {...props} card={written} topicLine={null} />)
    expect(screen.getAllByText('Got line from owner note.')).toHaveLength(1)
    expect(screen.queryByText('You got')).toBeNull()

    // 3. Falls back to first finding sentence without repeating it inside more when single-sentence.
    const singleObs = {
      ...written,
      ownerNote: null,
      finding: { ...written.finding, observation: 'Only finding sentence.' },
    }
    rerender(<DetailView {...props} card={singleObs} topicLine={null} />)
    expect(screen.getByText('Only finding sentence.')).toBeInTheDocument()
    fireEvent.click(screen.getByText('more'))
    expect(screen.getAllByText('Only finding sentence.')).toHaveLength(1)

    // 4. Shows no invented sentence when none exists.
    rerender(<DetailView {...props} card={{ ...singleObs, finding: { ...singleObs.finding, observation: '', unverifiedNote: 'Not checked yet.' }, criteria: [] }} topicLine={null} />)
    expect(document.querySelector('.reading .lead')).toBeNull()
  })

  it('keeps worker reports and independent results separate and shows missing proof', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByText('more'))
    fireEvent.click(await screen.findByText(/Checks and evidence/))
    expect(screen.queryByText('Worker report')).not.toBeInTheDocument()
    expect(screen.queryByText('Independent result')).not.toBeInTheDocument()
    expect(screen.getByText('Not checked')).toBeInTheDocument()
  })

  it('shows a prepared clip title and keeps the full card title under more', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    queue.cards = queue.cards.map(card => card.id === 'DEMO-202' ? { ...card, preparedTitle: 'Sample clip title' } : card)
    const answer = await client.loadCard('DEMO-202')
    answer.card.preparedTitle = 'Sample clip title'
    client.loadQueue = async () => queue
    client.loadCard = async () => answer
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Sample clip title/ }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Sample clip title' })).toBeInTheDocument()
    expect(screen.queryByText('Keep sample export jobs idempotent')).toBeNull()
    fireEvent.click(screen.getByText('more'))
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeVisible()
  })

  it('says in local time when the card was last read', async () => {
    vi.stubEnv('TZ', 'Asia/Kolkata')
    try {
      const client = new SampleTinSnipsClient()
      const answer = await client.loadCard('DEMO-202')
      answer.card.readAt = '2026-12-24T09:20:00.000Z'
      client.loadCard = async () => answer
      render(<TinSnipsApp client={client} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(answer.card.title) }))
      fireEvent.click(await screen.findByText('more'))
      expect(screen.getByText('Last read 24 Dec, 14:50')).toBeVisible()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('shows each additional finding as a plain line in view without expanding more', async () => {
    const client = new SampleTinSnipsClient()
    const base = (await client.loadCard('DEMO-202')).card
    const props = {
      gathering: false, sample: false, actionsEnabled: true, changedMeanwhile: false,
      stagedApproval: false, restore: null, busy: false, actionError: null,
      receiptMessage: null,
      onClose: vi.fn(), onSkip: vi.fn(), onApprove: vi.fn(), onStageApproval: vi.fn(),
      onLeaveForEvidence: vi.fn(), onRestoreUsed: vi.fn(),
    }
    const { rerender } = render(
      <DetailView {...props} card={{ ...base, secondLookRemark: 'See https://example.org/log.\nSee https://example.org/note.' }} />,
    )
    expect(screen.getByRole('heading', { name: /Additional findings from the checks \(not acceptance criteria\)/ })).toBeVisible()
    const remarkLine = screen.getByText('See https://example.org/log.')
    expect(remarkLine).toBeVisible()
    expect(screen.getByText('See https://example.org/note.')).toBeVisible()
    expect(remarkLine.querySelector('a')).toBeNull()
    expect(remarkLine.closest('details')).toBeNull()

    rerender(<DetailView {...props} card={{ ...base, secondLookRemark: null }} />)
    expect(screen.queryByText(/Additional findings from the checks/)).toBeNull()
  })

  it('shows checked on the short reading on the Individual list row and opened card only when marked', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    const baseCard = (await client.loadCard('DEMO-202')).card
    const markedRow = { ...queue.cards.find(c => c.id === 'DEMO-202')!, shortReading: true }
    const unmarkedRow = { ...queue.cards.find(c => c.id === 'DEMO-201')!, shortReading: false }

    const { rerender } = render(
      <QueueView
        answer={{ ...queue, cards: [markedRow, unmarkedRow], topics: [] }}
        tab="single"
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
    expect(screen.getAllByText('checked on the short reading')).toHaveLength(1)
    expect(screen.getByRole('button', { name: /DEMO-202/ })).toHaveTextContent('checked on the short reading')
    expect(screen.getByRole('button', { name: /DEMO-201/ })).not.toHaveTextContent('checked on the short reading')

    const detailProps = {
      gathering: false, sample: false, actionsEnabled: true, changedMeanwhile: false,
      stagedApproval: false, restore: null, busy: false, actionError: null,
      receiptMessage: null,
      onClose: vi.fn(), onSkip: vi.fn(), onApprove: vi.fn(), onStageApproval: vi.fn(),
      onLeaveForEvidence: vi.fn(), onRestoreUsed: vi.fn(),
    }
    rerender(<DetailView {...detailProps} card={{ ...baseCard, shortReading: true }} />)
    const detailLine = screen.getByText('checked on the short reading')
    expect(detailLine).toBeVisible()
    expect(detailLine.closest('details')).toBeNull()

    rerender(<DetailView {...detailProps} card={{ ...baseCard, shortReading: false }} />)
    expect(screen.queryByText('checked on the short reading')).toBeNull()
  })
})
