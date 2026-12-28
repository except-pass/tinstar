import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { TinSnipsClient } from '../../src/tinsnips/review/client'
import { FindingText } from '../../src/tinsnips/review/FindingText'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

it('folds a 3000-character report and preserves a long identifier and labelled observations', () => {
  const identifier = 'x'.repeat(200)
  const text = ('First sentence. Second sentence. ' + identifier).padEnd(3000, 'y')
  const view = render(<FindingText tester text={text} />)
  expect(view.container).not.toHaveTextContent(identifier)
  fireEvent.click(screen.getByText('Show all'))
  expect(view.container).toHaveTextContent(text)
  fireEvent.click(screen.getByText('Show less'))
  view.rerender(<FindingText text={`Observed a change. | Proof: ${identifier} | Gap: No capture`} />)
  expect(screen.getByText('Proof').tagName).toBe('SMALL')
  expect(screen.getByText('Proof').parentElement).toHaveTextContent(identifier)
  expect(view.container.querySelectorAll('p')).toHaveLength(3)
})

it('shows progress until the first queue arrives', () => {
  const client = new SampleTinSnipsClient()
  vi.spyOn(client, 'loadQueue').mockReturnValue(new Promise(() => {}))
  render(<TinSnipsApp client={client} />)
  expect(screen.getByRole('status')).toHaveTextContent('Reading the review queue')
  expect(screen.getByRole('progressbar')).toBeInTheDocument()
})

it('offers a non-writing way past an unreadable card', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  const card = queue.cards.find(item => item.group === 'needs_input')!
  card.cardUrl = '/browse/DEMO-201'
  vi.spyOn(client, 'loadQueue').mockResolvedValue(queue)
  vi.spyOn(client, 'loadCard').mockRejectedValue(new Error('Source unavailable'))
  const skip = vi.spyOn(client, 'skip')
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Source unavailable')
  expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(card.title)
  expect(screen.getByRole('link', { name: 'Open in Jira' })).toHaveAttribute('href', card.cardUrl)
  vi.mocked(client.loadCard).mockRestore()
  fireEvent.click(screen.getByText('Continue'))
  await screen.findByRole('button', { name: 'Skip' })
  expect(skip).not.toHaveBeenCalled()
})

it.each(['pictures', 'recordings'] as const)('switches six %s by short labels and retains the filename', async kind => {
  const client = new SampleTinSnipsClient()
  const answer = await client.loadCard('DEMO-202')
  const files = Array.from({ length: 6 }, (_, i) => ({ src: '/file-' + i, label: 'x'.repeat(200) + i }))
  answer.card[kind] = files
  answer.card.chapters = []
  answer.card.media.kind = kind === 'pictures' ? 'image' : 'video'
  answer.card.media.originalSrc = files[0]!.src
  answer.card.media.clipSrc = null
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const dialog = within(await screen.findByRole('dialog', { name: answer.card.title }))
  if (kind === 'recordings') fireEvent.click(dialog.getByText('more'))
  fireEvent.click(dialog.getByRole('button', { name: '6 of 6' }))
  expect(dialog.getByText(files[5]!.label)).toBeInTheDocument()
  expect(document.querySelector(kind === 'pictures' ? '.viewer img' : '.viewer video')).toHaveAttribute('src', files[5]!.src)
})

it('shows the initial count and preserves full source history without an empty area separator', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  const answer = await client.loadCard('DEMO-202')
  const description = 'a'.repeat(3000)
  answer.card.history = [{ id: 'source', title: 'Test notes', description, links: [] }]
  answer.card.area = 'Not recorded'
  answer.card.workItem = null
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  const source: TinSnipsClient = client
  vi.spyOn(source, 'loadQueue').mockImplementation(async onCount => {
    onCount?.(6)
    return queue
  })
  render(<TinSnipsApp client={source} />)
  expect(screen.getByRole('status')).toHaveTextContent('Reading 6 cards')
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  fireEvent.click(screen.getByText('more'))
  expect(dialog.querySelector('.crumb')?.textContent?.trim()).toBe('DEMO-202')
  fireEvent.click(screen.getByText('Implementation and sources'))
  fireEvent.click(screen.getByText('Source history'))
  expect(screen.getByText(description)).toBeVisible()
})

it('shows Narrated Snip or Written review in Individual without thumbnails', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  queue.sample = false
  const first = queue.cards.find(card => card.group === 'needs_input')!
  first.hasClip = true
  first.hasRemarks = true
  const second = queue.cards.find(card => card.group === 'recommended')!
  second.hasClip = false
  vi.spyOn(client, 'loadQueue').mockResolvedValue(queue)
  const read = vi.spyOn(client, 'loadCard')
  const view = render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  expect(await screen.findByText(first.title)).toBeInTheDocument()
  expect(screen.getByText('Additional remarks')).toBeVisible()
  expect(view.container.querySelector('.thumb')).toBeNull()
  expect(screen.getByText(`${first.id} · Narrated Snip`)).toBeInTheDocument()
  expect(screen.getByText(`${second.id} · Written review`)).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(read.mock.calls.every(([id]) => queue.cards.some(card => card.id === id && card.group !== 'gathering'))).toBe(true)
})

it('keeps one project label and omits missing context and narration on a picture', async () => {
  const client = new SampleTinSnipsClient()
  const answer = await client.loadCard('DEMO-202')
  Object.assign(answer.card, {
    area: 'Export preview',
    workItem: { label: 'Export preview', url: null, unavailableReason: null },
    problem: 'Not recorded', askedFor: 'Not recorded', chapters: [], recordings: [],
    pictures: [{ src: '/preview.png', label: 'Preview' }], voiceNotice: 'No narration available.',
  })
  Object.assign(answer.card.media, { kind: 'image', originalSrc: '/preview.png', clipSrc: null })
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  fireEvent.click(within(dialog).getByText('more'))
  expect(dialog.querySelector('.crumb')?.textContent).toBe('Export preview · DEMO-202')
  expect(dialog.querySelector('.story')).toBeNull()
  expect(dialog.querySelector('.viewer img')).toBeInTheDocument()
  expect(dialog).not.toHaveTextContent('No narration available.')
})

it.each([true, false])('marks only isolated records on the queue and opened card (isolated %s)', async isolated => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  queue.sample = isolated
  queue.liveActionsEnabled = true
  vi.spyOn(client, 'loadQueue').mockResolvedValue(queue)
  render(<TinSnipsApp client={client} />)
  const indTab = await screen.findByRole('button', { name: /^Individual/ })
  expect(screen.queryAllByText('TEST RECORDS')).toHaveLength(isolated ? 1 : 0)
  fireEvent.click(indTab)
  fireEvent.click(screen.getByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' }))
  expect(dialog.queryAllByText('TEST RECORDS')).toHaveLength(isolated ? 1 : 0)
})

it('shows one plain card introduction and chapter notes without placeholders or a synthetic tester report', async () => {
  const client = new SampleTinSnipsClient()
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(item => item.packet.card_key === 'DEMO-201')!)
  const context = raw.presentation!.context
  const missing = 'The card states no checks.'
  const summary = 'These rows overlap. The timer is unrelated.'
  Object.assign(context, { from_card: summary, problem: 'Not recorded', original_design_intent: 'Not recorded',
    background: summary, broader_objective: 'Not recorded', site_or_env: 'Not recorded', date_label: 'Not recorded',
    takeaway_observed: 'Independent review is missing.', sources_history: [], takeaway_primary_links: [] })
  raw.packet.plan = [{ ...raw.packet.plan[0]!, criterion_id: 'no-criteria' }]
  raw.packet.findings = [{ ...raw.packet.findings[0]!, criterion_id: 'no-criteria', note: missing, basis: 'reported' }]
  raw.packet.evidence = []
  raw.verdict = null
  raw.chapters = []
  raw.media = []
  raw.chapter_notes = ['No clip was supplied.', 'No clip was supplied.']
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  expect(dialog).not.toHaveTextContent(/Not recorded|no-criteria|What the tester saw|The problem|What we asked for/)
  expect(dialog.querySelector('#visual')).toBeNull()
  expect(within(dialog).queryByText(missing)).toBeNull()
  fireEvent.click(within(dialog).getByText('more'))
  expect(within(dialog).getByText('From the card')).toBeVisible()
  expect(within(dialog).getByText(summary)).toBeVisible()
  fireEvent.click(within(dialog).getByText(/Checks and evidence/))
  expect(within(dialog).getAllByText(missing)).toHaveLength(1)
  expect(dialog.querySelector('video')).toBeNull()
})

it('does not say where a clip was recorded, and keeps the media label', async () => {
  const client = new SampleTinSnipsClient()
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(item => item.packet.card_key === 'DEMO-202')!)
  raw.packet.evidence[0]!.environment = 'production'
  raw.presentation!.context.site_or_env = 'production'
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(raw.packet.card_title) }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  expect(dialog.querySelector('#visual .ehead')).toBeNull()
  fireEvent.click(within(dialog).getByText('more'))
  expect(within(dialog).getByText('Implementation and sources')).toBeVisible()
  expect(dialog).not.toHaveTextContent(/production/i)
})

it.each([
  ['missing_media', 'No recording or picture on this card.'],
  ['access_denied', 'The recording is private.'],
  ['render_failed', 'The clip could not be created.'],
] as const)('shows one quiet line for %s, without a second set of checks', async (fallback, message) => {
  const client = new SampleTinSnipsClient()
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  raw.media = []
  raw.chapter_notes = ['Additional checking notes.']
  Object.assign(raw.chapters[0]!, {
    current: false, media_url: null, original_url: null, fallback_reason: fallback,
    fallback_text: fallback === 'missing_media' ? undefined : message,
  })
  raw.presentation!.chapters[0]!.blocks = [{ ...raw.presentation!.chapters[0]!.blocks[0]!,
    format: 'evidence_summary', fallback_reason: 'missing_media', supported_claims: [], unresolved_checks: [],
    sources: [], reconstruction_disclaimer: null }]
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  if (fallback === 'missing_media') {
    expect(dialog.querySelector('#visual')).toBeNull()
    fireEvent.click(within(dialog).getByText('more'))
    expect(within(dialog).getByText(message)).toBeVisible()
  } else {
    expect(dialog.querySelector('#visual')?.textContent).toBe(message)
    expect(dialog.querySelector('#visual video')).toBeNull()
    fireEvent.click(within(dialog).getByText('more'))
  }
  expect(within(dialog).getByText(/Checks and evidence/)).toBeVisible()
})

it('shows only the first two sentences of the Inspector short reason until expanded', async () => {
  const client = new SampleTinSnipsClient()
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  raw.verdict!.short_reason = 'The export finished. It ran once. The log confirms it.'
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  fireEvent.click(within(dialog).getByText('more'))
  const finding = within(dialog.querySelector<HTMLElement>('.finding')!)
  expect(finding.getByText('The export finished. It ran once.')).toBeVisible()
  expect(finding.queryByText(/The log confirms it/)).toBeNull()
  fireEvent.click(finding.getByText('Show all'))
  expect(finding.getByText(/The log confirms it/)).toBeVisible()
})

it('shows no artificial decision or internal criterion id for an unchecked card', async () => {
  const client = new SampleTinSnipsClient()
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  raw.verdict = null
  raw.verdict_currency = 'missing'
  raw.packet.recommendation.remaining_question = 'Collect proof for no-criteria.'
  raw.packet.plan[0]!.criterion_id = 'no-criteria'
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  fireEvent.click(within(dialog).getByText('more'))
  fireEvent.click(within(dialog).getByText(/Checks and evidence/))
  expect(within(dialog).getByText('Not checked yet.')).toBeVisible()
  expect(dialog).not.toHaveTextContent(/no-criteria|Your decision|What the tester saw/)
})

it('shows the queue title and loading line before the detail response arrives', async () => {
  const client = new SampleTinSnipsClient()
  vi.spyOn(client, 'loadCard').mockReturnValue(new Promise(() => {}))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const pending = within(screen.getByRole('dialog'))
  expect(pending.getByRole('heading')).toHaveTextContent('Keep sample export jobs idempotent')
  expect(pending.getByRole('status')).toHaveTextContent('The details are still loading.')
  expect(pending.queryByText('Accept card')).toBeNull()
  fireEvent.click(pending.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('uses previous and next for long picture sets and stops at both ends', async () => {
  const client = new SampleTinSnipsClient()
  const answer = await client.loadCard('DEMO-202')
  answer.card.chapters = []
  answer.card.pictures = Array.from({ length: 7 }, (_, i) => ({ src: '/image-' + i, label: 'Frame ' + i }))
  Object.assign(answer.card.media, { kind: 'image', originalSrc: '/image-0', clipSrc: null })
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  const previous = within(dialog).getByRole('button', { name: 'Previous' })
  const next = within(dialog).getByRole('button', { name: 'Next' })
  expect(previous).toBeDisabled()
  expect(within(dialog).getByText('Picture 1 of 7')).toBeVisible()
  for (let i = 1; i < 7; i++) fireEvent.click(next)
  expect(next).toBeDisabled()
  expect(dialog.querySelector('.viewer img')).toHaveAttribute('src', '/image-6')
  fireEvent.click(previous)
  expect(within(dialog).getByText('Picture 6 of 7')).toBeVisible()
  expect(dialog.querySelector('.viewer img')).toHaveAttribute('src', '/image-5')
})

it('labels links in findings without losing the destination or surrounding punctuation', () => {
  const leave = vi.fn()
  const pull = 'https://code.example/demo/app/pull/17'
  const log = 'https://reports.example/builds/123/test?view=full'
  const view = render(<FindingText text={`See ${pull} and (${log}).`} onLeave={leave} />)
  expect(view.container).toHaveTextContent('See Pull request 17 and (reports.example).')
  expect(screen.getByRole('link', { name: 'Pull request 17' })).toHaveAttribute('href', pull)
  const link = screen.getByRole('link', { name: 'reports.example' })
  expect(link).toHaveAttribute('href', log)
  fireEvent.click(link)
  expect(leave).toHaveBeenCalledOnce()
})

it.each(['video', 'image'] as const)('shows the original %s inline when an older clip is set aside', async kind => {
  const client = new SampleTinSnipsClient()
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
  raw.media = [{ ...raw.media[0]!, mime_type: kind === 'video' ? 'video/mp4' : 'image/png' }]
  raw.chapters = []
  raw.chapter_unavailable_reason = 'The saved clip needs to be refreshed.'
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  const visual = dialog.querySelector<HTMLElement>('#visual')!
  expect(visual.firstElementChild).toHaveTextContent('The saved clip needs to be refreshed.')
  expect(visual.querySelector(kind === 'video' ? 'video' : 'img')).toHaveAttribute('src', raw.media[0]!.media_url)
  fireEvent.click(within(dialog).getByText('more'))
  expect(within(dialog).getByText(/Checks and evidence/)).toBeVisible()
  expect(dialog).not.toHaveTextContent('The card could not be read.')
})

it('shows the submitted result without form labels or a repeated pull request label', async () => {
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  const comment = raw.packet.evidence[0]!
  raw.packet.submission_evidence_id = comment.evidence_id
  Object.assign(comment, { basis: 'reported', role: 'worker', reported_by: 'worker:demo',
    source: { kind: 'jira_comment', id: '7', url: null },
    observation: 'Submit for Review via demo\nReason: The timer stayed visible.\nEvidence: PR https://code.example/demo/app/pull/17' })
  const client = new SampleTinSnipsClient()
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  fireEvent.click(within(dialog).getByText('more'))
  expect(dialog.querySelector('.finding-text')).toHaveTextContent(/^The timer stayed visible\. Pull request 17$/)
})

it('explains a stale check once under Inspector without showing the old recommendation', async () => {
  const raw = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[0]!)
  raw.verdict_currency = 'stale'
  raw.verdict_stale_reason = 'A comment was added after this check.'
  raw.verdict!.short_reason = 'An older result.'
  const client = new SampleTinSnipsClient()
  vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(raw))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: raw.packet.card_title })
  fireEvent.click(within(dialog).getByText('more'))
  expect(dialog.querySelector('.review-note')).toHaveTextContent(raw.verdict_stale_reason)
  expect(within(dialog).getAllByText(raw.verdict_stale_reason)).toHaveLength(1)
  expect(dialog).not.toHaveTextContent(/Not checked yet|An older result/)
})
