import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { automaticTranscript } from '../../../shared/snipFeedback'
import { collectRecordings } from '../voiceFeedback'
import { saveFeedback } from '../feedback'
import { expect, it, vi } from 'vitest'
import { voiceDay, voiceModel } from '../../../shared/snipVoice'
import { liveApi } from './liveApi'

const phone = '192.0.2.10'
const unknown = '192.0.2.99'
const phoneOnly = async (address: string) => {
  if (address !== phone) throw new Error('Unknown device')
  return { Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }
}
const setup = () => liveApi({ whois: phoneOnly, tinsnips: { no_write_hosts: ['demo-computer'] } })

it('publishes a recording once, retries failures and removes completed or cancelled jobs', async () => {
  const { root, call } = await setup()
  const base = join(root, 'tinsnips-voice')
  expect((await call(phone, 'voice')).data.enabled).toBe(false)
  await mkdir(join(base, 'jobs'), { recursive: true })
  await writeFile(join(base, 'installed'), '')
  const id = Date.now() + '-' + crypto.randomUUID()
  const route = 'voice/' + id
  const dir = join(base, 'jobs', id)
  const audio = join(dir, 'audio')
  expect(await call(unknown, route, 'blocked')).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect((await call(phone, route, 'first')).data.state).toBe('waiting')
  await call(phone, route, 'second')
  expect(await readFile(audio, 'utf8')).toBe('"first"')
  expect((await stat(audio)).mode & 0o777).toBe(0o600)
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
  await writeFile(join(dir, 'failed'), '')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + voiceDay + 3600000)
  try {
    expect((await call(phone, route)).data.state).toBe('failed')
    expect(existsSync(audio)).toBe(true)
  } finally { clock.mockRestore() }
  expect((await call(phone, route + '/retry', {})).data.state).toBe('waiting')
  await writeFile(join(dir, 'ready'), '')
  expect((await call(phone, route)).data).toEqual({ state: 'ready', text: '' })
  await call(phone, route + '/ack', {})
  expect(existsSync(dir)).toBe(false)
  const next = Date.now() + '-' + crypto.randomUUID()
  await call(phone, 'voice/' + next, 'cancel me')
  await call(phone, 'voice/' + next + '/cancel', {})
  expect((await call(phone, 'voice/' + next, 'late')).data.state).toBe('expired')
  expect(existsSync(join(base, 'jobs', next))).toBe(false)
})

it('recovers an interrupted legacy upload and publishes one complete retry', async () => {
  const { root, base, call } = await setup()
  const id = Date.now() + '-' + crypto.randomUUID()
  const route = 'voice/' + id
  const dir = join(root, 'tinsnips-voice', 'jobs', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(root, 'tinsnips-voice', 'installed'), '')
  await writeFile(join(dir, crypto.randomUUID()), 'partial recording')
  expect((await call(phone, route)).data.state).toBe('missing')

  const retry = async (card: string) => {
    const subject = JSON.stringify({ type: 'summary', version: {
      card_key: card, review_cycle_id: 'cycle', result_version: 'one', packet_version: null,
      text: 'Sample', clip_sha256: null,
    } })
    const response = await fetch(base + route, {
      method: 'POST', body: subject + 'audio-' + card, headers: {
        'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': phone,
        'X-Voice-Subject-Bytes': String(Buffer.byteLength(subject)),
      },
    })
    expect((await response.json()).data.state).toBe('waiting')
  }
  await Promise.all([retry('alpha'), retry('beta')])
  expect((await readdir(dir)).sort()).toEqual(['audio', 'subject.json'])
  const subject = JSON.parse(await readFile(join(dir, 'subject.json'), 'utf8'))
  expect(['alpha', 'beta']).toContain(subject.version.card_key)
  expect(await readFile(join(dir, 'audio'), 'utf8')).toBe('audio-' + subject.version.card_key)
})

it('saves the complete recording on the original version after acceptance without another page request', async () => {
  const { root, base, live, queue, select, approve } = await setup()
  const jobs = join(root, 'tinsnips-voice', 'jobs')
  await mkdir(jobs, { recursive: true })
  await writeFile(join(jobs, '..', 'installed'), '')
  const id = Date.now() + '-' + crypto.randomUUID()
  const route = 'voice/' + id
  const dir = join(jobs, id)
  const upload = (json: string, audio: string, length = Buffer.byteLength(json)) => fetch(base + route, {
    method: 'POST', body: json + audio, headers: {
      'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': phone,
      'X-Voice-Subject-Bytes': String(length), 'X-Voice-Scope': 'live',
    },
  })
  for (const invalid of ['{', '{"type":"snip"}', '{"type":"other"}']) {
    expect((await upload(invalid, 'audio')).status).toBe(400)
  }
  expect((await upload('{}', 'audio', 1_000_001)).status).toBe(413)
  expect(await readdir(jobs)).toEqual([])

  const card = (await queue(phone)).cards.find(item => item.bucket === 'recommended')!
  const subject = { type: 'snip', version: {
    card_key: card.card_key, review_cycle_id: 'cycle', result_version: 'one', packet_version: null,
    text: 'Résumé 🎤'.repeat(10000), clip_sha256: null, snip_version: 'original',
  } }
  const file = join(dir, 'subject.json')
  expect((await upload(JSON.stringify(subject), 'recording')).ok).toBe(true)
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...subject, scope: 'live' })
  await upload(JSON.stringify({ ...subject, type: 'summary' }), 'other')
  expect(await readFile(join(dir, 'audio'), 'utf8')).toBe('recording')
  const selection = await select(phone, card.card_key)
  expect((await approve(phone, selection.data.selection_id)).data.items[0].result).toBe('accepted')
  const text = 'x'.repeat(100_001)
  await writeFile(join(dir, 'ready'), text)
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false), { timeout: 5000 })
  const rows = live.db.prepare("SELECT subject_id, payload FROM snip_feedback_events WHERE kind='transcript'").all()
  expect(rows).toHaveLength(1)
  expect(rows[0]?.subject_id).toBe('original')
  expect(JSON.parse(String(rows[0]?.payload))).toMatchObject({ state: 'automatic', job_id: id, text })
})

it('rejects unknown transcript states and keeps typed feedback on the same version', async () => {
  const { call, live } = await setup()
  const subject = { type: 'summary', version: {
    card_key: 'sample', review_cycle_id: 'review', result_version: 'one', packet_version: null, text: 'Shown', clip_sha256: null,
  } }
  const send = (events: unknown[]) => call(phone, 'feedback', { scope: 'live', subject, events })
  const transcript = { event_id: 'spoken', kind: 'transcript', payload: {
    state: 'draft', job_id: 'recording', model: voiceModel, text: 'Corrected',
  } }
  expect((await send([transcript])).ok).toBe(false)
  transcript.payload.state = 'confirmed'
  expect(await call(unknown, 'feedback', { scope: 'live', subject, events: [transcript] }))
    .toMatchObject({ error: { code: 'FORBIDDEN' } })
  await send([{ event_id: 'typed', kind: 'text', payload: { text: 'Typed' } }, transcript])
  expect((await send([transcript])).data).toMatchObject({ text: 'Typed', transcript: transcript.payload })
  const rows = live.db.prepare('SELECT feedback_id FROM snip_feedback_events').all()
  expect(rows).toHaveLength(2)
  expect(rows[0]).toEqual(rows[1])
})

it.each(['page first', 'server first', 'confirmed', 'deleted', 'silence'])('recovers ready jobs after restart with %s', async mode => {
  const { root, live } = await setup()
  const subject = { type: 'summary', version: {
    card_key: 'sample', review_cycle_id: 'cycle', result_version: 'one', packet_version: null, text: 'Example', clip_sha256: null,
  } } as const
  const id = Date.now() + '-' + crypto.randomUUID()
  const dir = join(root, 'tinsnips-voice', 'jobs', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'ready'), mode === 'silence' ? '  ' : 'Example')
  await writeFile(join(dir, 'subject.json'), JSON.stringify({ ...subject, scope: 'live' }))
  await writeFile(dir + '.closed', '')
  const automatic = automaticTranscript(id, 'Example')
  if (mode === 'page first') saveFeedback(live.db, subject, [automatic])
  if (mode === 'confirmed' || mode === 'deleted') saveFeedback(live.db, subject, [{
    kind: 'transcript', event_id: 'edit', payload: {
      state: mode, job_id: id, model: voiceModel, text: mode === 'deleted' ? '' : 'Edited', revision: 1,
    },
  }])
  const stores = { live: live.db, isolated: live.db }
  await collectRecordings(root, stores)
  await collectRecordings(root, stores)
  const state = saveFeedback(live.db, subject, mode === 'silence' ? [] : [automatic])
  expect(existsSync(dir)).toBe(false)
  expect(live.db.prepare('SELECT seq FROM snip_feedback_events').all()).toHaveLength(mode === 'silence' ? 0 : 1)
  expect(state.transcript?.text).toBe(mode === 'silence' ? undefined : mode === 'deleted' ? '' : mode === 'confirmed' ? 'Edited' : 'Example')
})

it('leaves an unscoped result for the original browser and ignores empty receipts', async () => {
  const { root, live, call } = await setup()
  const id = Date.now() + '-' + crypto.randomUUID()
  const dir = join(root, 'tinsnips-voice', 'jobs', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(root, 'tinsnips-voice', 'installed'), '')
  await writeFile(dir + '.closed', '')
  const subject = { type: 'summary', version: {
    card_key: 'demo', review_cycle_id: 'cycle', result_version: 'one', packet_version: null, text: 'Shown', clip_sha256: null,
  } }
  await writeFile(join(dir, 'subject.json'), JSON.stringify(subject))
  await writeFile(join(dir, 'ready'), 'Example')
  await collectRecordings(root, { live: live.db, isolated: live.db })
  expect((await call(phone, 'voice/' + id)).data).toEqual({ state: 'ready', text: 'Example' })
  expect((await call(phone, 'transcripts?scope=live')).data).toEqual([])
})

it('keeps the latest remaining job in the scoped seven-day inbox through deletion, cancellation and undo', async () => {
  const { live, call, base } = await setup()
  const subject = { type: 'summary', version: {
    card_key: 'demo', review_cycle_id: 'cycle', result_version: 'one', packet_version: null, text: 'Shown', clip_sha256: null,
  } } as const
  const first = automaticTranscript('first', 'Original')
  const second = automaticTranscript('second', 'Next')
  const edit = (job_id: string, text: string, revision: number, state: 'deleted' | 'automatic' | 'confirmed') =>
    saveFeedback(live.db, subject, [{ kind: 'transcript', event_id: crypto.randomUUID(),
      payload: { job_id, text, revision, state, model: voiceModel } }])
  saveFeedback(live.db, subject, [first])
  expect(edit('first', 'Original', 1, 'automatic').transcript?.state).toBe('automatic')
  expect(edit('first', 'Correction', 2, 'automatic').transcript?.state).toBe('confirmed')
  expect(edit('first', 'Original', 3, 'confirmed').transcript?.state).toBe('automatic')
  expect(edit('cancel', '', 1, 'deleted').transcript?.job_id).toBe('first')
  expect(saveFeedback(live.db, subject, [automaticTranscript('cancel', 'Late')]).transcript?.job_id).toBe('first')
  saveFeedback(live.db, subject, [second])
  expect(edit('second', '', 1, 'deleted').transcript?.job_id).toBe('first')
  const inbox = async () => (await call(phone, 'transcripts?scope=live')).data
  expect(await inbox()).toMatchObject([{ subject, state: { transcript: { job_id: 'first', state: 'automatic' } } }])
  expect((await call(phone, 'transcripts?scope=isolated')).data).toEqual([])
  expect((await fetch(base + 'transcripts', { headers: { 'X-Tinstar-UI': '1' } })).ok).toBe(false)
  live.db.prepare('UPDATE snip_feedback_events SET at=?').run(new Date(Date.now() - 8 * voiceDay).toISOString())
  expect(await inbox()).toEqual([])
})

it('removes failed audio left behind after publishing a cancellation receipt', async () => {
  const { root, live } = await setup()
  const dir = join(root, 'tinsnips-voice', 'jobs', Date.now() + '-' + crypto.randomUUID())
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'audio'), 'sample')
  await writeFile(join(dir, 'failed'), '')
  await writeFile(dir + '.closed', 'expired')
  await collectRecordings(root, { live: live.db, isolated: live.db })
  expect(existsSync(dir)).toBe(false)
  expect(await readFile(dir + '.closed', 'utf8')).toBe('expired')
})
