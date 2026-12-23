import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetApiBaseForTests } from '../../apiClient'
import type { OverviewLocation } from '../../cockpit/overviewQuery'
import { useEventerReload } from '../useEventerReload'

const current = 'a'.repeat(40)
const next = 'b'.repeat(40)
const later = 'c'.repeat(40)
const minute = 60_000
const advance = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * minute)
const deployment = (sha: unknown) => Response.json({ ok: true, data: { sha } })
const html = '<script>void 0</script><script type="module" crossorigin src="/assets/main.js"></script>'
const asset = new URL('/assets/main.js', location.href).href
const content = (body: string, type: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': type } })

function fixture() {
  let deployed = next
  const responses = {
    deployment: () => deployment(deployed),
    page: () => content(html, 'text/html; charset=utf-8'),
    script: () => content('void 0', 'application/javascript'),
  }
  const read = vi.fn(async (url: string, _init: RequestInit) => {
    if (url === '/api/deployment') return responses.deployment()
    if (url === location.href) return responses.page()
    if (url === asset) return responses.script()
    throw new Error('Unexpected URL')
  })
  let saved: string | null = null
  const storage = { getItem: vi.fn(() => saved), setItem: vi.fn((_key: string, value: string) => { saved = value }) }
  const reload = vi.fn()
  const env = { now: Date.now, read, storage: () => storage, reload }
  function mount(build: string | null = current, page: OverviewLocation['page'] = 'eventer') {
    const options = { ...env, build }
    const initialProps: Pick<OverviewLocation, 'page'> = { page }
    return renderHook(({ page }: Pick<OverviewLocation, 'page'>) => useEventerReload(page, options), { initialProps })
  }
  return { mount, read, reload, storage, responses, deploy: (sha: string) => { deployed = sha } }
}

beforeEach(() => {
  vi.useFakeTimers()
  history.replaceState(null, '', '/?view=eventer')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  _resetApiBaseForTests()
  vi.useRealTimers()
  history.replaceState(null, '', '/')
})

describe('Eventer release reload', () => {
  it('confirms a release already live on the first check and saves it before reloading', async () => {
    const { mount, read, storage, reload } = fixture()
    mount()
    await advance(1)
    expect(read).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()
    await advance(4)
    expect(read.mock.calls.map(([url]) => url)).toEqual([...Array(5).fill('/api/deployment'), location.href, asset])
    for (const [, init] of read.mock.calls) expect(init.cache).toBe('no-store')
    expect(JSON.parse(storage.setItem.mock.calls[0]![1])).toEqual({ sha: next, at: Date.now() })
    expect(storage.setItem.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]!)
    expect(reload).toHaveBeenCalledOnce()
  })

  it('sends no requests when the API has a different origin', async () => {
    vi.stubGlobal('__TINSTAR_API_BASE__', 'https://api.example.com')
    const { mount, read } = fixture()
    mount()
    await advance(6)
    expect(read).not.toHaveBeenCalled()
  })

  it('does nothing without a build or away from Eventer and stops on navigation', async () => {
    const { mount, read, reload } = fixture()
    mount(null)
    const view = mount(current, 'pulls')
    for (const page of ['pulls', 'decisions', 'releases', undefined] as const) {
      view.rerender({ page })
      await advance(2)
    }
    expect(read).not.toHaveBeenCalled()
    view.rerender({ page: 'eventer' })
    await advance(1)
    view.rerender({ page: 'pulls' })
    await advance(3)
    expect(read).toHaveBeenCalledOnce()
    expect(reload).not.toHaveBeenCalled()
  })

  it('ignores the current build, a transient release and changing targets', async () => {
    const { mount, deploy, read, reload } = fixture()
    mount()
    await advance(1)
    deploy(current)
    await advance(3)
    deploy(next)
    await advance(1)
    deploy(later)
    await advance(1)
    expect(read).toHaveBeenCalledTimes(6)
    expect(reload).not.toHaveBeenCalled()
    await advance(1)
    expect(reload).toHaveBeenCalledOnce()
  })

  it.each([
    ['null body', () => Response.json(null)],
    ['null SHA', () => deployment(null)],
    ['short SHA', () => deployment('abc')],
    ['invalid hex', () => deployment('z'.repeat(40))],
    ['wrong type', () => deployment([next])],
    ['unsuccessful envelope', () => Response.json({ ok: false, data: { sha: next } })],
    ['non-boolean ok', () => Response.json({ ok: 1, data: { sha: next } })],
    ['malformed JSON', () => new Response('{')],
    ['failed request', () => { throw new Error() }],
    ['HTTP failure', () => Response.json({ ok: true, data: { sha: next } }, { status: 503 })],
  ] as const)('restarts confirmation after %s', async (_, invalid) => {
    const { mount, read, reload } = fixture()
    mount()
    await advance(4)
    read.mockImplementationOnce(async () => invalid())
    await advance(2)
    expect(reload).not.toHaveBeenCalled()
    await advance(1)
    expect(reload).toHaveBeenCalledOnce()
  })

  it.each([
    ['page', () => content(html, 'text/html', 503)],
    ['page', () => content(html, 'text/plain')],
    ['page', () => content('<script src="/other.js"></script>', 'text/html')],
    ['script', () => content('void 0', 'application/javascript', 404)],
    ['script', () => content(html, 'text/html')],
    ['script', () => { throw new Error() }],
  ] as const)('requires two new checks after an unhealthy %s (%#)', async (part, unhealthy) => {
    const { mount, responses, reload } = fixture()
    const healthy = responses[part]
    responses[part] = unhealthy
    mount()
    await advance(5)
    responses[part] = healthy
    await advance(1)
    expect(reload).not.toHaveBeenCalled()
    await advance(1)
    expect(reload).toHaveBeenCalledOnce()
  })

  it.each(['pointerdown', 'wheel', 'keydown'])('waits five minutes after %s', async event => {
    const { mount, reload } = fixture()
    mount()
    await advance(1)
    document.body.dispatchEvent(new Event(event))
    await advance(4)
    expect(reload).not.toHaveBeenCalled()
    await advance(1)
    expect(reload).toHaveBeenCalledOnce()
  })

  it('counts opening Eventer as input', async () => {
    const { mount, reload } = fixture()
    const view = mount(current, 'pulls')
    await advance(5)
    view.rerender({ page: 'eventer' })
    await advance(4)
    expect(reload).not.toHaveBeenCalled()
    await advance(1)
    expect(reload).toHaveBeenCalledOnce()
  })

  it('checks again for input during the script read', async () => {
    const { mount, responses, reload } = fixture()
    const script = responses.script
    responses.script = () => {
      document.dispatchEvent(new Event('wheel'))
      return script()
    }
    mount()
    await advance(5)
    expect(reload).not.toHaveBeenCalled()
    responses.script = script
    await advance(5)
    expect(reload).toHaveBeenCalledOnce()
  })

  it.each(['getItem', 'setItem'] as const)('does not reload when sessionStorage.%s fails', async method => {
    const { mount, storage, reload } = fixture()
    storage[method].mockImplementation(() => { throw new Error() })
    mount()
    await advance(5)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload if the storage write is silently discarded', async () => {
    const { mount, storage, reload } = fixture()
    storage.setItem.mockImplementation(() => {})
    mount()
    await advance(5)
    expect(storage.setItem).toHaveBeenCalledOnce()
    expect(reload).not.toHaveBeenCalled()
  })

  it('never retries the last target even if the tab loads the old bundle again', async () => {
    const { mount, reload, storage } = fixture()
    const view = mount()
    await advance(5)
    view.unmount()
    mount()
    await advance(15)
    expect(storage.setItem).toHaveBeenCalledOnce()
    expect(reload).toHaveBeenCalledOnce()
  })

  it('waits ten minutes for the next release and allows a rollback', async () => {
    const { mount, deploy, reload } = fixture()
    const first = mount()
    await advance(5)
    first.unmount()
    deploy(later)
    const second = mount(next)
    await advance(9)
    expect(reload).toHaveBeenCalledOnce()
    await advance(1)
    expect(reload).toHaveBeenCalledTimes(2)
    second.unmount()
    deploy(next)
    mount(later)
    await advance(10)
    expect(reload).toHaveBeenCalledTimes(3)
  })

  it('serializes requests and resumes after a stalled read times out', async () => {
    const { mount, read, reload } = fixture()
    read.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(new Error()))
    }))
    mount()
    await advance(2)
    expect(read).toHaveBeenCalledOnce()
    await advance(3)
    expect(reload).toHaveBeenCalledOnce()
  })

  it('cancels an in-flight confirmation on exit', async () => {
    const { mount, read, reload } = fixture()
    const view = mount()
    await advance(4)
    let finish!: (response: Response) => void
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await advance(1)
    expect(read.mock.calls[4]![1].signal?.aborted).toBe(false)
    view.unmount()
    expect(read.mock.calls[4]![1].signal?.aborted).toBe(true)
    finish(deployment(next))
    await advance(3)
    expect(read).toHaveBeenCalledTimes(5)
    expect(reload).not.toHaveBeenCalled()
  })
})
