import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runInspectorCli } from '../cli'
import {
  applyOwnerNoteAction,
  buildOwnerNoteCardInput,
  cutCommentText,
  findUnansweredOwnerQuestion,
  ownerFacingNoteText,
  ownerNoteCheckErrors,
  writeOwnerNote,
  type OwnerNoteDraft,
  type OwnerNoteInvoker,
  type OwnerNoteReaderInvoker,
} from '../ownerNote'
import { inspectorVerdictSchema, type InspectorVerdict, type RawWorkCardRecord } from '../types'

function makeVerdict(overrides: Partial<InspectorVerdict> = {}): InspectorVerdict {
  return inspectorVerdictSchema.parse({
    schema: 'tinstar.inspector-verdict.v1',
    card_key: 'DEMO-70',
    review_cycle_id: 'rc-70-1',
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Accept the battery search.',
      unmet_criterion_ids: [],
    },
    proposed_verb: 'Accept Final',
    proposed_next_status: 'Done',
    short_reason: 'The 24 size search finished.',
    exact_consequence: 'Move to Done',
    proof_links: [],
    falsifying_tests: [],
    findings: [{
      criterion_id: 'check-1',
      state: 'pass',
      basis: 'reported',
      verifier: null,
      checked_at: null,
      evidence_ids: [],
      note: 'One run took 70 seconds.',
    }],
    omitted_criteria_caught: [],
    conflicting_comments: [],
    unavailable_sources: [],
    effort_saved_estimate: '~10 min owner verification',
    doubt: false,
    open_question: null,
    exception_record: {
      needed: false,
      key_question: null,
      relevant_evidence: [],
      proposed_next_action: null,
    },
    evidence_request_resolution: null,
    playbook_refs_used: [],
    prompt_injection_detected: false,
    logged_at: '2026-12-22T14:00:00.000Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    ...overrides,
  })
}

const oddCard: RawWorkCardRecord = {
  card: {
    id: 'demo-70',
    key: 'DEMO-70',
    name: 'Find the best battery size',
    owner: 'Rae',
    description: 'One run takes 70 seconds. Finding the best of 24 sizes took 3 hours. Nobody explained why.',
  },
  comments: [
    { id: '1', created_at: '2026-12-20T10:00:00Z', author_id: 'shared-account', body: 'One run finished in 70 seconds.' },
    { id: '2', created_at: '2026-12-21T10:00:00Z', author_id: 'shared-account', body: 'The 24 sizes finished in 3 hours.' },
  ],
}

const unansweredCard: RawWorkCardRecord = {
  card: {
    id: 'demo-71',
    key: 'DEMO-71',
    name: 'Keep export times short',
    owner: 'Rae',
    description: 'Make the nightly export finish quickly.',
  },
  comments: [
    {
      id: '1',
      created_at: '2026-12-18T10:00:00Z',
      author_id: 'shared-account',
      body: 'Owner words: Why is the nightly export still slow?',
    },
    {
      id: '2',
      created_at: '2026-12-19T10:00:00Z',
      author_id: 'shared-account',
      body: 'I will look at the export later.',
    },
    {
      id: '3',
      created_at: '2026-12-20T10:00:00Z',
      author_id: 'shared-account',
      body: 'Rae asks: "Why is the nightly export still slow?"',
    },
  ],
}

function oddDraft(): OwnerNoteDraft {
  return {
    wanted: 'Find the best battery size.',
    works: 'One run finishes in 70 seconds.',
    missing: 'Finding the best of 24 sizes still takes 3 hours. The team has not explained why.',
    question: 'Why do 24 sizes take 3 hours when one run takes 70 seconds?',
    agent_notes: 'Ask the team for the timing gap before any accept.',
    unanswered_owner_question: null,
    odd_numbers: {
      numbers_quoted: '70 seconds, 24 sizes, 3 hours',
      why_they_do_not_fit: '24 times 70 seconds is far less than 3 hours.',
      question_to_the_team: 'Why do 24 sizes take 3 hours when one run takes 70 seconds?',
    },
    ask_in_one_sentence: 'The team should explain why 24 sizes take 3 hours.',
  }
}

function unansweredDraft(): OwnerNoteDraft {
  return {
    wanted: 'Keep export times short.',
    works: 'The nightly export still runs.',
    missing: 'The owner asked why it is still slow. Nobody answered.',
    question: 'Why is the nightly export still slow?',
    agent_notes: 'Return to the team with the owner question first.',
    unanswered_owner_question: {
      exact_words: 'Why is the nightly export still slow?',
      stands_in: 'an earlier owner comment',
    },
    odd_numbers: null,
    ask_in_one_sentence: 'The team should answer why the nightly export is still slow.',
  }
}

const matchingReader: OwnerNoteReaderInvoker = async () => ({
  draft: { asked: 'The team should explain the open point.', same_meaning: true },
  usage: { input_tokens: 4, output_tokens: 6 },
})

describe('owner note', () => {
  it('sends back a card whose 24 runs take 3 hours after one run took 70 seconds', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({
      draft: oddDraft(),
      usage: { input_tokens: 11, output_tokens: 9 },
    })
    const result = await writeOwnerNote(makeVerdict(), oddCard, { invokeNote, invokeReader: matchingReader })
    expect(result.verdict.recommendation.action).toBe('return')
    expect(result.verdict.proposed_verb).toBe('Reject Review')
    expect(result.note.odd_numbers?.numbers_quoted).toContain('70')
    expect(ownerFacingNoteText(result.note)).toMatch(/sent back/i)
    expect(ownerFacingNoteText(result.note)).not.toMatch(/packet|criterion|revision|scope|disposition|verdict/i)
    expect(result.calls).toBe(2)
    expect(result.tokens).toBe(30)
  })

  it('puts an unanswered owner question first and returns the card to the team', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({ draft: unansweredDraft() })
    const verdict = makeVerdict({
      card_key: 'DEMO-71',
      recommendation: {
        action: 'needs_owner',
        destination: null,
        eligible: false,
        blockers: ['Needs a choice'],
        remaining_question: 'Should we accept the slow export?',
        intent: 'Ask the owner.',
        unmet_criterion_ids: [],
      },
      proposed_verb: 'Hold / Needs Owner',
      proposed_next_status: 'Ready for Review (Hold)',
    })
    const result = await writeOwnerNote(verdict, unansweredCard, { invokeNote, invokeReader: matchingReader })
    expect(result.note.unanswered_owner_question?.exact_words).toBe('Why is the nightly export still slow?')
    expect(result.note.question).toBe('Why is the nightly export still slow?')
    expect(result.verdict.recommendation.action).toBe('return')
    expect(ownerFacingNoteText(result.note)).toMatch(/sent back/i)
  })

  it('does not treat a promise as an answer, and a later real answer clears the question', () => {
    const card = buildOwnerNoteCardInput(unansweredCard)
    expect(findUnansweredOwnerQuestion(card, unansweredCard.comments ?? [])?.exact_words)
      .toBe('Why is the nightly export still slow?')
    const answered = {
      ...unansweredCard,
      comments: [
        ...(unansweredCard.comments ?? []),
        {
          id: '4',
          created_at: '2026-12-21T10:00:00Z',
          author_id: 'shared-account',
          body: 'The nightly export is still slow because the old index is rebuilt every night.',
        },
      ],
    }
    expect(findUnansweredOwnerQuestion(buildOwnerNoteCardInput(answered), answered.comments ?? [])).toBeNull()
  })

  it('counts a relayed owner quote and ignores a shared author id as owner proof', () => {
    const relayed: RawWorkCardRecord = {
      card: { id: 'demo-72', key: 'DEMO-72', name: 'Quote the owner', owner: 'Rae', description: 'Ship the small fix.' },
      comments: [{
        id: '1',
        created_at: '2026-12-20T10:00:00Z',
        author_id: 'shared-account',
        body: 'owner, verbatim: "Why did the small fix miss the night run?"',
      }],
    }
    const found = findUnansweredOwnerQuestion(buildOwnerNoteCardInput(relayed), relayed.comments ?? [])
    expect(found?.exact_words).toContain('Why did the small fix miss the night run?')
    const unlabeled: RawWorkCardRecord = {
      ...relayed,
      comments: [{
        id: '1',
        created_at: '2026-12-20T10:00:00Z',
        author_id: 'shared-account',
        body: 'The night run is ready.',
      }],
    }
    expect(findUnansweredOwnerQuestion(buildOwnerNoteCardInput(unlabeled), unlabeled.comments ?? [])).toBeNull()
  })

  it('cuts long comments, keeps every comment, and reports how many were cut', () => {
    const long = 'word '.repeat(800)
    const record: RawWorkCardRecord = {
      card: { id: 'demo-73', key: 'DEMO-73', name: 'Long notes', description: 'Keep every note.' },
      comments: [
        { id: '1', created_at: '2026-12-20T10:00:00Z', body: long },
        { id: '2', created_at: '2026-12-20T11:00:00Z', body: 'Short note.' },
      ],
    }
    const input = buildOwnerNoteCardInput(record)
    expect(input.comments).toHaveLength(2)
    expect(input.commentsCut).toBe(1)
    expect(input.comments[0]?.cut).toBe(true)
    expect(input.comments[1]?.text).toBe('Short note.')
    expect(cutCommentText(long).cut).toBe(true)
  })

  it('rejects forbidden words, invented numbers, missing quotes, extra questions, and long notes', () => {
    const card = buildOwnerNoteCardInput(oddCard)
    const judgment = {
      action: 'accept' as const,
      findings: makeVerdict().findings,
      next_step: 'Accept Final',
      short_reason: 'The 24 size search finished.',
      open_question: null,
    }
    const base = {
      wanted: 'Find the best battery size.',
      works: 'One run finishes in 70 seconds.',
      missing: 'The 24 sizes took 3 hours.',
      question: 'Why did this take 3 hours?',
      unanswered_owner_question: null,
      odd_numbers: null,
    }
    expect(ownerNoteCheckErrors({ ...base, missing: 'The packet is ready.' }, card, judgment).length).toBeGreaterThan(0)
    expect(ownerNoteCheckErrors({ ...base, works: 'One run finishes in 12 seconds.' }, card, judgment).some(e => e.includes('12'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      unanswered_owner_question: { exact_words: 'Why is the sky green?', stands_in: 'description' },
    }, card, judgment).some(e => e.includes('exact words'))).toBe(true)
    expect(ownerNoteCheckErrors({ ...base, missing: 'Why this? Why that?' }, card, judgment).some(e => e.includes('question mark'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      wanted: Array.from({ length: 100 }, () => 'word').join(' '),
    }, card, judgment).some(e => e.includes('words'))).toBe(true)
  })

  it('rewrites once when the fresh reader disagrees, then marks reader_failed if it still disagrees', async () => {
    let writes = 0
    const invokeNote: OwnerNoteInvoker = async () => {
      writes++
      return { draft: oddDraft() }
    }
    let reads = 0
    const invokeReader: OwnerNoteReaderInvoker = async () => {
      reads++
      return { draft: { asked: 'The owner should accept the card.', same_meaning: false } }
    }
    const result = await writeOwnerNote(makeVerdict(), oddCard, { invokeNote, invokeReader })
    expect(writes).toBe(2)
    expect(reads).toBe(2)
    expect(result.note.reader_failed).toBe(true)
    expect(result.verdict.recommendation.action).toBe('return')
  })

  it('never turns a return or gathering result into accept', () => {
    const note = {
      wanted: 'Find the best battery size.',
      works: 'One run finishes in 70 seconds.',
      missing: 'The 24 sizes took 3 hours.',
      question: null,
      agent_notes: '',
      unanswered_owner_question: null,
      odd_numbers: null,
      ask_in_one_sentence: 'nothing',
      reader_failed: false,
      comments_cut: 0,
    }
    const returned = applyOwnerNoteAction(makeVerdict({
      recommendation: {
        action: 'return',
        destination: 'Queued',
        eligible: false,
        blockers: ['Gap'],
        remaining_question: null,
        intent: 'Return the card.',
        unmet_criterion_ids: [],
      },
      proposed_verb: 'Reject Review',
      proposed_next_status: 'Queued',
    }), note)
    expect(returned.recommendation.action).toBe('return')
    const gathering = applyOwnerNoteAction(makeVerdict({
      recommendation: {
        action: 'gathering',
        destination: null,
        eligible: false,
        blockers: ['Need proof'],
        remaining_question: 'Where is the timing log?',
        intent: 'Need the timing log.',
        unmet_criterion_ids: [],
      },
      proposed_verb: 'Gather Evidence',
      proposed_next_status: 'Ready for Review (Open)',
    }), {
      ...note,
      odd_numbers: {
        numbers_quoted: '70 24 3',
        why_they_do_not_fit: 'They do not fit.',
        question_to_the_team: 'Why?',
      },
    })
    expect(gathering.recommendation.action).toBe('gathering')
  })

  it('adds notes to saved results one card at a time and prints calls, seconds and tokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-cli-'))
    try {
      const queue = join(dir, 'queue')
      const { mkdirSync } = await import('node:fs')
      mkdirSync(queue)
      writeFileSync(join(queue, 'DEMO-70.json'), JSON.stringify(oddCard))
      const log = join(dir, 'results.jsonl')
      writeFileSync(log, JSON.stringify({
        logged_at: '2026-12-22T14:00:00.000Z',
        card_key: 'DEMO-70',
        review_cycle_id: 'rc-70-1',
        build_revision: 'rev-demo',
        proposed_verb: 'Accept Final',
        proposed_next_status: 'Done',
        batch_eligible: true,
        owner_acted_at: null,
        verdict: makeVerdict(),
      }) + '\n')
      const out = join(dir, 'noted.jsonl')
      let printed = ''
      await runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70', '--out', out],
        text => { printed += text },
        {
          invokeNote: async () => ({ draft: oddDraft(), usage: { input_tokens: 3, output_tokens: 5 } }),
          invokeReader: matchingReader,
        },
      )
      expect(printed).toMatch(/DEMO-70 calls=\d+ seconds=[\d.]+ tokens=\d+/)
      const saved = JSON.parse(readFileSync(out, 'utf8').trim()) as { verdict: InspectorVerdict }
      expect(saved.verdict.owner_note?.works).toContain('70 seconds')
      expect(saved.verdict.short_reason).toBe('The 24 size search finished.')
      expect(saved.verdict.recommendation.action).toBe('return')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
