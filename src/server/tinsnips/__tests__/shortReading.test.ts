import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { TinsnipsCardAnswer, TinsnipsQueueAnswer } from '../../../shared/tinsnipsApi'
import { createReadOnlyEvidenceOpener } from '../../inspector/reviewer/opener'
import { trimCommentsForPrompt } from '../../inspector/reviewer/promptTrim'
import type { RawWorkComment } from '../../inspector/reviewer/types'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { TinsnipsApi } from '../api'
import { evaluateBulkRule } from '../bulkRule'
import { IntakeWorker, measureFirstCheckReviewMaterialChars, TOO_LONG_FOLLOW_UP_REASON } from '../intake'
import type { SecondLookResult } from '../secondLook'
import { MemoryCardSource, type CardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'

const tempDirs: string[] = []
const apis: TinsnipsApi[] = []
const stores: TinsnipsStore[] = []

function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-short-reading-'))
  tempDirs.push(dir)
  if (config) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  }
  return dir
}

afterEach(async () => {
  for (const api of apis.splice(0)) {
    api.intake?.stop()
    await api.intake?.waitForIdle()
  }
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-980',
    card_title: 'Handle large card on short reading',
    review_cycle_id: 'rc-980-1',
    contract_version: null,
    build: { kind: 'pr', revision: 'rev-980', url: 'https://github.com/example/app/pull/42' },
    packet_version: 'pkt-980-1',
    assembled_at: '2026-12-27T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        source_kind: 'listed',
        criterion_id: 'AC-01',
        outcome: {
          given: 'Card submitted',
          when: 'Pull request checked',
          expect: 'src/target.ts handles the edge case cleanly',
          fails_if: 'src/target.ts still throws',
        },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Inspect src/target.ts'] },
        proof_required: 'PR diff for src/target.ts and checks',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [],
    findings: [],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Verified cleanly.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c5', at: '2026-12-27T09:50:00Z', hash: 'h5' }],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

function makeVerdict(packet: ReviewPacket, overrides: Record<string, unknown> = {}): ReviewerVerdictRef {
  return {
    schema: 'tinstar.inspector-verdict.v1',
    plan: packet.plan,
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    text_version: packet.card_title,
    comments_read: packet.comment_marks,
    recommendation: packet.recommendation,
    findings: packet.plan.map(c => ({
      criterion_id: c.criterion_id,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-27T10:10:00Z',
      evidence_ids: [`opened-pr-example/app-42`],
      note: 'Verified.',
    })),
    doubt: false,
    open_question: null,
    topic: 'Short reading',
    line: 'Large card checked cleanly on short reading.',
    card_kind: 'simple',
    logged_at: '2026-12-27T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    ...overrides,
  } as unknown as ReviewerVerdictRef
}

function makeSecondLook(packet: ReviewPacket, verdict: ReviewerVerdictRef): SecondLookResult {
  return {
    criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Confirmed.' })),
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'Confirmed.',
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    checked_at: '2026-12-27T10:11:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    tokens: { input: 20, output: 10, total: 30 },
  }
}

function makeModelDraft(criterionIds: string[], evidenceId: string) {
  return {
    problem: null,
    asked_for: null,
    topic: 'Short reading',
    line: 'Large card checked cleanly on short reading.',
    card_kind: 'simple' as const,
    falsifying_tests: criterionIds.map(id => ({
      criterion_id: id,
      hypothesis: 'Fails',
      check_attempted: 'Checked',
      result: 'confirmed_true' as const,
      evidence_ids: [evidenceId],
      note: 'OK',
    })),
    findings: criterionIds.map(id => ({
      criterion_id: id,
      state: 'pass' as const,
      basis: 'independent' as const,
      evidence_ids: [evidenceId],
      opened_proof: evidenceId,
      needs_browser: false,
      disclosed: 'none' as const,
      waiver_source: null,
      follow_up_card: null,
      follow_up_status: null,
      remaining_gap: null,
      action_beyond_owner_words: null,
      owner_decision_ref: null,
      note: 'OK',
    })),
    omitted_criteria_caught: [],
    omitted_sources: [],
    proposed_action: 'accept' as const,
    doubt: false,
    question_for: null,
    question_kind: null,
    open_question: null,
    needs_release: false,
    short_reason: 'OK',
    exact_consequence: 'Moves to Done.',
    key_question: null,
    proposed_next_action: null,
    playbook_refs_used: [],
    prompt_injection_detected: false,
  }
}

function fakeJira(): JiraWork {
  return {
    get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
    listAttachments: async () => [],
    statusHistory: async () => null,
    transition: async (w: { card_id: string }) => ({
      outcome: 'saved',
      card: { key: w.card_id, name: 'Accepted', status: 'Done' } as unknown as Record<string, unknown>,
      receiptId: `rec-${w.card_id}`,
    }),
    repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'not needed' }),
  } as unknown as JiraWork
}

function invokeApi(api: TinsnipsApi, method: string, path: string, body?: unknown) {
  const req = new Readable({
    read() {
      if (body !== undefined) this.push(JSON.stringify(body))
      this.push(null)
    },
  }) as unknown as IncomingMessage
  req.method = method
  req.url = path
  ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }
  req.headers = {
    'x-tinstar-ui': '1',
    'tailscale-user-login': 'owner@example.ts.net',
    'x-forwarded-for': '192.0.2.10',
  }
  return new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    let status = 200
    let chunks = ''
    const res = {
      destroyed: false,
      writeHead(code: number) { status = code; return res },
      setHeader() { return res },
      end(data?: string | Buffer) {
        if (data) chunks += String(data)
        try {
          resolve({ status, json: chunks ? JSON.parse(chunks) as Record<string, unknown> : {} })
        } catch (err) {
          reject(err)
        }
      },
      on() { return res },
      off() { return res },
    } as unknown as ServerResponse
    void api.handle(req, res).catch(reject)
  })
}

describe('short reading for cards over the ceiling', () => {
  it('(b) keeps old recorded owner decisions and relayed answers, drops old non-decision comments, keeps from latest hand-in onward, and warns checks', () => {
    const packet = makePacket()
    const comments: RawWorkComment[] = [
      { id: 'c1', created_at: '2026-12-01T10:00:00Z', body: 'Submit for Review via Tin Star (mate)\nOld hand-in failed check.' },
      { id: 'c2', created_at: '2026-12-02T10:00:00Z', body: 'Old discussion with question? Is this an issue or error or hold?' },
      {
        id: 'c3',
        created_at: '2026-12-03T10:00:00Z',
        body: 'Answer Decision (D1) via Tin Star (owner)\nOwner words: Waive legacy check.',
      },
      {
        id: 'c4',
        created_at: '2026-12-04T10:00:00Z',
        body: 'Submit via Tin Star (coord)\nOwner said (2026-12-04): "Keep the new retry cap."',
      },
      { id: 'answer', created_at: '2026-12-05T10:00:00Z', body: 'Answer Decision (D1) via Tin Star (owner)\nChoice: Keep the check.' },
      { id: 'reject', created_at: '2026-12-06T10:00:00Z', body: 'Reject Review via Tin Star (owner)\nReason: Missing proof.' },
      { id: 'proof', created_at: '2026-12-19T10:00:00Z', body: 'Verified the retry cap.' },
      { id: 'c5', created_at: '2026-12-20T10:00:00Z', body: 'Submit for Review via Tin Star (mate)\nEvidence: https://github.com/example/app/pull/42' },
      { id: 'c6', created_at: '2026-12-21T10:00:00Z', body: 'Follow-up proof note after hand-in.' },
      { id: 'later', created_at: '2026-12-22T10:00:00Z', body: 'Submit for Review failed yesterday' },
    ]
    packet.submission_evidence_id = 'comment-proof'
    packet.evidence = [{
      evidence_id: 'comment-proof', source: { kind: 'jira_comment', id: 'proof', url: null },
      captured_at: '2026-12-19T10:00:00Z', role: 'worker', reported_by: 'mate', environment: 'test',
      build_revision: 'rev-980', criterion_ids: ['AC-01'], media: [], access: { status: 'available', reason: null },
    }]
    packet.hold_comments = [
      { captured_at: comments[1]!.created_at, observation: comments[1]!.body! },
      { captured_at: comments[1]!.created_at, observation: 'Already unblocked' },
    ]

    const commentIds = (items: ReturnType<typeof trimCommentsForPrompt>) =>
      items.flatMap(item => (typeof item !== 'string' && 'id' in item ? [item.id] : []))

    // First check (no verdict) in short reading
    const firstTrimmed = trimCommentsForPrompt(comments, { packet, shortReading: true })
    expect(commentIds(firstTrimmed)).toEqual(['c3', 'c4', 'answer', 'reject', 'proof', 'c5', 'c6', 'later'])
    expect(firstTrimmed).toHaveLength(9)
    expect(typeof firstTrimmed[0]).toBe('string')
    expect(String(firstTrimmed[0])).toContain('2 older comments')
    expect(String(firstTrimmed[0])).toContain('not a contradiction')

    // Second check (verdict provided) in short reading keeps the exact same comments and notice (never drops c5/c6 or omits notice)
    const verdict = makeVerdict(packet)
    const secondTrimmed = trimCommentsForPrompt(comments, {
      packet,
      verdict,
      firstStartedAt: '2026-12-27T10:05:00Z',
      shortReading: true,
    })
    expect(commentIds(secondTrimmed)).toEqual(['c3', 'c4', 'answer', 'reject', 'proof', 'c5', 'c6', 'later'])
    expect(typeof secondTrimmed[0]).toBe('string')
    expect(String(secondTrimmed[0])).toContain('not a contradiction')

    // Full mode without shortReading keeps c2 (keywords) and c1 (no shortReading restriction) as before
    const fullTrimmed = trimCommentsForPrompt(comments, { packet })
    expect(commentIds(fullTrimmed)).toContain('c2')
    const noReceipt = comments.slice(-2)
    expect(commentIds(trimCommentsForPrompt(noReceipt, { packet: makePacket(), shortReading: true })))
      .toEqual(['c6', 'later'])
  })

  it('(c) includes PR diff code only for files named in a criterion while always keeping summary, changed file list, and check results', async () => {
    const packet = makePacket()
    packet.plan[0]!.release_checks = ['Check x.c and src/other.tsx.']
    const pullReader = async () => ({
      viewText: 'PR #42 Title: Update target\nState: MERGED\nBody: Fixes target and refactors unrelated.',
      checksText: 'unit-tests\tpass\t12s',
      changedFiles: ['src/target.ts', 'src/unrelated.ts', 'src/comment-named.ts', 'target.ts', 'src/other.ts', 'src/x.c', 'nested/src/target.ts'],
      diffText: [
        'diff --git a/src/target.ts b/src/target.ts\n--- a/src/target.ts\n+++ b/src/target.ts\n@@ -1 +1 @@\n-oldTarget()\n+newTarget()',
        'diff --git a/target.ts b/target.ts\n+rootTarget()',
        'diff --git a/src/other.ts b/src/other.ts\n+wrongExtension()',
        'diff --git a/src/x.c b/src/x.c\n+shortName()',
        'diff --git a/nested/src/target.ts b/nested/src/target.ts\n+suffixMatch()',
        'diff --git a/src/unrelated.ts b/src/unrelated.ts\n--- a/src/unrelated.ts\n+++ b/src/unrelated.ts\n@@ -1 +1 @@\n-oldUnrelated()\n+newUnrelated()',
        'diff --git a/src/comment-named.ts b/src/comment-named.ts\n--- a/src/comment-named.ts\n+++ b/src/comment-named.ts\n@@ -1 +1 @@\n-oldCommentFile()\n+newCommentFile()',
      ].join('\n'),
    })

    const opener = createReadOnlyEvidenceOpener({ shortReading: true, pullReader })
    const sourceAvailability = { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false }
    const opened = await opener({
      packet,
      cardDescription: 'Also touched src/unrelated.ts.',
      recentComments: [{ id: 'c1', created_at: '2026-12-27T09:00:00Z', body: 'See src/comment-named.ts and https://github.com/example/app/pull/42' }],
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability,
    })

    const prItem = opened?.newEvidence.find(e => e.source.kind === 'pr_readback')
    expect(prItem).toBeDefined()
    const captionsByKind = (kind: string) => prItem!.media.filter(m => m.kind === kind).map(m => m.caption).join('')
    expect(captionsByKind('pr_view')).toContain('PR #42 Title: Update target')
    expect(captionsByKind('pr_checks')).toContain('unit-tests\tpass')
    expect(captionsByKind('changed_files')).toContain('src/target.ts, src/unrelated.ts, src/comment-named.ts')
    expect(captionsByKind('pr_diff')).toContain('newTarget()')
    expect(captionsByKind('pr_diff')).toContain('shortName()')
    expect(captionsByKind('pr_diff')).not.toMatch(/rootTarget|wrongExtension|suffixMatch/)
    expect(captionsByKind('pr_diff')).not.toContain('newUnrelated()')
    expect(captionsByKind('pr_diff')).not.toContain('newCommentFile()')

    // When no criterion names any file, PR summary/files/checks are still included and PR diff is omitted
    const noFilePacket = makePacket({
      plan: [{
        ...packet.plan[0]!,
        outcome: { given: 'Ready', when: 'Run', expect: 'Everything passes cleanly', fails_if: 'Fails' },
        setup: { ...packet.plan[0]!.setup, steps: ['Run checks'] },
        proof_required: 'CI checks green',
        release_checks: [],
      }],
    })
    const openedNoDiff = await opener({
      packet: noFilePacket,
      recentComments: [{ id: 'c1', created_at: '2026-12-27T09:00:00Z', body: 'PR https://github.com/example/app/pull/42' }],
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: {
        request_id: 'req', card_key: packet.card_key, review_cycle_id: packet.review_cycle_id,
        requested_at: '2026-12-27T10:00:00Z', state: 'open', result: null,
        text: 'Read the diff for https://github.com/example/app/pull/42',
      },
      sourceAvailability,
    })
    const prNoDiff = openedNoDiff?.newEvidence.find(e => e.source.kind === 'pr_readback')
    expect(prNoDiff?.opened_scope).toBe('pr_metadata_only')
    expect(openedNoDiff?.resolvedEvidenceRequest?.state).toBe('blocked')
    expect(prNoDiff?.media.some(m => m.kind === 'pr_view')).toBe(true)
    expect(prNoDiff?.media.some(m => m.kind === 'changed_files')).toBe(true)
    expect(prNoDiff?.media.some(m => m.kind === 'pr_checks')).toBe(true)
    expect(prNoDiff?.media.some(m => m.kind === 'pr_diff')).toBe(false)
  })

  it('blocks requests for omitted or cut code and credits an uncut short reading', async () => {
    const packet = makePacket()
    const target = 'diff --git a/src/target.ts b/src/target.ts\n@@ -1 +1 @@\n-old\n+included'
    const other = 'diff --git a/src/other.ts b/src/other.ts\n@@ -1 +1 @@\n-old\n+excluded'
    const open = (diffText: string, changedFiles: string[]) => createReadOnlyEvidenceOpener({
      shortReading: true,
      pullReader: async () => ({ viewText: 'PR #42', checksText: 'passed', changedFiles, diffText }),
    })({
      packet,
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: {
        request_id: 'req', card_key: packet.card_key, review_cycle_id: packet.review_cycle_id,
        requested_at: '2026-12-27T10:00:00Z', state: 'open', result: null,
        text: 'Read the entire diff for https://github.com/example/app/pull/42',
      },
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
    })
    const mixed = await open([target, other].join('\n'), ['src/target.ts', 'src/other.ts'])
    const pr = mixed?.newEvidence.find(e => e.source.kind === 'pr_readback')
    expect(pr?.media.filter(m => m.kind === 'pr_diff').map(m => m.caption)).toEqual([target])
    expect(pr).toMatchObject({ opened_scope: 'pr_metadata_only', omitted_diff_files: ['src/other.ts'] })
    expect(mixed?.resolvedEvidenceRequest?.state).toBe('blocked')

    const cut = await open(target + 'x'.repeat(90_000), ['src/target.ts'])
    expect(cut?.newEvidence[0]).toMatchObject({ opened_scope: 'pr_metadata_only', cut_diff_files: ['src/target.ts'] })
    expect(cut?.resolvedEvidenceRequest?.state).toBe('blocked')

    const complete = await open(target, ['src/target.ts'])
    expect(complete?.newEvidence[0]?.opened_scope).toBe('pr_full_readback')
    expect(complete?.resolvedEvidenceRequest?.state).toBe('answered')
  })

  it('(e) bulkRule sends a marked short-reading card to Individual only, never Bulk, while unmarked cards are unaffected', () => {
    const packet = makePacket({
      evidence: [
        {
          evidence_id: 'opened-pr-example/app-42',
          criterion_ids: ['AC-01'],
          role: 'inspector-gh-axi',
          environment: 'github-read-only',
          reported_by: 'inspector:gh-axi',
          captured_at: '2026-12-27T10:05:00Z',
          build_revision: 'rev-980',
          source: { kind: 'pr_readback', id: 'example/app#42', url: 'https://github.com/example/app/pull/42' },
          access: { status: 'available', reason: null },
          media: [{ kind: 'pr_view', url: 'https://github.com/example/app/pull/42', caption: 'PR #42' }],
        },
      ],
      findings: [
        {
          criterion_id: 'AC-01',
          state: 'pass',
          basis: 'independent',
          verifier: 'inspector:gpt-6.3-astra',
          checked_at: '2026-12-27T10:06:00Z',
          evidence_ids: ['opened-pr-example/app-42'],
          note: 'Verified cleanly.',
        },
      ],
    })
    const verdict = makeVerdict(packet)
    const secondLook = makeSecondLook(packet, verdict)

    const unmarked = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook,
      skip: null,
      snipState: null,
    })
    expect(unmarked).toMatchObject({ bucket: 'bulk', eligible: true, destination: 'Done' })

    const markedOnVerdict = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict: makeVerdict(packet, { short_reading: true }),
      secondLook,
      skip: null,
      snipState: null,
    })
    expect(markedOnVerdict).toMatchObject({ bucket: 'individual', eligible: false, destination: 'Done' })
  })

  it('(a) & (f) checks an over-ceiling card via short reading when short reading fits, keeps both checks on short reading, shows Individual-only UI/API flags, and reads under-ceiling cards in full', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: {
        intake: true,
        liveActions: true,
        no_write_hosts: ['demo-computer'],
        reviews_per_hour: 50,
        review_size_ceiling: 10_000,
      },
    })
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    const isoStore = new TinsnipsStore(join(dir, 'iso.sqlite'))
    stores.push(store, isoStore)

    const shortCardPkt = makePacket({
      card_key: 'DEMO-980',
      packet_version: 'pkt-980-1',
      comment_marks: [{ id: 'c-new', at: '2026-12-27T09:50:00Z', hash: 'h-new' }],
    })
    // DEMO-981: Small card under ceiling -> read in full, unmarked, goes to Bulk!
    const fullCardPkt = makePacket({
      card_key: 'DEMO-981',
      card_title: 'Under ceiling full reading card',
      packet_version: 'pkt-981-1',
      build: { kind: 'pr', revision: 'rev-981', url: 'https://github.com/example/app/pull/43' },
      plan: [{
        ...shortCardPkt.plan[0]!,
        outcome: { given: 'Ready', when: 'Checked', expect: 'src/small.ts passes', fails_if: 'Fails' },
        setup: { ...shortCardPkt.plan[0]!.setup, steps: ['Check src/small.ts'] },
        proof_required: 'PR diff for src/small.ts',
      }],
      comment_marks: [{ id: 'c-full', at: '2026-12-27T09:50:00Z', hash: 'h-full' }],
    })

    const source = new MemoryCardSource('live', [shortCardPkt, fullCardPkt])
    ;(source as unknown as { jiraTarget: JiraWork }).jiraTarget = fakeJira()
    ;(source as CardSource).readFacts = async target => ({
      area: 'Review',
      card_url: `https://example.invalid/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })

    let pr42Reads = 0
    const comments980: RawWorkComment[] = [
      { id: 'c-old-drop', created_at: '2026-12-01T10:00:00Z', body: 'DROPPED_OLD_COMMENT_TOKEN? ' + 'B'.repeat(4_000) },
      { id: 'c-old-dec', created_at: '2026-12-02T10:00:00Z', body: 'Answer Decision (D1) via Tin Star (owner)\nOwner words: KEPT_OWNER_DECISION_TOKEN' },
      { id: 'c-handin', created_at: '2026-12-20T10:00:00Z', body: 'Submit for Review via Tin Star (mate)\nEvidence: https://github.com/example/app/pull/42' },
      { id: 'c-new', created_at: '2026-12-27T09:50:00Z', body: 'HANDIN_FOLLOWUP_TOKEN https://github.com/example/app/pull/44' },
    ]
    const comments981: RawWorkComment[] = [
      { id: 'c-full-old', created_at: '2026-12-01T10:00:00Z', body: 'FULL_MODE_OLD_COMMENT? kept under ceiling.' },
      { id: 'c-full', created_at: '2026-12-27T09:50:00Z', body: 'Submit for Review via Tin Star (mate)\nEvidence: https://github.com/example/app/pull/43' },
    ]
    ;(source as CardSource).reviewerInput = async target => ({
      record: {
        card: { id: target.id, key: target.key, name: target.title, description: 'Short card description.' },
        comments: target.key === 'DEMO-980' ? comments980 : comments981,
      },
      deps: {
        pullReader: async (_repo, num) => {
          if (num === '42') {
            pr42Reads++
            return {
              viewText: 'PR #42 Summary',
              checksText: 'checks: passed',
              changedFiles: ['src/target.ts'],
              diffText: 'diff --git a/src/target.ts b/src/target.ts\n--- a/src/target.ts\n+++ b/src/target.ts\n@@ -1 +1 @@\n-a\n+NAMED_FILE_CODE',
            }
          }
          if (num === '44') {
            return {
              viewText: 'PR #44 Summary',
              checksText: 'checks: passed',
              changedFiles: ['src/huge-other.ts'],
              diffText: 'diff --git a/src/huge-other.ts b/src/huge-other.ts\n--- a/src/huge-other.ts\n+++ b/src/huge-other.ts\n@@ -1 +1 @@\n+' + 'UNNAMED_HUGE_DIFF_'.repeat(600),
            }
          }
          return {
            viewText: 'PR #43 Summary',
            checksText: 'checks: passed',
            changedFiles: ['src/small.ts', 'src/extra.ts'],
            diffText: [
              'diff --git a/src/small.ts b/src/small.ts\n--- a/src/small.ts\n+++ b/src/small.ts\n@@ -1 +1 @@\n+SMALL_DIFF',
              'diff --git a/src/extra.ts b/src/extra.ts\n--- a/src/extra.ts\n+++ b/src/extra.ts\n@@ -1 +1 @@\n+FULL_MODE_EXTRA_DIFF',
            ].join('\n'),
          }
        },
      },
    })

    const inspectorPrompts = new Map<string, string>()
    const secondLookPrompts = new Map<string, string>()

    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, isoStore, undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        invokeInspector: async ({ cardKey, prompt }) => {
          inspectorPrompts.set(cardKey!, prompt)
          const prId = cardKey === 'DEMO-980' ? 'opened-pr-example/app-42' : 'opened-pr-example/app-43'
          return makeModelDraft(['AC-01'], prId)
        },
        invokeSecondLook: async ({ cardKey, prompt }) => {
          secondLookPrompts.set(cardKey, prompt)
          return {
            criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed.' }],
            line_supported: true,
            line_concern: null,
            concerns: [],
            summary: 'Confirmed.',
          }
        },
      },
    })
    apis.push(api)

    await api.refreshIntakeFromBoard()
    await api.intake!.waitForIdle()

    // PR #42 only read once across full-to-short switch
    expect(pr42Reads).toBe(1)
    expect(store.followUps()).toEqual([])

    // Stored results carry short_reading on DEMO-980 and NOT on DEMO-981
    const rec980 = store.intakeVerdict(intakeVersionKey(shortCardPkt))
    const rec981 = store.intakeVerdict(intakeVersionKey(fullCardPkt))
    expect(rec980?.verdict.short_reading).toBe(true)
    expect(rec981?.verdict.short_reading).toBeUndefined()

    // Both checks for DEMO-980 saw ONLY the short reading + omission notice
    const p1 = inspectorPrompts.get('DEMO-980')!
    const p2 = secondLookPrompts.get('DEMO-980')!
    for (const p of [p1, p2]) {
      expect(p).toContain('KEPT_OWNER_DECISION_TOKEN')
      expect(p).toContain('HANDIN_FOLLOWUP_TOKEN')
      expect(p).toContain('NAMED_FILE_CODE')
      expect(p).toContain('older comments')
      expect(p).not.toContain('DROPPED_OLD_COMMENT_TOKEN')
      expect(p).not.toContain('UNNAMED_HUGE_DIFF_')
    }

    // Under-ceiling card DEMO-981 was read in full (all comments + unnamed PR diff included, no short reading notice)
    const pFull = inspectorPrompts.get('DEMO-981')!
    expect(pFull).toContain('FULL_MODE_OLD_COMMENT')
    expect(pFull).toContain('FULL_MODE_EXTRA_DIFF')
    expect(pFull).not.toContain('Short reading notice:')

    // Queue places DEMO-980 in Individual (needs_input, eligible=false, short_reading=true) and DEMO-981 in Bulk topics
    const qRes = await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    expect(qRes.status).toBe(200)
    const qData = qRes.json.data as TinsnipsQueueAnswer
    const row980 = qData.cards.find(c => c.card_key === 'DEMO-980')
    expect(row980).toMatchObject({ bucket: 'needs_input', eligible: false, short_reading: true, topic: null })
    expect(qData.topics?.flatMap(t => t.cards).some(c => c.card_key === 'DEMO-980')).toBe(false)
    expect(qData.topics?.flatMap(t => t.cards).some(c => c.card_key === 'DEMO-981')).toBe(true)

    // Opened card carries short_reading=true on DEMO-980 and omits it on DEMO-981
    const c980 = await invokeApi(api, 'GET', '/api/tinsnips/card/DEMO-980')
    expect(c980.status).toBe(200)
    expect((c980.json.data as TinsnipsCardAnswer)).toMatchObject({ bucket: 'needs_input', eligible: false, short_reading: true })

    const c981 = await invokeApi(api, 'GET', '/api/tinsnips/card/DEMO-981')
    expect(c981.status).toBe(200)
    expect((c981.json.data as TinsnipsCardAnswer).short_reading).toBeUndefined()

    vi.spyOn(store, 'placedCardKeys').mockReturnValue([shortCardPkt.card_key])
    // Batch selection refuses DEMO-980 while single selection + approve succeeds
    const batchSel = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      operation_id: 'op-batch-980',
      scope: 'live',
      snapshot_id: qData.snapshot_id,
      purpose: 'batch',
      items: [{
        card_key: 'DEMO-980',
        packet_version: row980!.packet_version,
        text_version: row980!.text_version,
        comment_marks: row980!.comment_marks,
        result_version: row980!.result_version,
        verdict_at: row980!.verdict_at,
        question: null,
      }],
    })
    expect(batchSel.status).toBe(409)

    const singleSel = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      operation_id: 'op-single-980',
      scope: 'live',
      snapshot_id: qData.snapshot_id,
      purpose: 'single',
      items: [{
        card_key: 'DEMO-980',
        packet_version: row980!.packet_version,
        text_version: row980!.text_version,
        comment_marks: row980!.comment_marks,
        result_version: row980!.result_version,
        verdict_at: row980!.verdict_at,
        question: null,
      }],
    })
    expect(singleSel.status).toBe(200)
  })

  it('rechecks a previously oversized unchanged card only once across restarts', async () => {
    const root = makeRoot({ tinsnips: { review_size_ceiling: 1, intake: true } })
    const path = join(root, 'live.sqlite')
    const packet = makePacket()
    const source = new MemoryCardSource('live', [packet])
    const targets = (await source.listReviewCards()).targets.map(t => ({ ...t, lastEdited: packet.assembled_at }))
    let reads = 0
    ;(source as CardSource).reviewerInput = async () => {
      reads++
      return { record: { card: { id: packet.card_key } }, deps: {} }
    }
    const start = async () => {
      const store = new TinsnipsStore(path)
      const worker = new IntakeWorker(source, store, { root })
      try {
        worker.observeListed(targets)
        await worker.waitForIdle()
        expect(store.followUps()).toMatchObject([{ kind: 'too_long' }])
      } finally {
        worker.stop()
        store.close()
      }
    }
    await start()
    expect(reads).toBe(1)
    const earlier = new TinsnipsStore(path)
    earlier.db.exec('DELETE FROM intake_meta')
    earlier.close()
    await start()
    expect(reads).toBe(2)
    await start()
    expect(reads).toBe(2)
  })

  it('sets aside an oversized expanded plan without restarting the first judgment', async () => {
    const packet = makePacket()
    const description = 'Keep the audit log after a retry.'
    const initialSize = measureFirstCheckReviewMaterialChars({ packet, cardDescription: description })
    const root = makeRoot({ tinsnips: { intake: true, review_size_ceiling: initialSize + 100 } })
    const store = new TinsnipsStore(join(root, 'expanded.sqlite'))
    stores.push(store)
    const source: CardSource = new MemoryCardSource('live', [packet])
    source.reviewerInput = async ({ id, key }) => ({ record: { card: { id, key, description } }, deps: {} })
    let judgments = 0
    let secondLooks = 0
    const worker = new IntakeWorker(source, store, {
      root,
      invokeInspector: async () => {
        judgments++
        const draft = makeModelDraft(['AC-01'], 'proof')
        return {
          ...draft,
          findings: [{ ...draft.findings[0]!, state: 'fail', disclosed: 'defect', note: 'Retry throws.' }],
          proposed_action: 'return',
          omitted_criteria_caught: ['OMITTED-01: ' + description],
          omitted_sources: [{
            criterion_id: 'OMITTED-01', location: 'description', quote: description,
            decision_number: null, comment_id: null,
          }],
        }
      },
      invokeSecondLook: async () => { secondLooks++; throw new Error('Unexpected second look') },
    })
    try {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
      expect(judgments).toBe(1)
      expect(secondLooks).toBe(0)
      expect(store.nextHourlySlotAt(1)).not.toBeNull()
      expect(store.intakeVerdict(intakeVersionKey(packet))).toBeNull()
      expect(store.followUps()).toMatchObject([{ kind: 'too_long', reason: TOO_LONG_FOLLOW_UP_REASON }])
    } finally {
      worker.stop()
      await worker.waitForIdle()
    }
  })

  it('(d) sets a card aside with unchanged too_long reason, 0 model calls, and 0 hourly slots when short reading is still over ceiling', async () => {
    const root = makeRoot({ tinsnips: { reviews_per_hour: 1, review_size_ceiling: 10_000 } })
    const store = new TinsnipsStore(join(root, 'still-over.sqlite'))
    stores.push(store)
    const pkt = makePacket({ card_key: 'DEMO-982', packet_version: 'pkt-982-1' })
    const source: CardSource = new MemoryCardSource('live', [pkt])
    source.listMedia = async () => []
    let modelCalls = 0
    source.reviewerInput = async ({ id, key }) => ({
      record: {
        card: { id, key, description: 'Short.' },
        comments: [{ id: 'c1', created_at: '2026-12-27T09:00:00Z', body: 'Submit for Review via Tin Star (mate)\nhttps://github.com/example/app/pull/42' }],
      },
      deps: {
        pullReader: async () => ({
          viewText: 'PR #42',
          checksText: 'pass',
          changedFiles: ['src/target.ts'],
          diffText: 'diff --git a/src/target.ts b/src/target.ts\n+' + 'A'.repeat(15_000),
        }),
      },
    })
    const unexpected = async (): Promise<never> => { modelCalls++; throw new Error('Unexpected model call') }
    const worker = new IntakeWorker(source, store, {
      root,
      invokeInspector: unexpected,
      invokeSecondLook: unexpected,
      invokePlanner: unexpected,
    })
    try {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
      expect(modelCalls).toBe(0)
      expect(store.nextHourlySlotAt(1)).toBeNull()
      expect(store.intakeVerdict(intakeVersionKey(pkt))).toBeNull()
      expect(store.followUps()).toMatchObject([{ card_key: 'DEMO-982', kind: 'too_long', reason: TOO_LONG_FOLLOW_UP_REASON }])
    } finally {
      worker.stop()
      await worker.waitForIdle()
    }
  })
})
