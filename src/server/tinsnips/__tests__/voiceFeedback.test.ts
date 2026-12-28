import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { collectRecordings } from '../voiceFeedback'
import { saveRecording } from '../feedback'
import { expect, it, vi } from 'vitest'
import { TinsnipsStore } from '../store'
import { liveApi } from './liveApi'

const phone = '192.0.2.10'
const unknown = '192.0.2.99'
const phoneOnly = async (address: string) => {
  if (address !== phone) throw new Error('Unknown device')
  return { Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }
}
const setup = () => liveApi({ whois: phoneOnly, tinsnips: { owner_devices: ['demo-phone'] } })

it('recovers an interrupted legacy upload and publishes one complete retry', async () => {
  const { root, base, call } = await setup()
  const id = Date.now() + '-' + crypto.randomUUID()
  const route = 'voice/' + id
  const dir = join(root, 'tinsnips-voice', 'jobs', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(root, 'tinsnips-voice', 'installed'), '')
  await writeFile(join(dir, crypto.randomUUID()), 'partial recording')
  expect(await call(unknown, route, 'blocked')).toMatchObject({ error: { code: 'FORBIDDEN' } })

  const retry = async (card: string) => {
    const subject = JSON.stringify({ type: 'summary', version: {
      card_key: card, review_cycle_id: 'cycle', result_version: 'one', packet_version: null,
      text: 'Sample', clip_sha256: null,
    } })
    const response = await fetch(base + route, {
      method: 'POST', body: subject + 'audio-' + card, headers: {
        'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': phone,
        'X-Voice-Subject-Bytes': String(Buffer.byteLength(subject)), 'X-Voice-Scope': 'live',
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
  const rows = live.db.prepare(`SELECT card_key, subject_id, at, subject, payload FROM snip_feedback_events
    JOIN snip_versions ON subject_id=id WHERE kind='transcript'`).all()
  expect(rows.length).toBe(1)
  const row = rows[0]!
  expect(row.card_key).toBe(card.card_key)
  expect(row.subject_id).toBe('original')
  expect(JSON.parse(String(row.subject)).version).toEqual(subject.version)
  expect(Date.parse(String(row.at))).toBeGreaterThan(0)
  const payload = JSON.parse(String(row.payload))
  expect(payload.state === 'automatic' && payload.job_id === id && payload.text === text).toBe(true)
  expect((await upload(JSON.stringify(subject), 'duplicate')).ok).toBe(true)
  expect(existsSync(dir)).toBe(false)
})

const subject = { type: 'summary', version: {
  card_key: 'sample', review_cycle_id: 'cycle', result_version: 'one', packet_version: null, text: 'Shown', clip_sha256: null,
} } as const

it('ignores empty or deleted legacy events and never returns spoken text', async () => {
  const { call, live } = await setup()
  saveRecording(live.db, subject, 'job', 'Sample')
  const send = (events: unknown[]) => call(phone, 'feedback', { scope: 'live', subject, events })
  for (const state of ['automatic', 'confirmed', 'deleted']) {
    const event = { kind: 'transcript', event_id: state, payload: { state, job_id: 'job' } }
    expect((await send([event])).data).not.toHaveProperty('transcript')
    const response = await send([event,
      { event_id: 'typed', kind: 'text', payload: { text: 'Typed' } }])
    expect(response.data).toEqual({ seq: expect.any(Number), text: 'Typed', rating: null, ids: [] })
  }
  expect(live.db.prepare('SELECT kind FROM snip_feedback_events ORDER BY seq').all().map(row => row.kind))
    .toEqual(['transcript', 'text'])
  expect((await call(phone, 'transcripts')).ok).toBe(false)
  const route = 'voice/' + Date.now() + '-' + crypto.randomUUID()
  expect((await call(phone, route)).ok).toBe(false)
  for (const action of ['cancel', 'retry', 'ack']) expect((await call(phone, route + '/' + action, {})).ok).toBe(false)
})

it('imports a confirmed legacy comment once and keeps the first complete text', async () => {
  const { call, live } = await setup()
  const send = (text: string, state = 'confirmed') => call(phone, 'feedback', {
    scope: 'live', subject, events: [{ kind: 'transcript', event_id: crypto.randomUUID(), payload: { job_id: 'legacy', state, text } }],
  })
  const rows = () => live.db.prepare("SELECT event_id, payload FROM snip_feedback_events WHERE kind='transcript'").all()
  const deleted = ['automatic', 'confirmed', 'deleted'].map(state => ({
    kind: 'transcript', event_id: crypto.randomUUID(), payload: { job_id: 'removed', state, text: 'Sample' },
  }))
  expect((await call(phone, 'feedback', { scope: 'live', subject, events: deleted })).ok).toBe(true)
  expect((await send('Sample', 'deleted')).ok).toBe(true)
  expect(rows().length).toBe(0)
  for (const text of ['Sample', 'Sample', 'Changed']) {
    const response = await send(text)
    expect(response.ok).toBe(true)
    expect(response.data).not.toHaveProperty('transcript')
  }
  expect(rows().length).toBe(1)
  expect(rows()[0]!.event_id).toBe('voice:legacy')
  const payload = JSON.parse(String(rows()[0]!.payload))
  expect(payload.state === 'automatic' && payload.text === 'Sample').toBe(true)
})

async function recording(separate = false) {
  const { root: base, live, call } = await setup()
  const root = separate ? join(base, 'restart') : base
  const id = Date.now() + '-' + crypto.randomUUID()
  const dir = join(root, 'tinsnips-voice', 'jobs', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'subject.json'), JSON.stringify({ ...subject, scope: 'live' }))
  await writeFile(join(dir, 'audio'), 'sample')
  const collect = () => collectRecordings(root, { live: live.db, isolated: live.db })
  const failed = async () => (await call(phone, 'voice')).data.failed
  return { id, dir, live, collect, failed, root }
}

it('warns only after an unmarked recording has waited five minutes', async () => {
  const { dir, failed } = await recording()
  expect(await failed()).toBe(0)
  const past = new Date(Date.now() - 301_000)
  await utimes(join(dir, 'audio'), past, past)
  expect(await failed()).toBe(1)
})

it.each(['transcription', 'write', 'readback', 'silence'])('retries without the page after %s', async mode => {
  const { dir, live, collect, failed } = await recording()
  const ready = join(dir, 'ready')
  const text = mode === 'silence' ? '' : 'x'.repeat(100001)
  if (mode === 'transcription') await writeFile(join(dir, 'failed'), '')
  else await writeFile(ready, text)
  if (mode === 'write') live.db.exec(`CREATE TRIGGER stop BEFORE INSERT ON snip_feedback_events
    BEGIN SELECT RAISE(ABORT, 'forced'); END`)
  if (mode === 'readback' || mode === 'silence') live.db.exec(`CREATE TRIGGER truncate_text AFTER INSERT ON snip_feedback_events
    BEGIN UPDATE snip_feedback_events SET payload=json_set(payload,'$.text','x') WHERE seq=NEW.seq; END`)
  await collect()
  expect(await failed()).toBe(1)
  expect(existsSync(join(dir, 'audio'))).toBe(true)
  expect(existsSync(dir + '.closed')).toBe(false)
  if (mode === 'transcription') await writeFile(ready, text)
  else expect((await readFile(ready, 'utf8')) === text).toBe(true)
  if (mode === 'write') live.db.exec('DROP TRIGGER stop')
  if (mode === 'readback' || mode === 'silence') {
    live.db.exec('DROP TRIGGER truncate_text')
    live.db.prepare("UPDATE snip_feedback_events SET payload=json_set(payload,'$.text',?)").run(text)
  }
  await collect()
  expect(existsSync(dir)).toBe(false)
  expect(await failed()).toBe(0)
  expect(live.db.prepare("SELECT seq FROM snip_feedback_events WHERE kind='transcript'").all())
    .toHaveLength(1)
})

it('reopens a file after the writer exits between commit and receipt', async () => {
  // Use a separate spool so the fixture server cannot collect it first.
  const { id, dir, root } = await recording(true)
  await writeFile(join(dir, 'ready'), 'Sample')
  const file = join(root, 'restart.sqlite')
  const init = new TinsnipsStore(file)
  init.close()
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { DatabaseSync } = require('node:sqlite')
    const fs = require('node:fs/promises')
    fs.rename = () => process.exit(23) // Interrupt receipt publication after commit.
    require('node:module').syncBuiltinESMExports()
    const { collectRecordings } = require('./src/server/tinsnips/voiceFeedback.ts')
    const db = new DatabaseSync(process.argv[1])
    collectRecordings(process.argv[2], { live: db, isolated: db })
  `, file, root], { stdio: 'ignore' })
  expect(child.status).toBe(23)
  expect(existsSync(dir + '.closed')).toBe(false)
  expect(existsSync(join(dir, 'audio'))).toBe(true)
  const reopened = new TinsnipsStore(file)
  try {
    expect(reopened.db.prepare('SELECT seq FROM snip_feedback_events WHERE event_id=?').get('voice:' + id)).toBeDefined()
    await collectRecordings(root, { live: reopened.db, isolated: reopened.db })
    expect(reopened.db.prepare("SELECT seq FROM snip_feedback_events WHERE kind='transcript'").all()).toHaveLength(1)
    expect(existsSync(dir)).toBe(false)
    expect(await readFile(dir + '.closed', 'utf8')).toBe('saved')
  } finally { reopened.close() }
})
