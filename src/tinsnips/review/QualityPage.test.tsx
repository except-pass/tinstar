// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TinSnipsApp } from './TinSnipsApp'
import { VoiceQueue } from './voiceQueue'
import { QualityPage } from './QualityPage'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  history.replaceState(null, '', '/')
  localStorage.clear()
})

it('shows half coverage when one of two generated versions was displayed and rated', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ data: {
    generated: 2, shown: 1, rated: 1, up: 1, dataset: { examples: 2, pairs: 0 }, weeks: [], complaints: [], templates: [], models: [],
  } }))
  render(<QualityPage sample />)
  expect(await screen.findByText('Rated')).toHaveTextContent('Rated50%1 of 2')
})

it('keeps a memory-only recording through a trip to quality and back', async () => {
  vi.stubGlobal('indexedDB', { open() { throw new DOMException('Denied', 'SecurityError') } })
  vi.stubGlobal('fetch', async () => Response.json({ data: { state: 'waiting', generated: 0, weeks: [], complaints: [], templates: [], models: [] } }))
  const start = vi.spyOn(VoiceQueue.prototype, 'start')
  render(<TinSnipsApp client={{ sample: true, loadCard: vi.fn(), skip: vi.fn(), approve: vi.fn(), restoreSkip: vi.fn(),
    loadQueue: async () => ({ sample: true, snapshotId: 'sample', liveActionsEnabled: false, liveActionsNotice: null,
      cards: [], topics: [], counts: { needs: 0, recommended: 0, gathering: 0 } }) }} />)
  const voice = start.mock.contexts[0] as VoiceQueue
  await waitFor(() => expect(voice.storageError).toBe(true))
  act(() => voice.record({ type: 'summary', version: { card_key: 'sample', review_cycle_id: 'cycle',
    packet_version: null, result_version: 'one', text: 'Example', clip_sha256: null } }, new Blob(['audio']), Date.now()))
  await screen.findByText('Spoken feedback (1)')
  fireEvent.click(screen.getByText('Snip quality'))
  fireEvent.click(await screen.findByText('← Review queue'))
  expect(await screen.findByText('Spoken feedback (1)')).toBeTruthy()
  expect(start).toHaveBeenCalledTimes(1)
})
