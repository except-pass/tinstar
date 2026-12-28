import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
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
  expect((await call(phone, route)).data.state).toBe('failed')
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
  const old = Date.now() - voiceDay + '-' + crypto.randomUUID()
  expect((await call(phone, 'voice/' + old, 'old')).data.state).toBe('expired')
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

it('publishes the original subject and audio together and retains the subject with the draft', async () => {
  const { root, base, call } = await setup()
  const jobs = join(root, 'tinsnips-voice', 'jobs')
  await mkdir(jobs, { recursive: true })
  await writeFile(join(jobs, '..', 'installed'), '')
  const id = Date.now() + '-' + crypto.randomUUID()
  const route = 'voice/' + id
  const dir = join(jobs, id)
  const upload = (json: string, audio: string, length = Buffer.byteLength(json)) => fetch(base + route, {
    method: 'POST', body: json + audio, headers: {
      'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': phone,
      'X-Voice-Subject-Bytes': String(length),
    },
  })
  for (const invalid of ['{', '{"type":"snip"}', '{"type":"other"}']) {
    expect((await upload(invalid, 'audio')).status).toBe(400)
  }
  expect((await upload('{}', 'audio', 1_000_001)).status).toBe(413)
  expect(await readdir(jobs)).toEqual([])

  const subject = { type: 'snip', version: {
    card_key: 'sample', review_cycle_id: 'cycle', result_version: 'one', packet_version: null,
    text: 'Résumé 🎤'.repeat(10000), clip_sha256: null, snip_version: 'original',
  } }
  const file = join(dir, 'subject.json')
  expect((await upload(JSON.stringify(subject), 'recording')).ok).toBe(true)
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(subject)
  await upload(JSON.stringify({ ...subject, type: 'summary' }), 'other')
  expect(await readFile(join(dir, 'audio'), 'utf8')).toBe('recording')
  await writeFile(join(dir, 'ready'), 'Draft')
  expect((await call(phone, route)).data).toEqual({ state: 'ready', text: 'Draft' })
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(subject)
  await call(phone, route + '/ack', {})
  expect(existsSync(dir)).toBe(false)
})

it('accepts only confirmed transcripts and keeps typed feedback on the same version', async () => {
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
