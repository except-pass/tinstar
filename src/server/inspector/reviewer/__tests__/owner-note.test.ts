import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runInspectorCli } from '../cli'
import * as runner from '../runner'
import { reconstructReviewEpisodes } from '../history'
import {
  ACCEPT_THIS_QUESTION,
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
import { buildPacketFromEpisode } from '../replay'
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
    asked_for: 'Picking a battery size should stay quick.',
    got: 'One run finishes in 70 seconds.',
    not_perfect: 'Finding the best of 24 sizes still takes 3 hours.',
    question: null,
    more: '24 times 70 seconds is about half an hour, not 3 hours.',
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
    asked_for: 'The nightly export should finish quickly.',
    got: 'The nightly export still runs.',
    not_perfect: 'Nobody answered why it is still slow.',
    question: null,
    more: null,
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
    asked_for: 'The nightly export should finish in a few minutes.',
    got: 'The proof run finished in 4 minutes.',
    not_perfect: null,
    question: ACCEPT_THIS_QUESTION,
    more: 'The proof run finished in 4 minutes. On yes the card is done. On no it stays open.',
    blocker: null,
    owner_decision: null,
    agent_notes: '',
    unanswered_owner_question: null,
    odd_numbers: null,
    team_question: null,
    ask_in_one_sentence: 'The owner is asked to accept this.',
  }
}

function blockerDraft(): OwnerNoteDraft {
  return {
    asked_for: 'The night backup should finish without filling the spare disk.',
    got: 'The night backup finished.',
    not_perfect: 'The spare-disk check is still missing.',
    question: null,
    more: 'The spare disk is full. Nobody uses that spare disk yet, so nobody was hit. Approving this card would not empty the disk. The blocker stays open.',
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
    asked_for: 'Picking a battery size should stay quick.',
    got: 'One run finishes in 70 seconds.',
    not_perfect: 'Finding the best of 24 sizes still takes 3 hours.',
    question: null,
    more: '24 times 70 seconds is about half an hour, not 3 hours.',
    blocker: null,
    owner_decision: null,
    agent_notes: '',
    unanswered_owner_question: null,
    odd_numbers: sendBackDraft().odd_numbers,
    team_question: sendBackDraft().team_question,
    ask_in_one_sentence: 'nothing',
    reader_failed: false,
    reader_answer: null,
    comments_cut: 0,
    ...overrides,
  }
}

const matchingReader: OwnerNoteReaderInvoker = async ({ prompt }) => {
  const asked = /"question":\s*"[^"]+\?"/.test(prompt)
  return {
    draft: asked
      ? {
          asked_for: 'The nightly export should finish in a few minutes.',
          asked_of_owner: ACCEPT_THIS_QUESTION,
          on_yes: 'The card is done.',
          owner_is_asked: true,
        }
      : {
          asked_for: 'The work on the card.',
          asked_of_owner: 'Nothing is asked of the owner; the team still has the card.',
          on_yes: 'Approval would leave the gaps open.',
          owner_is_asked: false,
        },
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
    expect(ownerFacingNoteText(result.note!)).toMatch(/You asked for:/)
    expect(ownerFacingNoteText(result.note!)).toMatch(/You got:/)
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
      short_reason: 'Nobody answered why the nightly export is still slow.',
      open_question: 'Should we accept the slow export?',
      findings: [{
        criterion_id: 'check-1',
        state: 'unknown',
        basis: 'reported',
        verifier: null,
        checked_at: null,
        evidence_ids: [],
        remaining_gap: 'Nobody answered why the nightly export is still slow.',
        note: 'Nobody answered why the nightly export is still slow.',
      }],
    })
    const result = await writeOwnerNote(verdict, unansweredCard, { invokeNote, invokeReader: matchingReader })
    expect(result.note?.unanswered_owner_question?.exact_words).toBe('Why is the nightly export still slow?')
    expect(result.note?.question).toBeNull()
    expect(result.note?.team_question).toBe('Why is the nightly export still slow?')
    expect(result.verdict.recommendation.action).toBe('needs_owner')
    expect(result.verdict.proposed_verb).toBe('Hold / Needs Owner')
    expect(result.verdict.recommendation.remaining_question).toBe('Should we accept the slow export?')
    expect(ownerFacingNoteText(result.note!)).not.toContain('Why is the nightly export still slow?')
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
        asked_for: 'The night run should stay short.',
        got: 'The small fix is in.',
        not_perfect: 'The night-run time is still unproven.',
        question: null,
        more: null,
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
      short_reason: 'Need the night-run time.',
      open_question: 'Can the team show the night-run time?',
      findings: [{
        criterion_id: 'check-1',
        state: 'unknown',
        basis: 'reported',
        verifier: null,
        checked_at: null,
        evidence_ids: [],
        remaining_gap: 'Need the night-run time.',
        note: 'Need the night-run time.',
      }],
    }), noisy, { invokeNote, invokeReader: matchingReader })
    expect(result.note?.unanswered_owner_question).toBeNull()
    expect(result.verdict.recommendation.action).toBe('gathering')
    expect(result.note?.question).toBeNull()
  })

  it('keeps accept on a finished proven card with Accept this?', async () => {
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
    expect(result.note?.question).toBe(ACCEPT_THIS_QUESTION)
    expect(result.note?.owner_decision).toBeNull()
    expect(ownerFacingNoteText(result.note!)).toMatch(/You asked for:/)
    expect(ownerFacingNoteText(result.note!)).toMatch(/Accept this\?/)
  })

  it('asks Accept this? on a proven card even when the model wrote a work-order question', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({
      draft: {
        ...finishedDraft(),
        question: 'Open the follow-up card and verify the proof?',
        owner_decision: {
          question: 'Open the follow-up card and verify the proof?',
          on_yes: 'The team opens the card.',
          on_no: 'The card stays open.',
          recommendation: 'Do not ask the owner to open cards.',
        },
      },
    })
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
    }), finishedCard, {
      invokeNote,
      invokeReader: matchingReader,
    })
    expect(result.verdict.recommendation.action).toBe('accept')
    expect(result.note?.owner_decision).toBeNull()
    expect(result.note?.question).toBe(ACCEPT_THIS_QUESTION)
  })

  it('requires a blocker sentence in more when the card names an open blocker', async () => {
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
        remaining_gap: 'The spare-disk check is still missing.',
        note: 'The spare-disk check is still missing.',
      }],
      recommendation: {
        action: 'return',
        destination: 'Queued',
        eligible: false,
        blockers: ['Open blocker'],
        remaining_question: null,
        intent: 'Return the card.',
        unmet_criterion_ids: [],
      },
      proposed_verb: 'Reject Review',
      proposed_next_status: 'Queued',
    }), blockerCard, { invokeNote, invokeReader: matchingReader })
    expect(result.note?.more).toMatch(/blocker/i)
    expect(result.verdict.recommendation.action).toBe('return')
    expect(result.note?.question).toBeNull()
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
      action: 'return' as const,
      findings: makeVerdict().findings,
      next_step: 'Reject Review',
      short_reason: 'The 24 size search finished.',
      open_question: null,
    }
    const base = {
      asked_for: 'Picking a battery size should stay quick.',
      got: 'One run finishes in 70 seconds.',
      not_perfect: 'The 24 sizes took 3 hours.',
      question: null,
      more: null,
      blocker: null,
      owner_decision: null,
      unanswered_owner_question: null,
      odd_numbers: null,
      team_question: 'Why did this take 3 hours?',
    }
    expect(ownerNoteCheckErrors({ ...base, got: 'The packet is ready.' }, card, judgment).length).toBeGreaterThan(0)
    expect(ownerNoteCheckErrors({ ...base, got: 'One run finishes in 12 seconds.' }, card, judgment).some(e => e.includes('12'))).toBe(true)
    expect(ownerNoteCheckErrors({ ...base, got: 'One run finishes in 7 seconds.' }, card, judgment).some(e => e.includes('7'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      odd_numbers: {
        numbers_quoted: '4 sizes',
        why_they_do_not_fit: 'They do not fit.',
        question_to_the_team: 'Why?',
      },
    }, card, judgment).some(e => e.includes('4'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      unanswered_owner_question: { exact_words: 'Why is the sky green?', stands_in: 'description' },
    }, card, judgment).some(e => e.includes('exact words'))).toBe(true)
    expect(ownerNoteCheckErrors({ ...base, not_perfect: 'Why this? Why that?' }, card, judgment).some(e => e.includes('question mark'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      asked_for: Array.from({ length: 41 }, () => 'word').join(' '),
    }, card, judgment).some(e => e.includes('words'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      more: Array.from({ length: 121 }, () => 'word').join(' '),
    }, card, judgment).some(e => e.includes('more'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      not_perfect: 'Some checks still need proof.',
    }, card, judgment).some(e => e.includes('not_perfect'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      not_perfect: 'Three checks still need proof.',
    }, card, judgment).some(e => e.includes('not_perfect'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      not_perfect: 'The 24 sizes took 3 hours.',
    }, card, judgment).some(e => e.includes('not_perfect'))).toBe(false)
    expect(ownerNoteCheckErrors({
      ...base,
      not_perfect: null,
    }, card, judgment).some(e => e.includes('unresolved gap'))).toBe(true)
    expect(ownerNoteCheckErrors({
      ...base,
      not_perfect: 'Finding the best of 24 sizes still takes 3 hours.',
    }, card, {
      ...judgment,
      action: 'gathering',
      short_reason: 'Need the timing log.',
      open_question: 'Need the timing log?',
      findings: [{
        criterion_id: 'AC-01',
        state: 'unknown',
        basis: 'reported',
        verifier: null,
        checked_at: null,
        evidence_ids: [],
        remaining_gap: 'Need the timing log',
        note: 'Need the timing log.',
      }],
    }).some(e => e.includes('actual outstanding issue'))).toBe(true)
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
      return { draft: { asked_for: '', asked_of_owner: 'The owner should accept the card.', on_yes: 'Done.', owner_is_asked: true } }
    }
    const verdict = makeVerdict()
    const result = await writeOwnerNote(verdict, oddCard, { invokeNote, invokeReader })
    expect(writes).toBe(2)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toBe(buildOwnerNoteReaderPrompt(sampleNote({ reader_failed: true })))
    expect(prompts[0]).toMatch(/asked_for/)
    expect(prompts[0]).not.toMatch(/ask_in_one_sentence/)
    expect(result.note?.reader_failed).toBe(true)
    expect(result.note?.team_question).toMatch(/3 hours/)
    expect(result.note?.agent_notes).toMatch(/timing gap/)
    expect(result.note?.reader_answer?.asked_of_owner).toMatch(/accept the card/)
    expect(result.verdict.owner_note?.reader_failed).toBe(true)
    expect(result.verdict.owner_note?.team_question).toBe(result.note?.team_question)
    expect(result.verdict.owner_note_reader_failed).toBe(true)
    expect(result.verdict.short_reason).toBe(verdict.short_reason)
    expect(result.verdict.recommendation.action).toBe('accept')
    expect(ownerFacingRecommendationText(result.verdict)).toBe(verdict.short_reason)
    expect(ownerFacingNoteText(result.note!)).not.toMatch(/accept the card/)
  })

  it('keeps a send-back note when the reader says nothing is asked in a longer sentence', async () => {
    const invokeNote: OwnerNoteInvoker = async () => ({ draft: sendBackDraft() })
    const invokeReader: OwnerNoteReaderInvoker = async () => ({
      draft: {
        asked_for: 'Picking a battery size should stay quick.',
        asked_of_owner: 'Nothing is asked of the owner.',
        on_yes: 'Approval would leave the gaps open.',
        owner_is_asked: false,
      },
    })
    const result = await writeOwnerNote(makeVerdict(), oddCard, { invokeNote, invokeReader })
    expect(result.note?.reader_failed).toBe(false)
    expect(result.verdict.recommendation.action).toBe('return')
    expect(result.note?.question).toBeNull()
  })

  it('reads the rewritten note again after a failed code check', async () => {
    let writes = 0
    let reads = 0
    const invokeNote: OwnerNoteInvoker = async () => {
      writes++
      if (writes === 1) {
        return { draft: { ...sendBackDraft(), got: 'The packet is ready.' } }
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
    expect(result.note?.got).toMatch(/70 seconds/)
  })

  it('never turns a return or gathering result into accept', () => {
    const note = sampleNote({ odd_numbers: null, team_question: null, question: ACCEPT_THIS_QUESTION })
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
      question: null,
      odd_numbers: {
        numbers_quoted: '70 24 3',
        why_they_do_not_fit: 'They do not fit.',
        question_to_the_team: 'Why?',
      },
    })
    expect(gathering.recommendation.action).toBe('return')
    expect(gathering.exact_consequence).toMatch(/returns to Queued/)
    const acceptWithoutQuestion = applyOwnerNoteAction(makeVerdict(), sampleNote({
      odd_numbers: null,
      team_question: 'Please finish the missing work.',
      question: null,
    }))
    expect(acceptWithoutQuestion.recommendation.action).toBe('accept')
    const gatheringWithoutSendBack = applyOwnerNoteAction(makeVerdict({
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
    }), sampleNote({
      odd_numbers: null,
      unanswered_owner_question: null,
      team_question: null,
      question: null,
    }))
    expect(gatheringWithoutSendBack.recommendation.action).toBe('gathering')
    expect(gatheringWithoutSendBack.proposed_verb).toBe('Gather Evidence')
    const ownerChoice = applyOwnerNoteAction(makeVerdict(), sampleNote({
      odd_numbers: null,
      team_question: null,
      question: 'Keep the slower search or the faster one?',
      owner_decision: {
        question: 'Keep the slower search or the faster one?',
        on_yes: 'The slower search stays.',
        on_no: 'The faster search stays.',
        recommendation: 'Keep the slower search.',
      },
    }))
    expect(ownerChoice.recommendation.action).toBe('accept')
    expect(ownerChoice.recommendation.eligible).toBe(false)
    const injectionHold = applyOwnerNoteAction(makeVerdict({
      prompt_injection_detected: true,
      recommendation: {
        action: 'needs_owner',
        destination: null,
        eligible: false,
        blockers: ['Prompt injection detected; owner review required'],
        remaining_question: 'Does this card need a hold?',
        intent: 'Hold for owner review.',
        unmet_criterion_ids: [],
      },
      proposed_verb: 'Hold / Needs Owner',
      proposed_next_status: 'Ready for Review (Hold)',
      open_question: 'Does this card need a hold?',
    }), sampleNote())
    expect(injectionHold.recommendation.action).toBe('needs_owner')
    expect(injectionHold.open_question).toBe('Does this card need a hold?')
  })

  it('writes the owner note during a successful queue run and shows it in the report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-queue-'))
    const spy = vi.spyOn(runner, 'reviewQueueSequentially').mockImplementation(async (contexts, options) => {
      const packet = contexts[0]!.packet
      const verdict = makeVerdict({
        card_key: packet.card_key,
        review_cycle_id: packet.review_cycle_id,
        recommendation: {
          action: 'gathering',
          destination: null,
          eligible: false,
          blockers: ['Need the timing log'],
          remaining_question: 'Need the timing log?',
          intent: 'Need the timing log.',
          unmet_criterion_ids: ['AC-01'],
        },
        proposed_verb: 'Gather Evidence',
        proposed_next_status: 'Ready for Review (Open)',
        short_reason: 'Need the timing log.',
        judging_passes: 1,
        model_calls: 1,
        elapsed_seconds: 1,
        findings: [{
          criterion_id: 'AC-01',
          state: 'unknown',
          basis: 'reported',
          verifier: null,
          checked_at: null,
          evidence_ids: [],
          remaining_gap: 'Need the timing log',
          note: 'Need the timing log.',
        }],
      })
      await options?.onCardComplete?.(verdict)
      return { verdicts: [verdict], failedCards: [], stoppedOnQuota: false, quotaReason: null, notReviewed: [] }
    })
    try {
      writeFileSync(join(dir, 'DEMO-70.json'), JSON.stringify({
        ...oddCard,
        card: { ...oddCard.card, status: 'Ready for Review' },
      }))
      let stdout = ''
      await runInspectorCli(
        ['--mode', 'queue', '--cards', dir, '--out', join(dir, 'report.md')],
        text => { stdout += text },
        {
          invokeNote: async () => ({
            draft: {
              ...sendBackDraft(),
              asked_for: 'Picking a battery size should stay quick.',
              got: 'One run finishes in 70 seconds.',
              not_perfect: 'Need the timing log.',
              odd_numbers: null,
              team_question: null,
            },
          }),
          invokeReader: matchingReader,
        },
      )
      expect(stdout).toMatch(/You asked for:/)
      expect(stdout).toMatch(/Need the timing log/)
      const audit = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as {
        cards: Array<{ owner_note?: { asked_for: string; not_perfect: string | null }; model_calls?: number; judging_passes?: number }>
      }
      expect(audit.cards[0]?.owner_note?.asked_for).toMatch(/battery size/)
      expect(audit.cards[0]?.owner_note?.not_perfect).toMatch(/timing log/)
      expect(audit.cards[0]?.model_calls).toBeGreaterThan(1)
      expect(audit.cards[0]?.judging_passes).toBe(1)
    } finally {
      spy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds notes to saved results one card at a time, continues after a failure, and writes each result at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-cli-'))
    try {
      const queue = join(dir, 'queue')
      mkdirSync(queue)
      const proven = (record: RawWorkCardRecord, revision: string): RawWorkCardRecord => ({
        ...record,
        implementation_contract: { outcome: 'available', manifest: { revision_id: revision } },
      })
      writeFileSync(join(queue, 'DEMO-70.json'), JSON.stringify(proven(oddCard, 'rev-70-a')))
      writeFileSync(join(queue, 'DEMO-71.json'), JSON.stringify(proven(unansweredCard, 'rev-71-a')))
      const log = join(dir, 'results.jsonl')
      const cycleOf = (record: RawWorkCardRecord) => {
        const packet = buildPacketFromEpisode(reconstructReviewEpisodes(record, { includeOpenEpisode: true }).at(-1)!)
        return { review_cycle_id: packet.review_cycle_id, build_revision: packet.build.revision }
      }
      const line = (key: string, record: RawWorkCardRecord, verdict: InspectorVerdict) => JSON.stringify({
        logged_at: '2026-12-22T14:00:00.000Z',
        card_key: key,
        ...cycleOf(record),
        proposed_verb: verdict.proposed_verb,
        proposed_next_status: verdict.proposed_next_status,
        batch_eligible: verdict.recommendation.eligible,
        owner_acted_at: null,
        verdict: { ...verdict, card_key: key, review_cycle_id: cycleOf(record).review_cycle_id },
      })
      writeFileSync(log, `${line('DEMO-70', proven(oddCard, 'rev-70-a'), makeVerdict())}\n${line('DEMO-71', proven(unansweredCard, 'rev-71-a'), makeVerdict({ card_key: 'DEMO-71' }))}\n`)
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

  it('refuses to overwrite the input log and ignores a saved judgment from another cycle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-match-'))
    try {
      const queue = join(dir, 'queue')
      mkdirSync(queue)
      const provenCard = {
        ...oddCard,
        implementation_contract: { outcome: 'available' as const, manifest: { revision_id: 'rev-70-a' } },
      }
      writeFileSync(join(queue, 'DEMO-70.json'), JSON.stringify(provenCard))
      const packet = buildPacketFromEpisode(reconstructReviewEpisodes(provenCard, { includeOpenEpisode: true }).at(-1)!)
      const log = join(dir, 'results.jsonl')
      writeFileSync(log, `${JSON.stringify({
        logged_at: '2026-12-22T14:00:00.000Z',
        card_key: 'DEMO-70',
        review_cycle_id: 'old-cycle',
        build_revision: packet.build.revision,
        proposed_verb: 'Accept Final',
        proposed_next_status: 'Done',
        batch_eligible: true,
        owner_acted_at: null,
        verdict: makeVerdict({ review_cycle_id: 'old-cycle' }),
      })}\n`)
      const original = readFileSync(log, 'utf8')
      await expect(runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70', '--out', log],
        () => {},
      )).rejects.toThrow(/must not be the same file/)
      expect(readFileSync(log, 'utf8')).toBe(original)
      const symlinkOut = join(dir, 'log-link.jsonl')
      symlinkSync(log, symlinkOut)
      await expect(runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70', '--out', symlinkOut],
        () => {},
      )).rejects.toThrow(/must not be the same file/)
      expect(readFileSync(log, 'utf8')).toBe(original)
      const hardOut = join(dir, 'log-hard.jsonl')
      linkSync(log, hardOut)
      await expect(runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70', '--out', hardOut],
        () => {},
      )).rejects.toThrow(/must not be the same file/)
      expect(readFileSync(log, 'utf8')).toBe(original)
      const out = join(dir, 'noted.jsonl')
      let printed = ''
      await runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70', '--out', out],
        text => { printed += text },
        { invokeNote: async () => ({ draft: sendBackDraft() }), invokeReader: matchingReader },
      )
      expect(printed).toMatch(/DEMO-70 failed: No saved result for DEMO-70 matching this review cycle and build/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a saved judgment when the card build cannot be proven', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-unproven-'))
    try {
      const queue = join(dir, 'queue')
      mkdirSync(queue)
      writeFileSync(join(queue, 'DEMO-70.json'), JSON.stringify(oddCard))
      const packet = buildPacketFromEpisode(reconstructReviewEpisodes(oddCard, { includeOpenEpisode: true }).at(-1)!)
      const log = join(dir, 'results.jsonl')
      writeFileSync(log, `${JSON.stringify({
        logged_at: '2026-12-22T14:00:00.000Z',
        card_key: 'DEMO-70',
        review_cycle_id: packet.review_cycle_id,
        build_revision: packet.build.revision,
        proposed_verb: 'Accept Final',
        proposed_next_status: 'Done',
        batch_eligible: true,
        owner_acted_at: null,
        verdict: makeVerdict({ review_cycle_id: packet.review_cycle_id }),
      })}\n`)
      const out = join(dir, 'noted.jsonl')
      let printed = ''
      await runInspectorCli(
        ['note', '--log', log, '--queue', queue, '--cards', 'DEMO-70', '--out', out],
        text => { printed += text },
        { invokeNote: async () => ({ draft: sendBackDraft() }), invokeReader: matchingReader },
      )
      expect(printed).toMatch(/DEMO-70 failed: Cannot prove review cycle and build for DEMO-70/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejudges a resumed card when a later comment answers the owner question', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-note-resume-'))
    const invokeModel = vi.fn(async () => ({
      falsifying_tests: [{
        criterion_id: 'AC-01',
        hypothesis: 'h',
        check_attempted: 'c',
        result: 'missing_proof',
        evidence_ids: [],
        note: 'Need the export answer',
      }],
      findings: [{
        criterion_id: 'AC-01',
        state: 'unknown',
        basis: 'reported',
        evidence_ids: [],
        opened_proof: null,
        needs_browser: false,
        disclosed: 'none',
        waiver_source: null,
        follow_up_card: null,
        follow_up_status: null,
        remaining_gap: 'Need the export answer',
        note: 'Need the export answer',
      }],
      omitted_criteria_caught: [],
      proposed_action: 'gathering',
      doubt: true,
      open_question: 'Need the export answer',
      needs_release: false,
      short_reason: 'Need the export answer.',
      exact_consequence: 'Stay open',
      key_question: 'Need the export answer',
      proposed_next_action: 'gathering',
      playbook_refs_used: [],
      prompt_injection_detected: false,
    }))
    const original = runner.reviewQueueSequentially
    const queue = vi.spyOn(runner, 'reviewQueueSequentially').mockImplementation((contexts, options) =>
      original(contexts, { ...options, invokeModel, independentCheck: undefined }))
    try {
      const packet = {
        schema: 'tinstar.review-packet.v1',
        card_key: 'DEMO-71',
        card_title: 'Keep export times short',
        review_cycle_id: 'rc-71-1',
        contract_version: null,
        build: { kind: 'app', revision: 'rev-71-a', url: null },
        packet_version: 'pkt-1',
        assembled_at: '2026-12-20T12:00:00Z',
        import_kind: 'live',
        related_cards: [],
        plan: [{
          criterion_id: 'AC-01',
          outcome: { given: 'g', when: 'w', expect: 'Export stays quick', fails_if: 'Export is slow' },
          method: 'independent_check',
          setup: { environment: 'isolated-ci', role: 'inspector', data: 'sample', equipment: 'read-only check', steps: ['Inspect'] },
          proof_required: 'Independent evidence',
          reviewer: 'inspector:gpt-6.3-astra',
          owner_reserved: null,
          release_checks: [],
        }],
        evidence: [],
        findings: [],
        recommendation: {
          action: 'gathering',
          destination: null,
          eligible: false,
          blockers: [],
          remaining_question: null,
          intent: 'Pending review',
          unmet_criterion_ids: ['AC-01'],
        },
        tin_snip: null,
        owner_choice: null,
        playback_position_s: 0,
        evidence_requests: [],
      }
      writeFileSync(join(dir, 'packet.json'), JSON.stringify(packet))
      writeFileSync(join(dir, 'DEMO-71.json'), JSON.stringify({
        ...unansweredCard,
        card: { ...unansweredCard.card, status: 'Ready for Review', description: 'Make the nightly export finish quickly.' },
        implementation_contract: { outcome: 'available', manifest: { revision_id: 'rev-71-a' } },
      }))
      const args = ['--mode', 'queue', '--cards', dir, '--packets', dir, '--resume', '--log', join(dir, 'log.jsonl'), '--out', join(dir, 'report.md')]
      await runInspectorCli(args, () => {}, {
        invokeNote: async () => ({
          draft: {
            ...unansweredDraft(),
            not_perfect: 'Need the export answer.',
          },
        }),
        invokeReader: matchingReader,
      })
      expect(invokeModel).toHaveBeenCalledTimes(1)
      writeFileSync(join(dir, 'DEMO-71.json'), JSON.stringify({
        ...unansweredCard,
        card: { ...unansweredCard.card, status: 'Ready for Review', description: 'Make the nightly export finish quickly.' },
        implementation_contract: { outcome: 'available', manifest: { revision_id: 'rev-71-a' } },
        comments: [
          ...unansweredCard.comments,
          { id: '3', created_at: '2026-12-22T10:00:00Z', author_id: 'shared-account', body: 'The nightly export is slow because the disk is full.' },
        ],
      }))
      await runInspectorCli(args, () => {}, {
        invokeNote: async () => ({
          draft: {
            ...unansweredDraft(),
            unanswered_owner_question: null,
            team_question: null,
            not_perfect: 'Need the export answer.',
          },
        }),
        invokeReader: matchingReader,
      })
      expect(invokeModel).toHaveBeenCalledTimes(2)
    } finally {
      queue.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
