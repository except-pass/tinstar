import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import { emptyFeedback } from '../src/shared/snipFeedback'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../src/shared/tinsnipsApi.fixture'

let server: ViteDevServer
let site: string
test.beforeAll(async () => {
  server = await createServer({ server: { host: false, port: 0, hmr: false } })
  await server.listen()
  site = server.resolvedUrls!.local[0]!
})
test.afterAll(async () => { await server.close() })

test('only TinSnips installs, badges live decisions and blocks stale decisions', async ({ page, context }) => {
  const badges: number[] = []
  await page.exposeFunction('recordBadge', (value: number) => badges.push(value))
  await page.addInitScript(() => {
    const record = (window as Window & { recordBadge?: (value: number) => void }).recordBadge
    Object.assign(navigator, { setAppBadge: record, clearAppBadge: () => record?.(0) })
  })
  const main = await context.newPage()
  await main.route('**/*', route => route.request().isNavigationRequest() ? route.continue() : route.abort())
  await main.goto(site)
  await expect(main.locator('link[rel=manifest]')).toHaveCount(0)
  await main.close()

  let failList = false
  let empty = false
  let rejectSave!: () => void
  const save = new Promise<void>(resolve => { rejectSave = resolve })
  const topic = fixture.queue.cards.slice(0, 2).map(card => ({
    ...card, title: card.card_title, line: card.card_title, destination: 'Done', live_action_allowed: true,
  }))
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/selection')) {
      await save
      return route.fulfill({ status: 400, json: { error: { message: 'Save refused' } } })
    }
    if (url.pathname.endsWith('/feedback')) return route.fulfill({ json: { ok: true, data: emptyFeedback } })
    if (!url.pathname.endsWith('/queue')) return route.fulfill({ json: { ok: true } })
    if (failList) return route.fulfill({ status: 503, json: { error: { message: 'Unavailable' } } })
    const data = {
      ...fixture.queue, scope: url.searchParams.get('scope'), live_actions_enabled: true, live_actions_notice: null,
      counts: { recommended: 0, gathering: 0, needs_input: 0, waiting: empty ? 0 : 2 },
      topic_unread: [{ card_key: fixture.queue.cards[2]!.card_key, title: 'Reading details' }],
      cards: [], topics: empty ? [] : [{ name: 'Checkout', cards: topic }],
    }
    return route.fulfill({ json: { ok: true, data } })
  })
  await page.goto(site + 'tinsnips/?scope=isolated')
  const accept = page.getByRole('button', { name: 'Accept 2 cards' })
  await expect(accept).toBeEnabled()
  expect(badges).toEqual([])
  const manifest = await page.locator('link[rel=manifest]').evaluate(async (link: HTMLLinkElement) =>
    (await fetch(link.href)).json())
  expect(manifest).toMatchObject({ name: 'TinSnips', scope: './tinsnips', start_url: './tinsnips.html', display: 'standalone' })
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  await page.goto(new URL(manifest.start_url, site).href)
  await expect.poll(() => badges.at(-1)).toBe(2)
  await context.setOffline(true)
  await expect(accept).toBeDisabled()
  await expect(page.getByText(/No connection/)).toBeVisible()
  failList = true
  await context.setOffline(false)
  await expect(page.getByText('Could not refresh the list.')).toBeVisible({ timeout: 10_000 })
  await expect(accept).toBeDisabled()
  failList = false
  // An unread topic normally polls every 30 seconds. Recover without a manual retry.
  await expect(accept).toBeEnabled({ timeout: 6000 })
  await page.getByRole('checkbox').last().click()
  await page.getByRole('button', { name: 'Accept 1 card' }).click()
  await expect.poll(() => badges.at(-1)).toBe(1)
  rejectSave()
  await expect.poll(() => badges.at(-1)).toBe(2)
  empty = true
  await page.reload()
  await expect.poll(() => badges.at(-1)).toBe(0)
  const errors: Error[] = []
  page.on('pageerror', error => errors.push(error))
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      setAppBadge: { value: undefined }, clearAppBadge: { value: undefined },
    })
  })
  empty = false
  await page.goto(site + 'tinsnips')
  await expect(page.getByRole('button', { name: 'Try again' })).toBeEnabled()
  await expect(page).toHaveTitle('TinSnips · Card review')
  expect(errors).toEqual([])
  await context.setOffline(true)
  await page.reload()
  await expect(page.locator('main')).toHaveText('No connection. TinSnips shows cards only when it is connected.')
  await expect(page.getByRole('button')).toHaveCount(0)
})

test('disables decision retries and shows no-connection notice when server is unreachable while online (R8/R9)', async ({ page }) => {
  let unreachable = false
  let failApprove = true
  const topic = fixture.queue.cards.slice(0, 1).map(card => ({
    ...card, title: card.card_title, line: card.card_title, destination: 'Done', live_action_allowed: true,
  }))
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    if (unreachable && !url.pathname.includes('/operation/')) return route.abort('failed')
    if (url.pathname.includes('/operation/')) {
      return route.fulfill({
        json: {
          ok: true,
          data: {
            operation_id: 'op-1', kind: 'approve', selection_id: 'sel-1', approved_by: 'demo', recommended_by: 'Inspector',
            recorded_at: '2026-12-29T00:00:00Z', reconciled: true, live_write: false, approval: null, skip: null, review: null,
            items: [{
              card_key: topic[0]!.card_key, card_title: topic[0]!.card_title, question: null, approval_text: null,
              result: 'failed', reason: 'Temporary failure',
              receipt: null, destination: 'Done', read_back_at: '2026-12-29T00:00:00Z',
            }],
          },
        },
      })
    }
    if (url.pathname.endsWith('/selection')) {
      return route.fulfill({
        json: {
          ok: true,
          data: {
            selection_id: 'sel-1', scope: 'live', snapshot_id: fixture.queue.snapshot_id,
            recorded_at: '2026-12-29T00:00:00Z',
            items: [{ card_key: topic[0]!.card_key, packet_version: topic[0]!.packet_version, destination: 'Done' }],
            destinations: [{ card_key: topic[0]!.card_key, destination: 'Done' }],
            refused: [],
          },
        },
      })
    }
    if (url.pathname.endsWith('/approve')) {
      return route.fulfill({
        json: {
          ok: true,
          data: {
            operation_id: 'op-1', kind: 'approve', selection_id: 'sel-1', approved_by: 'demo', recommended_by: 'Inspector',
            recorded_at: '2026-12-29T00:00:00Z', reconciled: true, live_write: false, approval: null, skip: null, review: null,
            items: [{
              card_key: topic[0]!.card_key, card_title: topic[0]!.card_title, question: null, approval_text: null,
              result: failApprove ? 'failed' : 'accepted', reason: failApprove ? 'Temporary failure' : null,
              receipt: null, destination: 'Done', read_back_at: '2026-12-29T00:00:00Z',
            }],
          },
        },
      })
    }
    if (url.pathname.endsWith('/feedback')) return route.fulfill({ json: { ok: true, data: emptyFeedback } })
    if (url.pathname.endsWith('/queue')) {
      return route.fulfill({
        json: {
          ok: true,
          data: {
            ...fixture.queue, scope: 'live', live_actions_enabled: true, live_actions_notice: null,
            counts: { recommended: 0, gathering: 0, needs_input: 0, waiting: 1 },
            cards: [], topics: [{ name: 'Checkout', cards: topic }],
          },
        },
      })
    }
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto(site + 'tinsnips/')
  await page.getByRole('button', { name: 'Accept 1 card' }).click()
  const retry = page.getByRole('button', { name: 'Try again' })
  await expect(retry).toBeEnabled()
  failApprove = false
  unreachable = true
  await retry.click()
  await expect(page.getByText('No connection. The review page could not be read. Try again.').first()).toBeVisible({ timeout: 15_000 })
  await expect(retry).toBeDisabled()
  unreachable = false
  await expect(retry).toBeEnabled({ timeout: 10_000 })
})
