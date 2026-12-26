#!/usr/bin/env node
import { chromium } from '@playwright/test'

const baseArg = process.argv[2] ?? 'http://127.0.0.1:8454'
const delayMs = Number(process.env.TINSNIPS_TRACE_DELAY_MS ?? '5000')
const tapsPerFlow = Number(process.env.TINSNIPS_TRACE_TAPS ?? '20')
const cardCount = tapsPerFlow + 1

function buildTargetUrl(raw) {
  const url = new URL(raw)
  if (!url.pathname || url.pathname === '/') url.pathname = '/tinsnips.html'
  if (!url.searchParams.has('scope')) url.searchParams.set('scope', 'isolated')
  return url.toString()
}

function makePacket(key, title, revision, topic) {
  const checkedAt = '2026-12-22T14:50:00Z'
  const assembledAt = '2026-12-22T15:00:00Z'
  const rec = topic
    ? { action: 'accept', destination: 'Done', eligible: true, intent: `Topic review for ${title}.`, blockers: [], remaining_question: null, unmet_criterion_ids: [] }
    : { action: 'needs_owner', destination: 'Done', eligible: false, intent: `Single review for ${title}.`, blockers: ['AC-01 requires owner judgment'], remaining_question: `Approve ${key}?`, unmet_criterion_ids: ['AC-01'] }
  const evidence = [{
    evidence_id: `ev-${key}`,
    criterion_ids: ['AC-01'],
    source: { kind: 'recording', id: `src-${key}`, url: null },
    captured_at: checkedAt,
    environment: 'demo-lab',
    role: 'inspector-runner',
    build_revision: revision,
    reported_by: 'inspector:review-bot',
    basis: 'independent',
    observation: `Observed ${title} on a phone viewport.`,
    access: { status: 'available', reason: null },
    media: [],
  }]
  const findings = [{
    criterion_id: 'AC-01',
    state: topic ? 'pass' : 'unknown',
    basis: topic ? 'independent' : 'reported',
    verifier: 'inspector:review-bot',
    checked_at: checkedAt,
    evidence_ids: [`ev-${key}`],
    note: topic ? 'Independent check passed.' : 'Owner visual check is open.',
    waiver: null,
  }]
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: key,
    card_title: title,
    review_cycle_id: `rc-${key.toLowerCase()}`,
    contract_version: 'contract-demo-1',
    build: { kind: 'app', revision, url: null },
    packet_version: `pkt-${key.toLowerCase()}-1`,
    assembled_at: assembledAt,
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      outcome: {
        given: 'A sample checkout card is ready for review',
        when: 'The reviewer inspects the card',
        expect: `Behavior matches ${title}`,
        fails_if: 'Behavior differs from request',
      },
      method: 'independent_test',
      setup: { environment: 'demo-lab', role: 'reviewer', data: 'Sample cart', equipment: 'Demo', steps: ['Open card'] },
      proof_required: 'Independent capture',
      reviewer: 'inspector:review-bot',
      owner_reserved: topic ? null : 'Owner judges the visual result.',
      release_checks: [],
    }],
    evidence,
    findings,
    recommendation: rec,
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [],
  }
}

function makeCardAnswer(key, title, revision, topic) {
  const checkedAt = '2026-12-22T14:50:00Z'
  const packet = makePacket(key, title, revision, topic)
  return {
    schema: 'tinstar.tinsnips-api.v1',
    snapshot_id: 'snap-trace-1',
    record_kind: 'isolated',
    record_label: 'Isolated review record',
    text_version: title,
    result_version: `res-${key}`,
    comment_marks: [],
    area: 'Sample storefront',
    packet,
    presentation: {
      card_key: key,
      packet_version: packet.packet_version,
      context: {
        card_key: key,
        area: 'Sample storefront',
        work_item: { label: 'Not recorded', key: 'not-recorded', url: null },
        card_url: `/tinsnips.html?scope=isolated#${key}`,
        status_label: 'Ready for Review',
        basis_summary: 'Independent review',
        site_or_env: 'demo-lab',
        date_label: null,
        initiative: { state: 'unknown', key: null, title: null, url: null, note: 'Not recorded' },
        epic: { state: 'unknown', key: null, title: null, url: null, note: 'Not recorded' },
        broader_objective: 'Keep mobile review responsive.',
        background: `Background for ${title}.`,
        background_inferred: false,
        background_source: null,
        problem: `Sample problem for ${title}.`,
        original_design_intent: `Sample intent for ${title}.`,
        amendments: [],
        related_work: [],
        related_cards: [],
        takeaway_observed: `Observed ${title}.`,
        takeaway_primary_links: [{ label: 'Not recorded', url: null, unavailable_reason: 'Not recorded' }],
        unresolved_summary: topic ? 'Not recorded' : `Approve ${key}?`,
        sources_history: [],
        check_details: {
          'AC-01': {
            worker_observation: `Worker verified ${title}.`,
            inspector_result: `Inspector verified ${title}.`,
            gap: null,
            source_label: `src-${key}`,
            source_url: null,
            source_unavailable_reason: null,
            cited_media_url: null,
            cited_time_s: null,
          },
        },
        is_real_footage_simulated_review: false,
      },
      chapters: [],
    },
    verdict: topic ? null : {
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      recommendation: packet.recommendation,
      logged_at: checkedAt,
      owner_note: {
        asked_for: `Update ${title}.`,
        got: `${title} is verified on phone layout.`,
        not_perfect: null,
        question: `Approve ${key}?`,
        more: `Details for ${title}.`,
      },
    },
    verdict_currency: topic ? 'missing' : 'current',
    bucket: topic ? 'recommended' : 'needs_input',
    eligible: false,
    destination: 'Done',
    hold: null,
    decision: topic ? null : { answerable: true, question: `Approve ${key}?`, details: [], what_was_done: `${title} updated.`, approved: null, open_points: [], to_fix: null },
    coverage: { complete: true, listed: cardCount * 2, read: cardCount * 2, missing: 0, reason: null },
    chapters: [],
    media: [],
    history: [],
    review_run: { card_key: key, state: topic ? 'idle' : 'succeeded', kind: null, message: null, started_at: null, finished_at: null, packet_version: packet.packet_version },
    evidence_requests: [],
    skip_path: null,
    live_actions_enabled: true,
    voice_available: false,
    voice_notice: 'Spoken narration is unavailable. Captions remain.',
    owner_note: {
      asked_for: `Update ${title}.`,
      got: `${title} is verified on phone layout.`,
      not_perfect: null,
      question: `Approve ${key}?`,
      more: `Details for ${title}.`,
    },
    read_at: '2026-12-22T15:00:00Z',
  }
}

function createIsolatedState() {
  const singleCards = Array.from({ length: cardCount }, (_, i) => {
    const key = `DEMO-${301 + i}`
    const title = `Single sample card ${i + 1}`
    return { key, title, detail: makeCardAnswer(key, title, `rev-${key}`, false) }
  })
  const topicCards = Array.from({ length: cardCount }, (_, i) => {
    const key = `DEMO-${401 + i}`
    const title = `Topic sample card ${i + 1}`
    return { key, title, line: `Topic line ${i + 1}`, detail: makeCardAnswer(key, title, `rev-${key}`, true) }
  })
  const details = new Map([...singleCards, ...topicCards].map(c => [c.key, c.detail]))
  const removed = new Set()
  const selectionsByOp = new Map()
  const selectionsById = new Map()
  const operations = new Map()
  const opCounts = new Map()
  const bumpOp = (key, kind) => {
    const cur = opCounts.get(key) ?? { selection: 0, approve: 0, operationReads: 0 }
    cur[kind] += 1
    opCounts.set(key, cur)
  }

  const buildQueue = () => {
    const activeSingle = singleCards.filter(c => !removed.has(c.key))
    const activeTopic = topicCards.filter(c => !removed.has(c.key))
    const rows = [
      ...activeSingle.map(c => ({
        card_key: c.key,
        card_title: c.title,
        area: 'Sample storefront',
        poster_url: null,
        prepared_title: null,
        card_url: `/tinsnips.html?scope=isolated#${c.key}`,
        review_cycle_id: c.detail.packet.review_cycle_id,
        packet_version: c.detail.packet.packet_version,
        build_revision: c.detail.packet.build.revision,
        bucket: 'needs_input',
        eligible: false,
        destination: 'Done',
        remaining_question: `Approve ${c.key}?`,
        verdict_at: '2026-12-22T14:50:00Z',
        text_version: c.title,
        result_version: `res-${c.key}`,
        owner_question: `Approve ${c.key}?`,
        hold: null,
        skip_path: null,
        comment_marks: [],
        media_status: 'missing',
        record_kind: 'isolated',
        record_label: 'Isolated review record',
        verdict_currency: 'current',
        read_status: 'found',
        live_action_allowed: true,
        topic: null,
      })),
      ...activeTopic.map(c => ({
        card_key: c.key,
        card_title: c.title,
        area: 'Sample storefront',
        poster_url: null,
        prepared_title: null,
        card_url: `/tinsnips.html?scope=isolated#${c.key}`,
        review_cycle_id: c.detail.packet.review_cycle_id,
        packet_version: c.detail.packet.packet_version,
        build_revision: c.detail.packet.build.revision,
        bucket: 'needs_input',
        eligible: false,
        destination: 'Done',
        remaining_question: null,
        verdict_at: null,
        text_version: c.title,
        result_version: `res-${c.key}`,
        owner_question: null,
        hold: null,
        skip_path: null,
        comment_marks: [],
        media_status: 'missing',
        record_kind: 'isolated',
        record_label: 'Isolated review record',
        verdict_currency: 'missing',
        read_status: 'found',
        live_action_allowed: true,
        topic: 'Checkout',
      })),
    ]
    return {
      schema: 'tinstar.tinsnips-api.v1',
      snapshot_id: 'snap-trace-1',
      taken_at: new Date().toISOString(),
      scope: 'isolated',
      coverage: { complete: true, listed: rows.length, read: rows.length, missing: 0, reason: null },
      counts: { needs_input: activeSingle.length, recommended: 0, gathering: 0 },
      live_actions_enabled: true,
      live_actions_notice: null,
      cards: rows,
      topics: activeTopic.length ? [{
        name: 'Checkout',
        cards: activeTopic.map(c => ({
          card_key: c.key,
          title: c.title,
          line: c.line,
          destination: 'Done',
          live_action_allowed: true,
          card_url: `/tinsnips.html?scope=isolated#${c.key}`,
          packet_version: c.detail.packet.packet_version,
          text_version: c.title,
          comment_marks: [],
          verdict_at: null,
          owner_question: null,
        })),
      }] : [],
    }
  }

  return {
    singleCards,
    topicCards,
    details,
    removed,
    selectionsByOp,
    selectionsById,
    operations,
    opCounts,
    bumpOp,
    buildQueue,
  }
}

function percentile95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return sorted[index] ?? 0
}

async function measureTapToNext(page, expectedTitle, mode) {
  const started = await page.evaluate(() => {
    window.__traceClickAt = null
    window.__sawSpinner = false
    const onCapture = () => {
      if (window.__traceClickAt === null) window.__traceClickAt = performance.now()
    }
    window.__traceCleanup?.()
    document.addEventListener('click', onCapture, { capture: true, once: true })
    const obs = new MutationObserver(() => {
      if (document.body.innerText.includes('Opening this card.')) window.__sawSpinner = true
    })
    obs.observe(document.body, { childList: true, subtree: true, characterData: true })
    window.__traceCleanup = () => {
      document.removeEventListener('click', onCapture, { capture: true })
      obs.disconnect()
    }
    return performance.now()
  })

  await page.locator('dialog.reading footer button.green').click()

  const result = await page.evaluate(async ({ title, expectMode }) => {
    const start = window.__traceClickAt ?? performance.now()
    return await new Promise((resolve) => {
      const check = () => {
        if (expectMode === 'detail') {
          const h2 = document.querySelector('dialog.reading h2#title')
          const copy = document.querySelector('dialog.reading .card-copy')
          const approve = document.querySelector('dialog.reading footer button.green')
          const skip = document.querySelector('dialog.reading footer button.btn:not(.green)')
          const ready = Boolean(
            h2 && h2.textContent?.trim() === title
            && copy && copy.textContent && copy.textContent.trim().length > 0
            && approve && !approve.disabled
            && skip && !skip.disabled,
          )
          if (ready) {
            requestAnimationFrame(() => {
              const elapsed = performance.now() - start
              const sawSpinner = Boolean(window.__sawSpinner)
              window.__traceCleanup?.()
              resolve({ elapsed, sawSpinner, openedDirectly: true })
            })
            return
          }
        } else {
          // Topic flow: accept either immediate detail advance OR queue return (old build).
          const h2 = document.querySelector('dialog.reading h2#title')
          const copy = document.querySelector('dialog.reading .card-copy')
          const approve = document.querySelector('dialog.reading footer button.green')
          const skip = document.querySelector('dialog.reading footer button.btn:not(.green)')
          if (h2 && h2.textContent?.trim() === title && copy?.textContent?.trim() && approve && !approve.disabled && skip && !skip.disabled) {
            requestAnimationFrame(() => {
              const elapsed = performance.now() - start
              const sawSpinner = Boolean(window.__sawSpinner)
              window.__traceCleanup?.()
              resolve({ elapsed, sawSpinner, openedDirectly: true })
            })
            return
          }
          const dialogClosed = !document.querySelector('dialog.reading')
          const queueHeading = Array.from(document.querySelectorAll('.taken-out h3')).find(el => el.textContent?.trim() === title)
          if (dialogClosed && queueHeading) {
            requestAnimationFrame(() => {
              const elapsed = performance.now() - start
              const sawSpinner = Boolean(window.__sawSpinner)
              window.__traceCleanup?.()
              resolve({ elapsed, sawSpinner, openedDirectly: false })
            })
            return
          }
        }
        requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
    })
  }, { title: expectedTitle, expectMode: mode })

  void started
  return result
}

async function run() {
  const targetUrl = buildTargetUrl(baseArg)
  const state = createIsolatedState()
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({
      viewport: { width: 360, height: 780 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    })
    const page = await context.newPage()

    await page.route('**/api/tinsnips/**', async (route) => {
      const req = route.request()
      const u = new URL(req.url())
      const path = u.pathname.replace(/^\/api\/tinsnips\//, '')

      if (req.method() === 'HEAD' && path === 'queue') {
        return route.fulfill({
          status: 200,
          headers: { 'X-TinSnips-Count': String(state.singleCards.length + state.topicCards.length), 'Access-Control-Expose-Headers': 'X-TinSnips-Count' },
        })
      }
      if (req.method() === 'GET' && path === 'queue') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: state.buildQueue() }) })
      }
      if (req.method() === 'GET' && path.startsWith('card/')) {
        const key = decodeURIComponent(path.slice(5))
        const card = state.details.get(key)
        if (!card) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }) })
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: card }) })
      }
      if (req.method() === 'POST' && path === 'selection') {
        const body = JSON.parse(req.postData() ?? '{}')
        for (const item of body.items ?? []) state.bumpOp(item.card_key, 'selection')
        if (state.selectionsByOp.has(body.operation_id)) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: state.selectionsByOp.get(body.operation_id) }) })
        }
        const selectionId = `sel-${body.operation_id}`
        const items = (body.items ?? []).map(ref => {
          const detail = state.details.get(ref.card_key)
          return {
            card_key: ref.card_key,
            card_title: detail.packet.card_title,
            target_id: ref.card_key,
            review_cycle_id: detail.packet.review_cycle_id,
            packet_version: detail.packet.packet_version,
            contract_version: detail.packet.contract_version,
            build_revision: detail.packet.build.revision,
            verdict_currency: detail.verdict_currency,
            verdict_at: ref.verdict_at ?? null,
            question: ref.question ?? null,
            approval_text: null,
            open_text: null,
            skip_path: null,
            verb: 'Accept Final',
            destination: 'Done',
            result_version: ref.result_version,
            text_version: ref.text_version,
            comment_marks: ref.comment_marks ?? [],
          }
        })
        const selection = {
          selection_id: selectionId,
          snapshot_id: body.snapshot_id,
          scope: 'isolated',
          purpose: body.purpose,
          filter: body.filter ?? null,
          items,
          destinations: items.map(item => ({ card_key: item.card_key, verb: item.verb, destination: item.destination })),
        }
        state.selectionsByOp.set(body.operation_id, selection)
        state.selectionsById.set(selectionId, selection)
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: selection }) })
      }
      if (req.method() === 'POST' && path === 'approve') {
        const body = JSON.parse(req.postData() ?? '{}')
        const sel = state.selectionsById.get(body.selection_id)
        for (const item of sel.items) state.bumpOp(item.card_key, 'approve')
        const opId = body.operation_id
        const working = {
          operation_id: opId,
          kind: 'approve',
          selection_id: sel.selection_id,
          approved_by: 'tinsnips-owner:demo',
          recommended_by: 'Inspector',
          recorded_at: new Date().toISOString(),
          reconciled: false,
          working: true,
          live_write: false,
          approval: null,
          skip: null,
          review: null,
          items: sel.items.map(item => ({
            card_key: item.card_key,
            card_title: item.card_title,
            result: 'uncertain',
            reason: 'Waiting for confirmation.',
            receipt: null,
            destination: item.destination,
            read_back_at: null,
          })),
        }
        state.operations.set(opId, working)
        await new Promise(resolve => setTimeout(resolve, delayMs))
        for (const item of sel.items) state.removed.add(item.card_key)
        const done = {
          ...working,
          reconciled: true,
          working: undefined,
          items: sel.items.map(item => ({
            card_key: item.card_key,
            card_title: item.card_title,
            result: 'accepted',
            reason: null,
            receipt: `${item.card_key} moved to Done in Jira. If this was a mistake, move it back to Ready for Review in Jira.`,
            destination: item.destination,
            read_back_at: new Date().toISOString(),
          })),
        }
        state.operations.set(opId, done)
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: done }) })
      }
      if (req.method() === 'GET' && path.startsWith('operation/')) {
        const opId = decodeURIComponent(path.slice(10))
        const op = state.operations.get(opId)
        if (!op) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Operation not found' } }) })
        for (const item of op.items ?? []) state.bumpOp(item.card_key, 'operationReads')
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: op }) })
      }
      return route.continue()
    })

    // Flow 1: Single review (20 taps across 21 cards)
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Review' }).waitFor({ state: 'visible' })
    await page.waitForTimeout(250)
    await page.getByRole('button', { name: 'Review' }).click()
    await page.locator('dialog.reading h2#title').waitFor({ state: 'visible' })
    await page.locator('dialog.reading footer button.green').waitFor({ state: 'visible' })

    const singleResults = []
    for (let i = 0; i < tapsPerFlow; i++) {
      // Wait just past tapGuard (700ms) while 5s approvals remain pending.
      await page.waitForTimeout(760)
      const nextTitle = state.singleCards[i + 1].title
      const res = await measureTapToNext(page, nextTitle, 'detail')
      singleResults.push(res)
    }

    // Last card of single flow: tap Approve and check pending immediately.
    await page.waitForTimeout(760)
    await page.locator('dialog.reading footer button.green').click()
    const singleLastStatus = await page.locator('main [role="status"]').textContent()

    // Wait for all single approvals to finish.
    await page.waitForFunction(() => !document.body.innerText.includes('Saving '), null, { timeout: delayMs + 8000 })

    // Flow 2: Topic review (21 taken-out cards from Checkout)
    const takenOutPayload = Object.fromEntries(state.topicCards.map(c => [c.key, {
      textVersion: c.title,
      line: c.line,
      destination: 'Done',
    }]))
    await page.evaluate((payload) => {
      localStorage.setItem('tinsnips.takenOut.sample', JSON.stringify(payload))
      sessionStorage.clear()
    }, takenOutPayload)
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' })
    await page.getByRole('region', { name: 'Taken out of a topic' }).waitFor({ state: 'visible' })
    await page.waitForTimeout(250)
    await page.getByRole('button', { name: new RegExp(state.topicCards[0].line) }).click()
    await page.locator('dialog.reading h2#title').waitFor({ state: 'visible' })
    await page.locator('dialog.reading footer button.green').waitFor({ state: 'visible' })

    const topicResults = []
    for (let i = 0; i < tapsPerFlow; i++) {
      await page.waitForTimeout(760)
      const nextLine = state.topicCards[i + 1].line
      const res = await measureTapToNext(page, nextLine, 'topic')
      topicResults.push(res)
      if (!res.openedDirectly) {
        await page.getByRole('button', { name: new RegExp(nextLine) }).click()
        await page.locator('dialog.reading h2#title').waitFor({ state: 'visible' })
        await page.locator('dialog.reading footer button.green').waitFor({ state: 'visible' })
      }
    }

    await page.waitForTimeout(760)
    await page.locator('dialog.reading footer button.green').click()
    const topicLastStatus = await page.locator('main [role="status"]').textContent()
    await page.waitForFunction(() => !document.body.innerText.includes('Saving '), null, { timeout: delayMs + 8000 })

    const singleMs = singleResults.map(r => Number(r.elapsed.toFixed(1)))
    const topicMs = topicResults.map(r => Number(r.elapsed.toFixed(1)))
    const singleP95 = Number(percentile95(singleMs).toFixed(1))
    const topicP95 = Number(percentile95(topicMs).toFixed(1))

    console.log(`Target: ${targetUrl} (delay=${delayMs}ms, viewport=360x780)`)
    console.log('\nSingle review taps (ms):')
    singleResults.forEach((r, idx) => console.log(`  tap ${idx + 1}: ${r.elapsed.toFixed(1)} ms (spinner=${r.sawSpinner})`))
    console.log(`Single p95: ${singleP95} ms`)
    console.log(`Single last card immediate status: ${singleLastStatus?.trim()}`)

    console.log('\nTopic review taps (ms):')
    topicResults.forEach((r, idx) => console.log(`  tap ${idx + 1}: ${r.elapsed.toFixed(1)} ms (spinner=${r.sawSpinner}, direct=${r.openedDirectly})`))
    console.log(`Topic p95: ${topicP95} ms`)
    console.log(`Topic last card immediate status: ${topicLastStatus?.trim()}`)

    console.log('\nOperations per card:')
    const allCards = [...state.singleCards, ...state.topicCards]
    for (const c of allCards) {
      const counts = state.opCounts.get(c.key) ?? { selection: 0, approve: 0, operationReads: 0 }
      console.log(`  ${c.key}: selection=${counts.selection} approve=${counts.approve} total_writes=${counts.selection + counts.approve} operation_polls=${counts.operationReads}`)
    }
  } finally {
    await browser.close()
  }
}

run().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
