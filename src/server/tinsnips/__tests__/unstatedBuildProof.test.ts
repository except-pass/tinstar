import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewPacket } from '../../../shared/reviewPacket'
import { JiraWork } from '../../reconciliation/jiraWork'
import { reviewSinglePacket, type ModelVerdictDraft } from '../../inspector/reviewer/runner'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from '../config'
import { IntakeWorker } from '../intake'
import { buildQueueAnswer } from '../queue'
import { JiraCardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'

const tempDirs: string[] = []
const stores: TinsnipsStore[] = []
const workers: IntakeWorker[] = []

function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-unstated-'))
  tempDirs.push(dir)
  if (config) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  }
  return dir
}

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    worker.stop()
    await worker.waitForIdle()
  }
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// Minimal valid 1x1 PNG so attachment readback and image sampling accept it without resizing.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

interface FakeCardSpec {
  id: string
  key: string
  title: string
  description: string
  lastEdited?: string
  attachments: Array<{
    id: string
    filename: string
    mimeType: string
    content: Buffer | string
    failStatus?: number
  }>
  comments?: Array<{ id: string; body: string; created_at: string }>
}

function makeFakeJiraSource(root: string, cards: FakeCardSpec[]) {
  const byIssueNumber = new Map(cards.map(c => [c.id.split(':').pop()!, c]))
  const byAttachmentId = new Map(cards.flatMap(c => c.attachments.map(a => [a.id, a])))

  const work = new JiraWork({
    mode: 'work',
    url: 'https://demo.atlassian.net',
    projectId: '10001',
    token: 'unused',
    cloudId: 'demo',
    issueTypes: { Task: '10100' },
    blocksLinkTypeId: '10000',
    fields: {
      owner: 'owner',
      decisions: 'decisions',
      blockerType: 'blockerType',
      blockerTarget: 'blockerTarget',
      blockerCondition: 'blockerCondition',
    },
  }, root, (async (raw: string) => {
    const url = new URL(raw)
    const path = url.pathname.split('/rest/api/3/')[1]!
    if (path === 'myself') return Response.json({ accountId: 'demo-service' })
    if (path === 'serverInfo') return Response.json({ serverTime: new Date().toISOString() })
    if (path.startsWith('attachment/content/')) {
      const attId = path.slice('attachment/content/'.length).split('?')[0]!
      const att = byAttachmentId.get(attId)
      if (!att) return Response.json({}, { status: 404 })
      if (att.failStatus) return Response.json({}, { status: att.failStatus })
      const bytes = typeof att.content === 'string' ? Buffer.from(att.content, 'utf8') : att.content
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { 'Content-Type': att.mimeType },
      })
    }
    const [, issueNumber, action, commentId] = path.split('/')
    const card = byIssueNumber.get(issueNumber ?? '')
    if (!card) return Response.json({}, { status: 404 })
    if (action === 'changelog') {
      return Response.json({
        startAt: 0,
        total: 1,
        values: [{
          id: '900',
          created: '2026-12-27T09:00:00.000Z',
          author: { accountId: 'demo' },
          items: [{ field: 'status', fieldId: 'status', fromString: 'In Progress', toString: 'Ready for Review' }],
        }],
      })
    }
    if (action === 'comment') {
      const comments = (card.comments ?? [
        { id: '1', body: 'Submit for Review via Tin Star (worker-demo)', created_at: '2026-12-27T09:00:00.000Z' },
      ]).map(c => ({
        id: c.id,
        body: c.body,
        created: c.created_at,
        updated: c.created_at,
        author: { accountId: 'demo' },
      }))
      return Response.json(
        commentId
          ? comments.find(c => c.id === commentId) ?? {}
          : { startAt: 0, total: comments.length, comments },
      )
    }
    return Response.json({
      id: issueNumber,
      key: card.key,
      properties: {},
      fields: {
        project: { id: '10001' },
        issuetype: { id: '10100' },
        summary: card.title,
        status: { name: 'Ready for Review' },
        description: card.description,
        issuelinks: [],
        attachment: card.attachments.map(a => ({
          id: a.id,
          filename: a.filename,
          size: typeof a.content === 'string' ? Buffer.byteLength(a.content, 'utf8') : a.content.byteLength,
          mimeType: a.mimeType,
          created: '2026-12-27T09:05:00.000Z',
          author: { accountId: 'demo' },
        })),
        assignee: null,
        updated: card.lastEdited ?? '2026-12-27T09:10:00.000Z',
        duedate: null,
        owner: { value: 'Demo' },
        decisions: null,
        blockerType: null,
        blockerTarget: null,
        blockerCondition: null,
      },
    })
  }) as typeof fetch)

  const source = new JiraCardSource(work, async () => ({
    targets: cards.map(c => ({
      id: c.id,
      key: c.key,
      title: c.title,
      lastEdited: c.lastEdited ?? '2026-12-27T09:10:00.000Z',
    })),
    expected: cards.length,
    complete: true,
    reason: null,
  }))

  return { work, source }
}

function makePassingDraft(opts: {
  criterionId?: string
  evidenceIds: string[]
  topic?: string
  line?: string
}): ModelVerdictDraft {
  const criterionId = opts.criterionId ?? 'AC-01'
  return {
    problem: null,
    asked_for: null,
    topic: opts.topic ?? 'Account settings',
    line: opts.line ?? 'Account setting change is verified by the attached proof.',
    card_kind: 'simple',
    falsifying_tests: [{
      criterion_id: criterionId,
      hypothesis: 'Fails to persist setting',
      check_attempted: 'Opened attached proof and verified setting',
      result: 'confirmed_true',
      evidence_ids: opts.evidenceIds,
      note: 'Confirmed from attached proof.',
    }],
    findings: [{
      criterion_id: criterionId,
      state: 'pass',
      basis: 'independent',
      evidence_ids: opts.evidenceIds,
      opened_proof: 'Opened attached proof confirms the setting.',
      needs_browser: false,
      disclosed: 'none',
      waiver_source: null,
      follow_up_card: null,
      follow_up_status: null,
      remaining_gap: null,
      action_beyond_owner_words: null,
      owner_decision_ref: null,
      note: 'Verified from opened proof.',
    }],
    omitted_criteria_caught: [],
    omitted_sources: [],
    proposed_action: 'accept',
    doubt: false,
    question_for: null,
    question_kind: null,
    open_question: null,
    needs_release: false,
    short_reason: 'All criteria proven by opened attachment.',
    exact_consequence: 'Moves to Done.',
    key_question: null,
    proposed_next_action: null,
    playbook_refs_used: [],
    prompt_injection_detected: false,
  }
}

describe('unstated-build proof handling and intake_cards', () => {
  it('Test 1: card without a version, opened text attachment, first check passes, second check confirms -> proven and lands in final list', async () => {
    const root = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const store = new TinsnipsStore(join(root, 'live.sqlite'))
    stores.push(store)

    const cardSpec: FakeCardSpec = {
      id: 'jira:demo.atlassian.net:10001:801',
      key: 'DEMO-801',
      title: 'Verify account sign-in setting',
      description: '## Acceptance criteria\n- AC-01: Account sign-in preference saves cleanly.',
      attachments: [{
        id: '501',
        filename: 'signin-check.txt',
        mimeType: 'text/plain',
        content: 'Sign-in preference saved and persisted after reload.',
      }],
    }
    const { source } = makeFakeJiraSource(root, [cardSpec])

    let seenTextFiles: number = 0
    const worker = new IntakeWorker(source, store, {
      root,
      now: () => Date.UTC(2026, 11, 28, 4, 0, 0),
      invokeInspector: async (req) => {
        seenTextFiles = (req.prompt.match(/signin-check\.txt/g) ?? []).length
        return makePassingDraft({ evidenceIds: ['att-501'] })
      },
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Text attachment directly shows preference saved.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Confirmed by text attachment.',
      }),
    })
    workers.push(worker)

    const listed = await source.listReviewCards()
    const packet = await source.readPacket(listed.targets[0]!)
    expect(packet.build.revision).toBe('unidentified')

    worker.observeListed(listed.targets)
    await worker.waitForIdle()

    const saved = store.intakeVerdict(intakeVersionKey(packet))
    expect(saved).not.toBeNull()
    expect(seenTextFiles).toBeGreaterThan(0)
    expect(saved!.verdict.findings?.find(f => f.criterion_id === 'AC-01')).toMatchObject({
      state: 'pass',
      basis: 'independent',
    })
    expect(saved!.verdict.recommendation.eligible).toBe(true)
    expect(store.followUps()).toEqual([])

    const queue = await buildQueueAnswer({ source, store, root, liveActions: false, intakeEnabled: true })
    expect(queue.topics?.flatMap(t => t.cards.map(c => c.card_key))).toEqual(['DEMO-801'])
    expect(queue.cards.find(c => c.card_key === 'DEMO-801')).toMatchObject({
      bucket: 'recommended',
      eligible: true,
      destination: 'Done',
    })
  })

  it('Test 2: card without a version, opened picture, first check passes, second check confirms -> proven and lands in final list', async () => {
    const root = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const store = new TinsnipsStore(join(root, 'live.sqlite'))
    stores.push(store)

    const cardSpec: FakeCardSpec = {
      id: 'jira:demo.atlassian.net:10001:802',
      key: 'DEMO-802',
      title: 'Verify account screen layout',
      description: '## Acceptance criteria\n- AC-01: Account header shows the active email.\n- AC-02: Save button is enabled.',
      attachments: [{
        id: '502',
        filename: 'account-screen.png',
        mimeType: 'image/png',
        content: TINY_PNG,
      }],
    }
    const { source } = makeFakeJiraSource(root, [cardSpec])

    let inspectorImageCount = 0
    let secondLookImageCount = 0
    const worker = new IntakeWorker(source, store, {
      root,
      now: () => Date.UTC(2026, 11, 28, 4, 1, 0),
      invokeInspector: async (req) => {
        inspectorImageCount = req.images?.length ?? 0
        return {
          ...makePassingDraft({ criterionId: 'AC-01', evidenceIds: ['att-502'] }),
          falsifying_tests: [
            { criterion_id: 'AC-01', hypothesis: 'Missing email', check_attempted: 'Viewed picture', result: 'confirmed_true', evidence_ids: ['att-502'], note: 'Visible' },
            { criterion_id: 'AC-02', hypothesis: 'Button disabled', check_attempted: 'Viewed picture', result: 'confirmed_true', evidence_ids: ['att-502'], note: 'Enabled' },
          ],
          findings: [
            makePassingDraft({ criterionId: 'AC-01', evidenceIds: ['att-502'] }).findings[0]!,
            makePassingDraft({ criterionId: 'AC-02', evidenceIds: ['att-502'] }).findings[0]!,
          ],
        }
      },
      invokeSecondLook: async (req) => {
        secondLookImageCount = req.images?.length ?? 0
        return {
          criteria: [
            { criterion_id: 'AC-01', confirmed: true, note: 'Picture shows active email.' },
            { criterion_id: 'AC-02', confirmed: true, note: 'Picture shows Save button enabled.' },
          ],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Confirmed by picture.',
        }
      },
    })
    workers.push(worker)

    const listed = await source.listReviewCards()
    const packet = await source.readPacket(listed.targets[0]!)
    expect(packet.build.revision).toBe('unidentified')

    worker.observeListed(listed.targets)
    await worker.waitForIdle()

    expect(inspectorImageCount).toBe(1)
    expect(secondLookImageCount).toBe(1)
    const saved = store.intakeVerdict(intakeVersionKey(packet))!
    expect(saved.verdict.findings?.every(f => f.state === 'pass' && f.basis === 'independent')).toBe(true)
    expect(store.followUps()).toEqual([])

    const queue = await buildQueueAnswer({ source, store, root, liveActions: false, intakeEnabled: true })
    expect(queue.topics?.flatMap(t => t.cards.map(c => c.card_key))).toEqual(['DEMO-802'])
    expect(queue.cards.find(c => c.card_key === 'DEMO-802')).toMatchObject({
      bucket: 'recommended',
      eligible: true,
      destination: 'Done',
    })
  })

  it('Test 3: card without a version, opened text attachment, second check does not confirm -> held back', async () => {
    const root = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const store = new TinsnipsStore(join(root, 'live.sqlite'))
    stores.push(store)

    const cardSpec: FakeCardSpec = {
      id: 'jira:demo.atlassian.net:10001:803',
      key: 'DEMO-803',
      title: 'Verify account reading',
      description: '## Acceptance criteria\n- AC-01: Account reading stays accurate.',
      attachments: [{
        id: '503',
        filename: 'reading.txt',
        mimeType: 'text/plain',
        content: 'Reading output inconclusive.',
      }],
    }
    const { source } = makeFakeJiraSource(root, [cardSpec])

    const worker = new IntakeWorker(source, store, {
      root,
      now: () => Date.UTC(2026, 11, 28, 4, 2, 0),
      invokeInspector: async () => makePassingDraft({ evidenceIds: ['att-503'] }),
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Attachment text is inconclusive.' }],
        line_supported: true,
        line_concern: null,
        concerns: ['Criterion AC-01 is not proven by the text file.'],
        summary: 'Not confirmed.',
      }),
    })
    workers.push(worker)

    const listed = await source.listReviewCards()
    worker.observeListed(listed.targets)
    await worker.waitForIdle()

    expect(store.followUps()).toMatchObject([{
      card_key: 'DEMO-803',
      kind: 'disagreement',
    }])
    const queue = await buildQueueAnswer({ source, store, root, liveActions: false, intakeEnabled: true })
    expect(queue.topics ?? []).toEqual([])
    expect(queue.cards).toEqual([])
  })

  it('Test 4: card without a version, cited file not opened (listed only, unreadable, metadata-only) or no evidence cited -> held back with present note', async () => {
    // 4a: Listed only in packet.evidence, never opened by inspector
    const rootListed = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const listedPkt: ReviewPacket = {
      schema: 'tinstar.review-packet.v1',
      card_key: 'DEMO-804',
      card_title: 'Unopened listed file',
      review_cycle_id: 'rc-804',
      contract_version: null,
      build: { kind: 'card', revision: 'unidentified', url: null },
      packet_version: 'pkt-804',
      assembled_at: '2026-12-27T09:00:00Z',
      import_kind: 'live',
      related_cards: [],
      plan: [{
        source_kind: 'listed',
        criterion_id: 'AC-01',
        outcome: { given: 'Open page', when: 'Saved', expect: 'Setting saves', fails_if: 'Does not save' },
        method: 'independent_check',
        setup: { environment: 'unspecified', role: 'reviewer', data: 'sample', equipment: 'unspecified', steps: [] },
        proof_required: 'Attachment',
        reviewer: 'inspector:test',
        owner_reserved: null,
        release_checks: [],
      }],
      evidence: [{
        evidence_id: 'att-504',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'unspecified',
        reported_by: 'worker:attachment',
        captured_at: '2026-12-27T09:00:00Z',
        build_revision: 'unreported',
        source: { kind: 'jira_attachment', id: '504', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: null, caption: 'listed-only.txt' }],
      }],
      findings: [],
      recommendation: { action: 'gathering', destination: null, eligible: false, blockers: [], remaining_question: null, intent: 'Check', unmet_criterion_ids: ['AC-01'] },
      tin_snip: null,
      owner_choice: null,
      playback_position_s: 0,
      evidence_requests: [],
      comment_marks: [],
      coverage_notes: { comments_complete: true, attachments_status: 'available' },
    }
    const listedOnlyVerdict = await reviewSinglePacket({
      packet: listedPkt,
      allowUnstatedBuildProof: true,
    }, {
      invokeModel: async () => makePassingDraft({ evidenceIds: ['att-504'] }),
    })
    expect(listedOnlyVerdict.findings[0]?.state).toBe('unknown')
    expect(listedOnlyVerdict.findings[0]?.note).toContain('cited evidence was not opened independently or was metadata-only')
    expect(listedOnlyVerdict.recommendation.eligible).toBe(false)

    // 4b: Unreadable attachment (download returns 403)
    const storeUnreadable = new TinsnipsStore(join(rootListed, 'unreadable.sqlite'))
    stores.push(storeUnreadable)
    const { source: unreadableSource } = makeFakeJiraSource(rootListed, [{
      id: 'jira:demo.atlassian.net:10001:805',
      key: 'DEMO-805',
      title: 'Unreadable attachment',
      description: '## Acceptance criteria\n- AC-01: Setting saves.',
      attachments: [{
        id: '505',
        filename: 'unreadable.txt',
        mimeType: 'text/plain',
        content: 'Saved OK',
        failStatus: 403,
      }],
    }])
    const workerUnreadable = new IntakeWorker(unreadableSource, storeUnreadable, {
      root: rootListed,
      now: () => Date.UTC(2026, 11, 28, 4, 3, 0),
      invokeInspector: async () => makePassingDraft({ evidenceIds: ['att-505'] }),
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Should still be held back.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'OK',
      }),
    })
    workers.push(workerUnreadable)
    const listedUnreadable = await unreadableSource.listReviewCards()
    workerUnreadable.observeListed(listedUnreadable.targets)
    await workerUnreadable.waitForIdle()
    const unreadablePkt = await unreadableSource.readPacket(listedUnreadable.targets[0]!)
    const unreadableVerdict = storeUnreadable.intakeVerdict(intakeVersionKey(unreadablePkt))
    expect(unreadableVerdict?.verdict.findings?.[0]?.state).toBe('unknown')
    expect(unreadableVerdict?.verdict.findings?.[0]?.note).toContain('cited evidence was not opened independently or was metadata-only')
    expect(storeUnreadable.followUps().map(f => f.card_key)).toEqual(['DEMO-805'])
    const qUnreadable = await buildQueueAnswer({ source: unreadableSource, store: storeUnreadable, root: rootListed, liveActions: false, intakeEnabled: true })
    expect(qUnreadable.topics ?? []).toEqual([])
    expect(qUnreadable.cards).toEqual([])

    // 4c: Metadata-only evidence (pr_metadata_only)
    const metaPkt: ReviewPacket = {
      ...listedPkt,
      card_key: 'DEMO-806',
      evidence: [{
        evidence_id: 'opened-pr-meta',
        criterion_ids: ['AC-01'],
        role: 'inspector',
        environment: 'isolated',
        reported_by: 'inspector:test',
        captured_at: '2026-12-27T09:00:00Z',
        build_revision: 'unreported',
        source: { kind: 'pr_readback', id: 'demo/app-1', url: null },
        access: { status: 'available', reason: null },
        media: [],
        opened_scope: 'pr_metadata_only',
      } as ReviewPacket['evidence'][number] & { opened_scope: string }],
    }
    const metaVerdict = await reviewSinglePacket({
      packet: metaPkt,
      allowUnstatedBuildProof: true,
    }, {
      invokeModel: async () => makePassingDraft({ evidenceIds: ['opened-pr-meta'] }),
    })
    expect(metaVerdict.findings[0]?.state).toBe('unknown')
    expect(metaVerdict.findings[0]?.note).toContain('cited evidence was not opened independently or was metadata-only')
    expect(metaVerdict.recommendation.eligible).toBe(false)

    // 4d: No evidence cited at all
    const noCiteVerdict = await reviewSinglePacket({
      packet: listedPkt,
      allowUnstatedBuildProof: true,
    }, {
      invokeModel: async () => makePassingDraft({ evidenceIds: [] }),
    })
    expect(noCiteVerdict.findings[0]?.state).toBe('unknown')
    expect(noCiteVerdict.findings[0]?.note).toContain('cited evidence was not opened independently or was metadata-only')
    expect(noCiteVerdict.recommendation.eligible).toBe(false)
  })

  it('Test 5: card without a version whose proof text contains version-like strings ("build -256", commit-like word) -> proven, no version recorded', async () => {
    const root = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const store = new TinsnipsStore(join(root, 'live.sqlite'))
    stores.push(store)

    const cardSpec: FakeCardSpec = {
      id: 'jira:demo.atlassian.net:10001:807',
      key: 'DEMO-807',
      title: 'Verify account setting with version-like text in attachment',
      description: '## Acceptance criteria\n- AC-01: Setting persists after sign-in.',
      attachments: [{
        id: '507',
        filename: 'proof-a1b2c3d.txt',
        mimeType: 'text/plain',
        content: 'Verified setting saved cleanly. Reference build -256 and token deadbeef in log.',
      }],
      comments: [{
        id: '1',
        body: 'Submit for Review via Tin Star (worker-demo)\nAttached proof-a1b2c3d.txt (83 bytes) via Tin Star (worker-demo) [Jira attachment 507]',
        created_at: '2026-12-27T09:00:00.000Z',
      }],
    }
    const { source } = makeFakeJiraSource(root, [cardSpec])

    const worker = new IntakeWorker(source, store, {
      root,
      now: () => Date.UTC(2026, 11, 28, 4, 4, 0),
      invokeInspector: async () => makePassingDraft({ evidenceIds: ['att-507'] }),
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Verified from text attachment.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Confirmed.',
      }),
    })
    workers.push(worker)

    const listed = await source.listReviewCards()
    const packet = await source.readPacket(listed.targets[0]!)
    expect(packet.build.revision).toBe('unidentified')
    expect(packet.evidence.find(e => e.evidence_id === 'att-507')?.build_revision).toBe('unreported')

    worker.observeListed(listed.targets)
    await worker.waitForIdle()

    const saved = store.intakeVerdict(intakeVersionKey(packet))!
    expect(saved.verdict.findings?.find(f => f.criterion_id === 'AC-01')).toMatchObject({
      state: 'pass',
      basis: 'independent',
    })
    const opened = (saved.verdict.opened_evidence ?? []) as ReviewPacket['evidence']
    const openedAtt = opened.find(e => e.evidence_id === 'opened-507' || e.evidence_id === 'opened-att-507' || e.source.id === '507')
    expect(openedAtt).toBeDefined()
    expect(openedAtt!.build_revision).toBe('unreported')
    expect(saved.verdict.recommendation.eligible).toBe(true)

    const queue = await buildQueueAnswer({ source, store, root, liveActions: false, intakeEnabled: true })
    expect(queue.topics?.flatMap(t => t.cards.map(c => c.card_key))).toEqual(['DEMO-807'])
  })

  it('Test 6: card WITH a version keeps strict build checks (other version rejected; unstated proof behaves as before)', async () => {
    const root = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const store = new TinsnipsStore(join(root, 'live.sqlite'))
    stores.push(store)

    // 6a: Proof from another version is still turned back
    const { source: oldBuildSource } = makeFakeJiraSource(root, [{
      id: 'jira:demo.atlassian.net:10001:808',
      key: 'DEMO-808',
      title: 'Card with explicit build version',
      description: '## Acceptance criteria\n- AC-01: Feature works on current build.',
      attachments: [{
        id: '508',
        filename: 'screen-a1b2c3d.txt',
        mimeType: 'text/plain',
        content: 'Passed on commit a1b2c3d.',
      }],
      comments: [{
        id: '1',
        body: 'Submit for Review via Tin Star (worker-demo)\nBuild: cur9999.',
        created_at: '2026-12-27T09:00:00.000Z',
      }],
    }])
    const workerOld = new IntakeWorker(oldBuildSource, store, {
      root,
      now: () => Date.UTC(2026, 11, 28, 4, 5, 0),
      invokeInspector: async () => makePassingDraft({ evidenceIds: ['att-508'] }),
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Old build only.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Old build.',
      }),
    })
    workers.push(workerOld)
    const oldTargets = (await oldBuildSource.listReviewCards()).targets
    const oldPacket = await oldBuildSource.readPacket(oldTargets[0]!)
    expect(oldPacket.build.revision).toBe('cur9999')
    workerOld.observeListed(oldTargets)
    await workerOld.waitForIdle()
    const oldSaved = store.intakeVerdict(intakeVersionKey(oldPacket))!
    expect(oldSaved.verdict.findings?.[0]?.state).toBe('unknown')
    expect(oldSaved.verdict.findings?.[0]?.note).toContain('cited evidence was not opened independently or was metadata-only')
    expect(store.followUps().map(f => f.card_key)).toContain('DEMO-808')

    // 6b: Proof without a version on a versioned card still requires allowUnstatedBuildProof + second look
    const storeUnstated = new TinsnipsStore(join(root, 'versioned-unstated.sqlite'))
    stores.push(storeUnstated)
    const { source: verSource } = makeFakeJiraSource(root, [{
      id: 'jira:demo.atlassian.net:10001:809',
      key: 'DEMO-809',
      title: 'Versioned card with unstated attachment',
      description: '## Acceptance criteria\n- AC-01: Feature works cleanly.',
      attachments: [{
        id: '509',
        filename: 'plain-log.txt',
        mimeType: 'text/plain',
        content: 'Passed cleanly without build tag.',
      }],
      comments: [{
        id: '1',
        body: 'Submit for Review via Tin Star (worker-demo)\nBuild: cur9999.',
        created_at: '2026-12-27T09:00:00.000Z',
      }],
    }])
    const verTarget = (await verSource.listReviewCards()).targets[0]!
    const verPacket = await verSource.readPacket(verTarget)
    expect(verPacket.build.revision).toBe('cur9999')
    // Without allowUnstatedBuildProof, standalone runner rejects unstated attachment
    const standalone = await reviewSinglePacket({
      packet: verPacket,
      attachedTextFiles: [{
        attachmentId: '509',
        number: 1,
        filename: 'plain-log.txt',
        createdAt: null,
        author: null,
        bytes: 32,
        totalChars: 32,
        shownChars: 32,
        truncatedNotice: null,
        content: 'Passed cleanly without build tag.',
        evidenceId: 'att-509',
      }],
    }, {
      invokeModel: async () => makePassingDraft({ evidenceIds: ['att-509'] }),
    })
    expect(standalone.findings[0]?.state).toBe('unknown')
    expect(standalone.findings[0]?.note).toContain('cited evidence was not opened independently or was metadata-only')

    // With allowUnstatedBuildProof, unstated attachment is accepted as independent pass on findings,
    // and proofForFinding / inspectorProvedAll requires a confirming second look (behaving identically to before).
    const withAllow = await reviewSinglePacket({
      packet: verPacket,
      allowUnstatedBuildProof: true,
      attachedTextFiles: [{
        attachmentId: '509',
        number: 1,
        filename: 'plain-log.txt',
        createdAt: null,
        author: null,
        bytes: 34,
        totalChars: 34,
        shownChars: 34,
        truncatedNotice: null,
        content: 'Passed cleanly without build tag.',
        evidenceId: 'att-509',
      }],
    }, {
      invokeModel: async () => makePassingDraft({ evidenceIds: ['att-509'] }),
    })
    expect(withAllow.findings[0]?.state).toBe('pass')
    expect(withAllow.findings[0]?.basis).toBe('independent')
    expect(withAllow.recommendation.action).toBe('gathering')
    expect(withAllow.recommendation.unmet_criterion_ids).toEqual(['AC-01'])
  })

  it('Test 7: intake_cards (absent, one card, empty, unreadable, untouched queued order, live reload, changed follow-up)', async () => {
    const rootAbsent = makeRoot({ tinsnips: { intake: true } })
    expect(loadTinsnipsConfigSync(rootAbsent).intakeCards).toBeNull()
    expect((await loadTinsnipsConfig(rootAbsent)).intakeCards).toBeNull()

    const rootMissing = makeRoot()
    expect(loadTinsnipsConfigSync(rootMissing).intakeCards).toBeNull()

    const rootEmpty = makeRoot({ tinsnips: { intake: true, intake_cards: [] } })
    expect(loadTinsnipsConfigSync(rootEmpty).intakeCards).toEqual([])
    expect((await loadTinsnipsConfig(rootEmpty)).intakeCards).toEqual([])

    for (const bad of ['DEMO-1', null, 42, ['DEMO-1', 123], [''], { a: 1 }]) {
      const rootBad = makeRoot({ tinsnips: { intake: true, intake_cards: bad } })
      expect(loadTinsnipsConfigSync(rootBad).intakeCards).toEqual([])
      expect((await loadTinsnipsConfig(rootBad)).intakeCards).toEqual([])
    }

    const rootMalformed = makeRoot()
    writeFileSync(join(rootMalformed, 'config.json'), '{ "tinsnips": { "intake_cards": [', 'utf8')
    expect(loadTinsnipsConfigSync(rootMalformed).intakeCards).toEqual([])
    expect((await loadTinsnipsConfig(rootMalformed)).intakeCards).toEqual([])

    // Store-level claimNextIntakeJob preserves queued state and order of excluded jobs
    const root = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50, intake_cards: ['DEMO-811'] } })
    const orderStore = new TinsnipsStore(join(root, 'order.sqlite'))
    stores.push(orderStore)
    orderStore.enqueueIntakeJob({
      version_key: 'vk-810', card_key: 'DEMO-810', review_cycle_id: 'rc-810', packet_version: 'pkt-810',
      text_version: 't1', comments_hash: 'c1', last_edited: '2026-12-27T12:00:00Z', priority: 2, nowIso: '2026-12-27T12:00:00Z',
    })
    orderStore.enqueueIntakeJob({
      version_key: 'vk-811', card_key: 'DEMO-811', review_cycle_id: 'rc-811', packet_version: 'pkt-811',
      text_version: 't2', comments_hash: 'c2', last_edited: '2026-12-27T10:00:00Z', priority: 0, nowIso: '2026-12-27T12:01:00Z',
    })
    orderStore.enqueueIntakeJob({
      version_key: 'vk-812', card_key: 'DEMO-812', review_cycle_id: 'rc-812', packet_version: 'pkt-812',
      text_version: 't3', comments_hash: 'c3', last_edited: '2026-12-27T11:00:00Z', priority: 0, nowIso: '2026-12-27T12:02:00Z',
    })
    expect(orderStore.claimNextIntakeJob('2026-12-27T12:05:00Z', 50, [])).toBeNull()
    expect(orderStore.allIntakeJobs().map(j => [j.card_key, j.state, j.priority])).toEqual([
      ['DEMO-810', 'queued', 2],
      ['DEMO-811', 'queued', 0],
      ['DEMO-812', 'queued', 0],
    ])
    const claimed811 = orderStore.claimNextIntakeJob('2026-12-27T12:05:00Z', 50, ['DEMO-811'])
    expect(claimed811?.card_key).toBe('DEMO-811')
    expect(orderStore.intakeJob('vk-810')).toMatchObject({ state: 'queued', priority: 2 })
    expect(orderStore.intakeJob('vk-812')).toMatchObject({ state: 'queued', priority: 0 })
    // When filter is absent (null), priority/order of remaining jobs is intact: DEMO-810 (priority 2) before DEMO-812
    orderStore.cancelIntakeJob('vk-811', '2026-12-27T12:06:00Z')
    expect(orderStore.claimNextIntakeJob('2026-12-27T12:06:00Z', 50, null)?.card_key).toBe('DEMO-810')

    // End-to-end IntakeWorker: empty -> none, one card -> only that card, live config edit without restart, follow-up recheck
    const liveRoot = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50, intake_cards: [] } })
    const store = new TinsnipsStore(join(liveRoot, 'live.sqlite'))
    stores.push(store)

    const cards: FakeCardSpec[] = [
      {
        id: 'jira:demo.atlassian.net:10001:820',
        key: 'DEMO-820',
        title: 'Card outside list',
        description: '## Acceptance criteria\n- AC-01: First card.',
        lastEdited: '2026-12-27T10:00:00.000Z',
        attachments: [{ id: '520', filename: 'p1.txt', mimeType: 'text/plain', content: 'OK 1' }],
      },
      {
        id: 'jira:demo.atlassian.net:10001:821',
        key: 'DEMO-821',
        title: 'Follow-up card on list',
        description: '## Acceptance criteria\n- AC-01: Second card.',
        lastEdited: '2026-12-27T09:00:00.000Z',
        attachments: [{ id: '521', filename: 'p2.txt', mimeType: 'text/plain', content: 'OK 2' }],
      },
    ]
    const { source } = makeFakeJiraSource(liveRoot, cards)
    const reviewedKeys: string[] = []
    let failSecondLook = true

    const worker = new IntakeWorker(source, store, {
      root: liveRoot,
      now: () => Date.UTC(2026, 11, 28, 4, 10, 0),
      invokeInspector: async (req) => {
        const key = req.prompt.includes('DEMO-821') ? 'DEMO-821' : 'DEMO-820'
        reviewedKeys.push(key)
        const attId = key === 'DEMO-821' ? 'att-521' : 'att-520'
        return makePassingDraft({ evidenceIds: [attId] })
      },
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: !failSecondLook, note: failSecondLook ? 'Not yet confirmed.' : 'Confirmed.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Checked.',
      }),
    })
    workers.push(worker)

    // 1) Empty list: nothing claimed, both jobs remain queued
    worker.observeListed((await source.listReviewCards()).targets)
    await worker.waitForIdle()
    expect(reviewedKeys).toEqual([])
    expect(store.allIntakeJobs().every(j => j.state === 'queued')).toBe(true)

    // 2) Update config.json to ['DEMO-821'] without restarting IntakeWorker -> only DEMO-821 claimed, DEMO-820 stays queued
    writeFileSync(join(liveRoot, 'config.json'), JSON.stringify({
      tinsnips: { intake: true, reviews_per_hour: 50, intake_cards: ['DEMO-821'] },
    }), 'utf8')
    worker.wake()
    await worker.waitForIdle()
    expect(reviewedKeys).toEqual(['DEMO-821'])
    expect(store.latestIntakeJob('DEMO-820')?.state).toBe('queued')
    expect(store.followUps().map(f => f.card_key)).toEqual(['DEMO-821'])

    // 3) Unreadable list in config.json -> DEMO-820 still stays queued
    writeFileSync(join(liveRoot, 'config.json'), JSON.stringify({
      tinsnips: { intake: true, reviews_per_hour: 50, intake_cards: 'bad-value' },
    }), 'utf8')
    worker.wake()
    await worker.waitForIdle()
    expect(reviewedKeys).toEqual(['DEMO-821'])
    expect(store.latestIntakeJob('DEMO-820')?.state).toBe('queued')

    // 4) Follow-up card DEMO-821 changes content while on list -> rechecked without restart
    writeFileSync(join(liveRoot, 'config.json'), JSON.stringify({
      tinsnips: { intake: true, reviews_per_hour: 50, intake_cards: ['DEMO-821'] },
    }), 'utf8')
    failSecondLook = false
    cards[1]!.description = '## Acceptance criteria\n- AC-01: Second card updated.'
    cards[1]!.lastEdited = '2026-12-27T11:00:00.000Z'
    worker.observeListed((await source.listReviewCards()).targets)
    await worker.waitForIdle()
    expect(reviewedKeys).toEqual(['DEMO-821', 'DEMO-821'])
    expect(store.followUps()).toEqual([])
    expect(store.latestIntakeJob('DEMO-820')?.state).toBe('queued')

    // 5) Absent intake_cards -> remaining queued card DEMO-820 is now claimed without restart
    writeFileSync(join(liveRoot, 'config.json'), JSON.stringify({
      tinsnips: { intake: true, reviews_per_hour: 50 },
    }), 'utf8')
    worker.wake()
    await worker.waitForIdle()
    expect(reviewedKeys).toEqual(['DEMO-821', 'DEMO-821', 'DEMO-820'])
  })
})
