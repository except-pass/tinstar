import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runInspectorCli } from '../cli'
import {
  applyOwnerNoteAction,
  buildOwnerNoteCardInput,
  buildOwnerNoteReaderPrompt,
  cutCommentText,
  ownerFacingNoteText,
  ownerFacingRecommendationText,
  ownerNoteCheckErrors,
  writeOwnerNote,
  type OwnerNoteDraft,
  type OwnerNoteInvoker,
  type OwnerNoteReaderInvoker,
} from '../ownerNote'
import { inspectorVerdictSchema, type InspectorVerdict, type OwnerNote, type RawWorkCardRecord } from '../types'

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
  ],
}

const finishedCard: RawWorkCardRecord = {
  card: {
    id: 'demo-75',
    key: 'DEMO-75',
    name: 'Finish the night export',
    owner: 'Rae',
    description: 'The nightly export now finishes in 4 minutes. The proof run is attached.',
  },
  comments: [
    { id: '1', created_at: '2026-12-20T10:00:00Z', body: 'The proof run finished in 4 minutes.' },
  ],
}

const blockerCard: RawWorkCardRecord = {
  card: {
    id: 'demo-76',
    key: 'DEMO-76',
    name: 'Keep the night backup short',
    owner: 'Rae',
    description: 'The night backup now finishes. An open blocker is a full spare disk. Nobody uses that spare disk yet.',
  },
  comments: [
    { id: '1', created_at: '2026-12-20T10:00:00Z', body: 'The night backup finished. The blocker is still open.' },
  ],
}

function sendBackDraft(overrides: Partial<OwnerNoteDraft> = {}): OwnerNoteDraft {
  return {
    what_this_is: 'Picking a battery size should stay quick.',
    works: 'One run finishes in 70 seconds.',
    missing: 'Finding the best of 24 sizes still takes 3 hours. The team has not explained why.',
    question: null,
    blocker: null,
    owner_decision: null,
    agent_notes: 'Ask the team for the timing gap before any accept.',
    unanswered_owner_question: null,
    odd_numbers: {
      numbers_quoted: '70 seconds, 24 sizes, 3 hours',
      why_they_do_not_fit: '24 times 70 seconds is about half an hour, not 3 hours.',
      question_to_the_team: 'Why do 24 sizes take 3 hours when one run takes 70 seconds?',
    },
    team_question: 'Why do 24 sizes take 3 hours when one run takes 70 seconds?',
    ask_in_one_sentence: 'nothing',
    ...overrides,
  }
}

function unansweredDraft(): OwnerNoteDraft {
  return {
    what_this_is: 'The nightly export should finish quickly.',
    works: 'The nightly export still runs.',
    missing: 'The owner asked why it is still slow. Nobody answered.',
    question: null,
    blocker: null,
    owner_decision: null,
    agent_notes: 'Return to the team with the owner question first.',
    unanswered_owner_question: {
      exact_words: 'Why is the nightly export still slow?',
      stands_in: 'an earlier owner comment',
    },
    odd_numbers: null,
    team_question: 'Why is the nightly export still slow?',
    ask_in_one_sentence: 'nothing',
  }
}

function finishedDraft(): OwnerNoteDraft {
  return {
    what_this_is: 'The nightly export should finish in a few minutes.',
    works: 'The proof run finished in 4 minutes.',
    missing: 'Nothing is missing.',
    question: null,
    blocker: null,
    owner_decision: {
      question: 'Should we accept the finished night export?',
      on_yes: 'The card moves to done.',
      on_no: 'The card stays open.',
      recommendation: 'Accept it. The proof run finished in 4 minutes.',
    },
    agent_notes: '',
    unanswered_owner_question: null,
    odd_numbers: null,
    team_question: null,
    ask_in_one_sentence: 'The owner is asked to accept the finished export.',
  }
}

function blockerDraft(): OwnerNoteDraft {
  return {
    what_this_is: 'The night backup should finish without filling the spare disk.',
    works: 'The night backup finished.',
    missing: 'The spare-disk check is still missing.',
    question: null,
    blocker: 'The spare disk is full. Nobody uses that spare disk yet, so nobody was hit. Approving this card would not empty the disk.',
    owner_decision: null,
    agent_notes: '',
    unanswered_owner_question: null,
    odd_numbers: null,
    team_question: 'Please add the missing spare-disk check and say what changed.',
    ask_in_one_sentence: 'nothing',
  }
}

function sampleNote(overrides: Partial<OwnerNote> = {}): OwnerNote {
  return {
    what_this_is: 'Picking a battery size should stay quick.',
    works: 'One run finishes in 70 seconds.',
    missing: 'Finding the best of 24 sizes still takes 3 hours. The team has not explained why. Nothing to decide. The team has the card.',
    question: null,
    blocker: null,
    owner_decision: null,
    agent_notes: '',
    unanswered_owner_question: null,
    odd_numbers: sendBackDraft().odd_numbers,
    team_question: sendBackDraft().team_question,
    ask_in_one_sentence: 'nothing',
    reader_failed: false,
    comments_cut: 0,
    ...overrides,
  }
}

const matchingReader: OwnerNoteReaderInvoker = async ({ prompt }) => {
  const hasDecision = /"owner_decision":\s*\{/.test(prompt)
  return {
    draft: hasDecision
      ? {
          what_this_is: 'The nightly export.',
          asked_of_owner: 'Should we accept the finished night export?',
          on_yes: 'The card moves to done.',
        }
      : { what_this_is: 'The work on the card.', asked_of_owner: 'nothing', on_yes: 'nothing' },
    usage: { input_tokens: 4, output_tokens: 6 },
  }
}

describe('owner note', () => {
  it('sends back a card whose 24 runs take 3 hours after one run took 70 seconds', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({
      draft: sendBackDraft(),
      usage: { input_tokens: 11, output_tokens: 9 },
    })
    const result = await writeOwnerNote(makeVerdict(), oddCard, { invokeNote, invokeReader: matchingReader })
    expect(result.verdict.recommendation.action).toBe('return')
    expect(result.verdict.proposed_verb).toBe('Reject Review')
    expect(result.note?.odd_numbers?.numbers_quoted).toContain('70')
    expect(result.note?.question).toBeNull()
    expect(result.note?.owner_decision).toBeNull()
    expect(result.note?.team_question).toMatch(/3 hours/)
    expect(result.verdict.recommendation.remaining_question).toBe(result.note?.team_question)
    expect(ownerFacingNoteText(result.note!)).toMatch(/nothing to decide/i)
    expect(ownerFacingNoteText(result.note!)).not.toMatch(/\?/)
    expect(ownerFacingNoteText(result.note!)).not.toMatch(/packet|criterion|revision|scope|disposition|verdict/i)
    expect(result.calls).toBe(2)
    expect(result.tokens).toBe(30)
  })

  it('keeps the owner question off the owner text and returns the card to the team', async () => {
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
    expect(result.note?.unanswered_owner_question?.exact_words).toBe('Why is the nightly export still slow?')
    expect(result.note?.question).toBeNull()
    expect(result.note?.team_question).toBe('Why is the nightly export still slow?')
    expect(result.verdict.recommendation.action).toBe('return')
    expect(ownerFacingNoteText(result.note!)).not.toContain('Why is the nightly export still slow?')
    expect(ownerFacingNoteText(result.note!)).toMatch(/nothing to decide/i)
  })

  it('drops an unanswered owner question whose exact words are not in the card, then asks for a rewrite', async () => {
    let writes = 0
    const invokeNote: OwnerNoteInvoker = async ({ prompt }) => {
      writes++
      if (writes === 1) {
        return {
          draft: {
            ...unansweredDraft(),
            unanswered_owner_question: { exact_words: 'Why is the sky green?', stands_in: 'description' },
          },
        }
      }
      expect(prompt).toMatch(/exact words were not in the card text/)
      return { draft: unansweredDraft() }
    }
    const result = await writeOwnerNote(makeVerdict({ card_key: 'DEMO-71' }), unansweredCard, {
      invokeNote,
      invokeReader: matchingReader,
    })
    expect(writes).toBe(2)
    expect(result.note?.unanswered_owner_question?.exact_words).toBe('Why is the nightly export still slow?')
  })

  it('does not invent an unanswered owner question from headings or shell text', async () => {
    const noisy: RawWorkCardRecord = {
      card: {
        id: 'demo-74',
        key: 'DEMO-74',
        name: 'Ship the small fix',
        description: 'Why it matters: keep the night run short.',
      },
      comments: [{
        id: '1',
        created_at: '2026-12-20T10:00:00Z',
        body: 'Question for the review: did the night run pass?',
      }],
    }
    const invokeNote: OwnerNoteInvoker = async () => ({
      draft: {
        what_this_is: 'The night run should stay short.',
        works: 'The small fix is in.',
        missing: 'The night-run time is still unproven.',
        question: null,
        blocker: null,
        owner_decision: null,
        agent_notes: '',
        unanswered_owner_question: null,
        odd_numbers: null,
        team_question: 'Please show the night-run time.',
        ask_in_one_sentence: 'nothing',
      },
    })
    const result = await writeOwnerNote(makeVerdict({
      card_key: 'DEMO-74',
      recommendation: {
        action: 'gathering',
        destination: null,
        eligible: false,
        blockers: ['Need proof'],
        remaining_question: 'Can the team show the night-run time?',
        intent: 'Need the night-run time.',
        unmet_criterion_ids: [],
      },
      proposed_verb: 'Gather Evidence',
      proposed_next_status: 'Ready for Review (Open)',
    }), noisy, { invokeNote, invokeReader: matchingReader })
    expect(result.note?.unanswered_owner_question).toBeNull()
    expect(result.verdict.recommendation.action).toBe('return')
    expect(ownerFacingNoteText(result.note!)).toMatch(/nothing to decide/i)
  })

  it('keeps accept only when a real owner decision is filled', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({ draft: finishedDraft() })
    const result = await writeOwnerNote(makeVerdict({
      card_key: 'DEMO-75',
      short_reason: 'The proof run finished in 4 minutes.',
      findings: [{
        criterion_id: 'check-1',
        state: 'pass',
        basis: 'reported',
        verifier: null,
        checked_at: null,
        evidence_ids: [],
        note: 'The proof run finished in 4 minutes.',
      }],
    }), finishedCard, { invokeNote, invokeReader: matchingReader })
    expect(result.verdict.recommendation.action).toBe('accept')
    expect(result.note?.owner_decision?.question).toBe('Should we accept the finished night export?')
    expect(ownerFacingNoteText(result.note!)).toMatch(/Should we accept the finished night export\?/)
    expect(ownerFacingNoteText(result.note!)).toMatch(/The card moves to done/)
  })

  it('turns an accept into a return when the shown question is a work order', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({
      draft: {
        ...finishedDraft(),
        owner_decision: {
          question: 'Open the follow-up card and verify the proof?',
          on_yes: 'The team opens the card.',
          on_no: 'The card stays open.',
          recommendation: 'Do not ask the owner to open cards.',
        },
      },
    })
    const result = await writeOwnerNote(makeVerdict({ card_key: 'DEMO-75' }), finishedCard, {
      invokeNote,
      invokeReader: matchingReader,
    })
    expect(result.verdict.recommendation.action).toBe('return')
    expect(result.note?.owner_decision).toBeNull()
    expect(ownerFacingNoteText(result.note!)).toMatch(/nothing to decide/i)
  })

  it('requires a blocker sentence when the card names an open blocker', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({ draft: blockerDraft() })
    const result = await writeOwnerNote(makeVerdict({
      card_key: 'DEMO-76',
      short_reason: 'The night backup finished.',
      findings: [{
        criterion_id: 'check-1',
        state: 'fail',
        basis: 'reported',
        verifier: null,
        checked_at: null,
        evidence_ids: [],
        note: 'An open blocker is still named.',
      }],
    }), blockerCard, { invokeNote, invokeReader: matchingReader })
    expect(result.note?.blocker).toMatch(/nobody was hit/i)
    expect(result.verdict.recommendation.action).toBe('return')
    expect(ownerFacingNoteText(result.note!)).toMatch(/Approving this card would not empty the disk/)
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
      what_this_is: 'Picking a battery size should stay quick.',
      works: 'One run finishes in 70 seconds.',
      missing: 'The 24 sizes took 3 hours. Nothing to decide. The team has the card.',
      question: null,
      blocker: null,
      owner_decision: null,
      unanswered_owner_question: null,
      odd_numbers: null,
      team_question: null,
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
      what_this_is: Array.from({ length: 100 }, () => 'word').join(' '),
    }, card, judgment).some(e => e.includes('words'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      blocker: Array.from({ length: 50 }, () => 'word').join(' '),
    }, card, judgment).some(e => e.includes('blocker'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      owner_decision: {
        question: 'Should we accept this?',
        on_yes: Array.from({ length: 21 }, () => 'word').join(' '),
        on_no: 'The card stays open.',
        recommendation: 'Accept it.',
      },
    }, card, judgment).some(e => e.includes('on_yes'))).toBe(true)
    const blockerCardInput = buildOwnerNoteCardInput(blockerCard)
    expect(ownerNoteCheckErrors(base, blockerCardInput, judgment).some(e => e.includes('blocker'))).toBe(true)
  })

  it('gives the fresh reader only the shown fields, rewrites once, then marks reader_failed and keeps the old text', async () => {
    let writes = 0
    const invokeNote: OwnerNoteInvoker = async () => {
      writes++
      return { draft: sendBackDraft() }
    }
    const prompts: string[] = []
    const invokeReader: OwnerNoteReaderInvoker = async ({ prompt }) => {
      prompts.push(prompt)
      return { draft: { what_this_is: '', asked_of_owner: 'The owner should accept the card.', on_yes: 'Done.' } }
    }
    const verdict = makeVerdict()
    const result = await writeOwnerNote(verdict, oddCard, { invokeNote, invokeReader })
    expect(writes).toBe(2)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toBe(buildOwnerNoteReaderPrompt(sampleNote({ reader_failed: true })))
    expect(prompts[0]).toMatch(/what_this_is/)
    expect(prompts[0]).not.toMatch(/ask_in_one_sentence/)
    expect(result.note).toBeNull()
    expect(result.verdict.owner_note).toBeUndefined()
    expect(result.verdict.owner_note_reader_failed).toBe(true)
    expect(result.verdict.short_reason).toBe(verdict.short_reason)
    expect(result.verdict.recommendation.action).toBe('accept')
    expect(ownerFacingRecommendationText(result.verdict)).toBe(verdict.short_reason)
  })

  it('reads the rewritten note again after a failed code check', async () => {
    let writes = 0
    let reads = 0
    const invokeNote: OwnerNoteInvoker = async () => {
      writes++
      if (writes === 1) {
        return { draft: { ...sendBackDraft(), missing: 'The packet is ready.' } }
      }
      return { draft: sendBackDraft() }
    }
    const invokeReader: OwnerNoteReaderInvoker = async args => {
      reads++
      return matchingReader(args)
    }
    const result = await writeOwnerNote(makeVerdict(), oddCard, { invokeNote, invokeReader })
    expect(writes).toBe(2)
    expect(reads).toBe(2)
    expect(result.note?.missing).toMatch(/nothing to decide/i)
  })

  it('never turns a return or gathering result into accept', () => {
    const note = sampleNote({ odd_numbers: null, team_question: null })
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
    expect(gathering.recommendation.action).toBe('return')
    const acceptWithoutDecision = applyOwnerNoteAction(makeVerdict(), note)
    expect(acceptWithoutDecision.recommendation.action).toBe('return')
  })

  it('adds notes to saved results one card at a time, continues after a failure, and writes each result at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-cli-'))
    try {
      const queue = join(dir, 'queue')
      mkdirSync(queue)
      writeFileSync(join(queue, 'DEMO-70.json'), JSON.stringify(oddCard))
      writeFileSync(join(queue, 'DEMO-71.json'), JSON.stringify(unansweredCard))
      const log = join(dir, 'results.jsonl')
      const line = (key: string, verdict: InspectorVerdict) => JSON.stringify({
        logged_at: '2026-12-22T14:00:00.000Z',
        card_key: key,
        review_cycle_id: 'rc-70-1',
        build_revision: 'rev-demo',
        proposed_verb: verdict.proposed_verb,
        proposed_next_status: verdict.proposed_next_status,
        batch_eligible: verdict.recommendation.eligible,
        owner_acted_at: null,
        verdict,
      })
      writeFileSync(log, `${line('DEMO-70', makeVerdict())}\n${line('DEMO-71', makeVerdict({ card_key: 'DEMO-71' }))}\n`)
      const out = join(dir, 'noted.jsonl')
      let printed = ''
      await runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70,DEMO-71', '--out', out],
        text => { printed += text },
        {
          invokeNote: async ({ prompt }) => {
            if (prompt.includes('"card_key": "DEMO-70"')) {
              throw new Error('note failed for DEMO-70')
            }
            return { draft: unansweredDraft(), usage: { input_tokens: 3, output_tokens: 5 } }
          },
          invokeReader: matchingReader,
        },
      )
      expect(printed).toMatch(/DEMO-70 failed/)
      expect(printed).toMatch(/DEMO-71 calls=\d+ seconds=[\d.]+ tokens=\d+/)
      const saved = readFileSync(out, 'utf8').trim().split('\n').map(row => JSON.parse(row) as { card_key: string; verdict: InspectorVerdict })
      expect(saved).toHaveLength(2)
      expect(saved[0]?.verdict.short_reason).toBe('The 24 size search finished.')
      expect(saved[1]?.verdict.owner_note?.team_question).toBe('Why is the nightly export still slow?')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
