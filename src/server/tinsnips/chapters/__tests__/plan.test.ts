import { describe, expect, it } from 'vitest'
import { QUESTION_INCOMPLETE } from '../../../../shared/ownerDecision'
import { scanCitations } from '../citations'
import { buildRelation, planChapters, sourceBuild } from '../plan'
import { demoComment, demoContext, demoMedia, demoPacket, demoVerdict } from './demo'

const lamp = demoMedia('5001', 'lamp.mp4')
const times = (text: string, media = [lamp]) => scanCitations(text, media).citations.map(item => [item.media.filename, item.time_s])

describe('recording times in text', () => {
  it('reads times of a named recording and keeps the words around them', () => {
    const scan = scanCitations('Attachment 5001 (lamp.mp4, opened: 40 s, menu opens fully at 00:12 before the click, lamp is still blue at 0:57)', [lamp])
    expect(scan.citations.map(item => item.time_s)).toEqual([12, 57])
    expect(scan.citations[0]!.clause).toBe('menu opens fully at 00:12 before the click')
  })

  it.each([
    'lamp.mp4 was recorded on 22 Dec at 14:30 UTC',
    'lamp.mp4 was recorded 19:42 to 19:47Z',
    'lamp.mp4 shows the peak at 7:15 PM and the dip at 3:25 a.m. EST',
    'lamp.mp4 taken 2026-01-05T19:53Z and 2026-01-05 19:53',
  ])('does not take a clock time for a recording time: %s', text => {
    expect(times(text)).toEqual([])
  })

  it('does not lose a recording time in front of an ordinary word', () => {
    expect(times('lamp.mp4 at 0:12 that light stays on')).toEqual([['lamp.mp4', 12]])
  })

  it('finds the numbered clip and refuses to guess between several', () => {
    const files = [demoMedia('1', 'DEMO-1-01-open.mp4'), demoMedia('2', 'DEMO-1-02-close.mp4')]
    expect(times('DEMO-1-01-open.mp4, DEMO-1-02-close.mp4 opened (clip 02 shows the lamp going off at 00:10)', files))
      .toEqual([['DEMO-1-02-close.mp4', 10]])
    const unclear = scanCitations('DEMO-1-01-open.mp4, DEMO-1-02-close.mp4 show the lamp going off at 00:10', files)
    expect(unclear.citations).toEqual([])
    expect(unclear.ambiguous).toHaveLength(1)
    expect(times('DEMO-1-01-open.mp4 opens at 0:05 and DEMO-1-02-close.mp4 closes at 0:20', files))
      .toEqual([['DEMO-1-01-open.mp4', 5], ['DEMO-1-02-close.mp4', 20]])
  })
})

describe('chapter plan', () => {
  it.each(['Previous build build-6 failed.\nNow see lamp.mp4', 'See lamp.mp4 first. Next build build-6 failed.'])('does not inherit a build from another sentence in %s', observation => {
    const packet = demoPacket({ evidence: [demoComment('1', observation, { build_revision: 'build-6' })] })
    expect(sourceBuild(packet, lamp, [lamp])).toBeNull()
  })

  it('starts before the cited moment and carries request, moment, question, action and revision', () => {
    const [chapter, ...rest] = planChapters(demoContext()).chapters
    expect(rest).toEqual([])
    expect(chapter).toMatchObject({
      kind: 'recording', card_key: 'DEMO-1', criterion_ids: ['AC-01'],
      request: 'The lamp keeps its colour.',
      decisive_origin: 'worker', cited_times_s: [12], play: { start_s: 4, end_s: 22 },
      open_question: 'Does the lamp dim too long?', proposed_action: 'Accept the dimming and close the card.',
      build_revision: 'build-7', source_build_revision: 'build-7', review_cycle_id: 'rc-DEMO-1-1', packet_version: 'pkt-1',
      fallback: null,
    })
    expect(chapter!.decisive_moment).toContain('menu opening at 0:12')
  })

  it('groups close times, separates distant ones and drops a time after the end', () => {
    const packet = demoPacket({ evidence: [demoComment('1', 'lamp.mp4 opens at 1:10, dims at 1:14, closes at 1:52, ends at 9:59')] })
    const plan = planChapters(demoContext({ packet }), new Map([['5001', 120]]))
    expect(plan.chapters.map(item => [item.cited_times_s, item.play])).toEqual([
      [[70, 74], { start_s: 62, end_s: 84 }],
      [[112], { start_s: 104, end_s: 120 }],
    ])
    expect(plan.notes.join(' ')).toContain('9:59 is after the end of lamp.mp4')
  })

  it('puts the Inspector moment before the worker moment, and ignores a verdict for another build or cycle', () => {
    const findings = [{ criterion_id: 'AC-01', state: 'unknown' as const, basis: 'independent' as const, verifier: null, checked_at: null, evidence_ids: [], note: 'lamp.mp4 dims visibly at 0:14' }]
    expect(planChapters(demoContext({ verdict: demoVerdict({ findings }) })).chapters[0])
      .toMatchObject({ decisive_origin: 'inspector', decisive_moment: 'lamp.mp4 dims visibly at 0:14', cited_times_s: [12, 14] })
    for (const verdict of [{ ...demoVerdict(), build_revision: 'build-6' }, demoVerdict({ review_cycle_id: 'rc-old' })]) {
      const plan = planChapters(demoContext({ verdict }))
      expect(plan.chapters[0]!.open_question).toBe('Is the short dimming acceptable?')
      expect(plan.notes.join(' ')).toContain('was not used')
    }
  })

  it('makes no clip when no time is cited, and says that the full recording is shown', () => {
    const plan = planChapters(demoContext({ packet: demoPacket() }))
    expect(plan.chapters).toEqual([])
    expect(plan.notes).toContain('No time is cited for lamp.mp4. No clip was made from it; the full recording is shown.')
  })

  it('makes one chapter for each named moment, with its label and source', () => {
    const moments = { 5001: [
      { at_s: 95, label: 'Menu', source: 'contract' }, { at_s: 70, label: 'Lamp', source: 'contract' }, { at_s: 400, label: 'Late', source: 'contract' },
    ] }
    const plan = planChapters(demoContext({ packet: demoPacket(), moments }), new Map([['5001', 120]]))
    expect(plan.chapters.map(item => [item.title, item.play, item.cited_times_s, item.decisive_origin, item.decisive_source])).toEqual([
      ['Lamp', { start_s: 70, end_s: 95 }, [70], 'moments_file', 'contract'], ['Menu', { start_s: 95, end_s: 120 }, [95], 'moments_file', 'contract'],
    ])
    expect(new Set(plan.chapters.map(item => item.chapter_id)).size).toBe(2)
    expect(plan.chapters[0]!.spoken.moment).toBe('Watch for the lamp.')
    expect(plan.notes.join(' ')).toContain('Late at 6:40 is after the end')
  })

  it('keeps distinct recordings with matching names and sizes and follows exact ids', () => {
    const media = [lamp, demoMedia('5002', 'lamp.mp4', { size_bytes: lamp.size_bytes }), demoMedia('5003', 'other.mp4')]
    const moments = { 5002: [{ at_s: 25, label: 'Second upload', source: 'contract' }] }
    const plan = planChapters(demoContext({ media, moments }))
    expect(plan.chapters.map(item => item.recording?.media_id)).toEqual(['5002'])
    expect(plan.notes.join(' ')).toContain('No time is cited for other.mp4')
    expect(scanCitations('Attachment 5002 lamp.mp4 at 0:12', media).citations[0]?.media.media_id).toBe('5002')
    expect(scanCitations('lamp.mp4 at 0:12', media).citations).toEqual([])
  })

  it('does not narrate an incomplete question as a cited observation', () => {
    const open_question = 'Do you approve this?\nSee notes.'
    const verdict = demoVerdict({ open_question, short_reason: 'Do you approve this at 0:12, please proceed?' })
    const chapter = planChapters(demoContext({ verdict })).chapters[0]!
    expect(chapter.spoken.question).toBeNull()
    expect(chapter.spoken.moment).not.toContain('approve')
  })

  it('only plans recordings attached to this card', () => {
    const media = [demoMedia('5001', 'lamp.mp4', { card_key: 'DEMO-2' })]
    expect(planChapters(demoContext({ media })).chapters.some(item => item.recording)).toBe(false)
  })

  it('ends in a clear state for an older build, closed access and a recording that is not attached', () => {
    const old = demoPacket({ evidence: [demoComment('1', 'lamp.mp4 opens at 0:12', { build_revision: 'build-6' })] })
    expect(planChapters(demoContext({ packet: old })).chapters[0]!.fallback?.kind).toBe('stale_build')
    const closed = demoMedia('5001', 'lamp.mp4', { access: 'inaccessible', access_reason: 'Permission was removed' })
    expect(planChapters(demoContext({ media: [closed] })).chapters[0]!.fallback)
      .toEqual({ kind: 'access_denied', reason: 'Permission was removed' })
    expect(planChapters(demoContext({ media: [] })).chapters[0]).toMatchObject({
      kind: 'explanation', fallback: { kind: 'missing_media', reason: expect.stringContaining('lamp.mp4') },
    })
  })

  it('leaves pictures in the card unless there is a real question or a before and after pair', () => {
    const quiet = demoPacket({ recommendation: { ...demoPacket().recommendation, remaining_question: null } })
    const plain = planChapters({ packet: quiet, media: [demoMedia('1', 'step-1.png'), demoMedia('2', 'step-2.png')] })
    expect(plain.chapters).toEqual([])
    expect(plain.notes.join(' ')).toContain('The pictures are shown as they are.')
    const pair = planChapters({ packet: quiet, media: [demoMedia('1', 'menu-after.png'), demoMedia('2', 'other.png'), demoMedia('3', 'menu-before.png')] })
    expect(pair.chapters[0]).toMatchObject({ kind: 'pictures', title: 'Before and after', picture_labels: ['Before', 'After'] })
    expect(pair.chapters[0]!.pictures.map(item => item.media_id)).toEqual(['3', '1'])
  })

  it('never asks about an action that it does not name', () => {
    const verdict = (exception_record: object) => demoVerdict({ open_question: 'Do you approve the action shown below?',
      exception_record: { needed: true, key_question: null, relevant_evidence: [], proposed_next_action: null, ...exception_record } })
    const context = { packet: demoPacket(), media: [demoMedia('6001', 'lamp.png', { mime_type: 'image/png' })] }
    const missing = planChapters(demoContext({ ...context, verdict: verdict({}) }))
    expect(missing.chapters).toEqual([])
    expect(missing.notes).toContain(QUESTION_INCOMPLETE)
    const named = planChapters(demoContext({ ...context, verdict: verdict({ comparison: { what_was_done: 'Replacing all five sample lamps' } }) }))
    expect(named.chapters[0]!.spoken).toMatchObject({ subject: ['The worker did this: Replacing all five sample lamps.'], question: 'Do you approve this?' })
    expect(named.chapters[0]!.open_question).toBe('The worker did this: Replacing all five sample lamps. Do you approve this?')
  })

  it('shows pictures only when stills can answer the question', () => {
    const media = [1, 2, 3, 4, 5].map(id => demoMedia(String(id), `step-${id}.png`))
    const plan = planChapters({ packet: demoPacket(), media })
    expect(plan.chapters[0]).toMatchObject({ kind: 'pictures', fallback: null })
    expect(plan.chapters[0]!.pictures).toHaveLength(4)
    expect(plan.chapters[0]!.decisive_moment).toContain('4 of 5')
    const long = demoPacket({ recommendation: { ...demoPacket().recommendation, remaining_question: 'Is a result taking nearly three hours acceptable?' } })
    expect(planChapters({ packet: long, media }).chapters[0]).toMatchObject({ kind: 'explanation' })
    const sound = demoPacket({ recommendation: { ...demoPacket().recommendation, remaining_question: 'Is the spoken answer cut off?' } })
    expect(planChapters({ packet: sound, media }).chapters[0]).toMatchObject({ kind: 'explanation', fallback: { kind: 'missing_media' } })
  })

  it('compares builds without calling a short commit id a change', () => {
    expect(buildRelation('a7f05bc433', 'a7f05bc4336fb2de2d63')).toBe('same')
    expect(buildRelation('a7f05bc433', 'b7f05bc433')).toBe('different')
    expect(buildRelation('unreported', 'build-7')).toBe('unknown')
    expect(buildRelation('https://example.test/pull/1', 'a7f05bc433')).toBe('unknown')
  })
})

it('does not substitute another recording for a missing named file', () => {
  expect(times('Video missing.mp4 at 0:12 shows the failure.')).toEqual([])
  expect(times('lamp.mp4 at 0:05. Video missing.mp4 at 0:12.')).toEqual([['lamp.mp4', 5]])
})

it('prefers full filenames over attachment numbers and leaves ambiguous references unassigned', () => {
  const files = [demoMedia('12345', 'old.mp4'), demoMedia('67890', 'demo-12345.mp4')]
  expect(times('demo-12345.mp4 at 0:12', files)).toEqual([['demo-12345.mp4', 12]])
  expect(times('attachment 12345 at 0:12', files)).toEqual([['old.mp4', 12]])
  expect(times('12345-old.mp4 at 0:12', files)).toEqual([['old.mp4', 12]])
  expect(times('build 12345 at 0:12', files)).toEqual([])
  expect(times('attachment 12345 and attachment 67890 at 0:12', files)).toEqual([])
  const named = demoMedia('54321', '12345-old.mp4')
  expect(times('12345-old.mp4 at 0:12', [...files, named])).toEqual([[named.filename, 12]])
})
