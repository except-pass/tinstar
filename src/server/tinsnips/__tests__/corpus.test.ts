import { proposal } from '../qualityReport'
import { saveFeedback, saveRecording } from '../feedback'
import { finishRemake } from '../remakes'
import { quality, qualityRows } from '../quality'
import { tinsnipsPlaceRequestSchema } from '../../../shared/tinsnipsApi'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { snipVersionId } from '../../../shared/snipVersion'
import { captureJob, recorded } from '../capture'
import { Corpus, sanitize, sha, type Capture } from '../corpus'
import { exportDataset, records } from '../dataset'
import { traceAttempts } from '../traces'
import { TinsnipsStore } from '../store'

const at = '2026-01-01T00:00:00Z'
const attempt: Capture = {
  schema: 1, kind: 'attempt', card: 'card', stage: 'writing', id: 'original', version: 'first',
  at, end: at, outcome: 'success', eligible: true, payload: { revision: 'revision', provider: 'fixture', model: 'test',
    template: 'one', outputSchema: 'one', parameters: {}, messages: [{ role: 'user', content: 'Describe the tile.' }],
    raw: 'A blue tile.', final: 'A blue tile.' },
}

it.each([
  ['123 main street', '[omitted]'],
  ['42 5th Avenue', '[omitted]'],
  ['123 MAIN ST', '[omitted]'],
  ['32 west 21st RoAd', '[omitted]'],
  ['42 willow Drive', '[omitted]'],
  ['42 willow LANE', '[omitted]'],
  ['3 more on the way', '3 more on the way'],
  ['123 main st', '123 main st'],
  ['postgresql://svc:examplePassword@127.0.0.1:5432/app', 'postgresql://127.0.0.1:5432/app'],
  ['redis://:examplePassword@localhost:6379', 'redis://localhost:6379'],
  ['Git+SSH.v2-test://user:p%40ss:word@host.example/path', 'Git+SSH.v2-test://host.example/path'],
  ['https://user:examplePassword@host.example', 'https://host.example'],
  ['https://user:password@host.example/file?X-Amz-Signature=abc123', 'https://host.example/file'],
  ['postgresql://localhost:5432/app', 'postgresql://localhost:5432/app'],
])('cleans addresses and credentials in %s', (address, expected) => {
  const entry = sanitize({ ...attempt, payload: { ...attempt.payload, facts: { description: address } } })
  expect(entry.payload.facts).toEqual({ description: expected })
  expect(entry.omissions).toEqual(address === expected ? [] : ['/payload/facts/description'])
  expect(entry.eligible).toBe(address === expected)
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'capture-'))
  const store = new TinsnipsStore(join(root, 'store.sqlite'))
  onTestFinished(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  return { root, corpus: new Corpus(root), store }
}

it('hashes only the exact version, preserving text spacing', () => {
  const v = { result_version: 'r', card_key: 'c', review_cycle_id: 'cycle', text: 'red' }
  expect(snipVersionId(v)).toBe(sha('{"card_key":"c","clip_sha256":null,"packet_version":null,"result_version":"r","review_cycle_id":"cycle","text":"red"}'))
  expect(snipVersionId({ ...v, text: 'red ' })).not.toBe(snipVersionId(v))
})

it('captures failures, refusals and retries without waiting for storage and drains after restart', async () => {
  const { root, corpus } = await setup()
  const path = join(corpus.base, 'corpus.sqlite')
  await mkdir(path, { recursive: true })
  const image = join(root, 'frame')
  await writeFile(image, 'fixture')
  const request = { prompt: 'exact\n', schema: {}, model: 'fake', images: [{ path: image }] }
  await captureJob(corpus, { card_key: 'c', packet_version: 'p' }, async () => {
    for (const reason of ['refused', 'failed']) {
      await expect(recorded('snip_plan', async () => { throw new Error(reason) })(request)).rejects.toThrow(reason)
    }
    await recorded('snip_plan', async () => ({ output: 'ready', tokens: { total: 2 } }))(request)
  })
  await rm(image)
  await corpus.sweep()
  expect(corpus.health.lastFailure).toBeTruthy()
  expect(corpus.health.outbox).toBe(3)
  await rm(path, { recursive: true })
  const restarted = new Corpus(root)
  await restarted.sweep()
  await restarted.sweep()
  const rows = records(restarted)
  expect(rows).toHaveLength(3)
  const retry = rows.find(r => r.outcome === 'success')!
  expect(retry.payload.messages).toEqual([{ role: 'user', content: 'exact\n' }])
  expect(retry.assets[0]?.hash).toBe(sha('fixture'))
  const failed = rows.find(r => r.id === retry.parent)!
  expect(retry.payload).toMatchObject({ generation: 'retry', partial: true })
  expect(retry.payload.raw).toBeUndefined()
  expect(retry.omissions).toContain('raw output')
  expect(failed.outcome).toBe('failure')
  expect(rows.find(r => r.id === failed.parent)?.outcome).toBe('refusal')
})

it('journals distinct requests even when the current version is reused and then deleted', async () => {
  const { store, corpus } = await setup()
  for (const operation_id of ['a', 'a', 'b']) store.saveSnipRequest({
    operation_id, card_key: 'card', review_cycle_id: 'cycle', state: 'preparing', requested_at: at, result_version: 'current',
  }, operation_id === 'a' ? {} : { snip_version: 'shown' })
  store.closeSnipRequest('card', 'cycle')
  await corpus.sweep(store)
  await corpus.sweep(store)
  expect(records(corpus).map(r => [r.stage, r.version])).toEqual([['make_snip', 'unknown'], ['make_snip', 'shown']])
})

it('sweeps reconciled actions by original version and never makes a rating from them', async () => {
  const { store, corpus } = await setup()
  function action(id: string, kind: string, result: string, path?: string) {
    const item = { card_key: 'card', result }
    store.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(id, JSON.stringify({
      answer: { kind, recorded_at: at, items: [item], reconciled: result !== 'uncertain',
        approval: { items: [{ ...item, snip_version: 'frozen' }] } }, request: { path, snip_version: 'seen' },
    }))
  }
  action('accept', 'approve', 'uncertain')
  action('skip', 'skip', 'skipped', 'later')
  action('send', 'skip', 'skipped', 'request_changes')
  await corpus.sweep(store)
  store.db.exec("UPDATE operations SET payload=json_set(payload,'$.answer.reconciled',1,'$.answer.items[0].result','accepted') WHERE operation_id='accept'")
  await new Corpus(corpus.root).sweep(store)
  expect(records(corpus).map(r => [r.stage, r.version, r.quality])).toEqual([
    ['skip', 'seen', 'unrated'], ['send_back', 'seen', 'unrated'], ['accept_work', 'frozen', 'unrated'],
  ])
})

it('excludes secrets before persistence, groups related cards, pairs real corrections and explicit remake ratings only', async () => {
  const { root, store, corpus } = await setup()
  await corpus.ingest(attempt)
  await corpus.ingest(attempt)
  const revised = { ...attempt, stage: 'correction', parent: attempt.id, version: 'second',
    payload: { ...attempt.payload, originalVersion: 'first', raw: 'Red.', final: 'Red.' } }
  await expect(corpus.ingest(revised)).rejects.toThrow('ID')
  await corpus.ingest({ ...revised, id: 'revised' })
  await corpus.ingest({ ...attempt, id: 'related', card: 'other', version: 'third',
    payload: { ...attempt.payload, related: ['card'] } })
  const bad = sanitize({ ...attempt, id: 'secret', payload: { ...attempt.payload, token: 'hidden',
    raw: 'Cookie: sid=dummy\nme@example.invalid\nghp_1234567890abcdefghijkl' } })
  expect(JSON.stringify(bad)).not.toMatch(/hidden|dummy|me@|ghp_/)
  expect(bad.omissions.length).toBeGreaterThan(0)
  await corpus.ingest(bad)
  const feedback = (id: string, version: string, kind: string, data: unknown) =>
    store.db.prepare("INSERT INTO snip_feedback_events VALUES(NULL,?,?,?,'owner','snip',?,'card',?,?,1)").run(id, version, at, version, kind, JSON.stringify(data))
  feedback('a', 'first', 'rating', { value: 'down' })
  feedback('b', 'second', 'rating', { value: 'up' })
  feedback('c', 'first', 'remake', { state: 'ready', new_subject_id: 'second' })
  await corpus.sweep(store)
  const dest = join(root, 'dataset')
  expect(await exportDataset(corpus, dest)).toMatchObject({ schema: 1, examples: 3, corrections: 1, preferences: 1 })
  const lines = (await readFile(join(dest, 'examples.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  expect(new Set(lines.map(r => r.split)).size).toBe(1)
  expect(lines.every(r => r.messages.length && r.target && r.provenance.hash)).toBe(true)
  feedback('d', 'first', 'rating', { value: null })
  await corpus.sweep(store)
  expect((await exportDataset(corpus, join(root, 'cleared'))).preferences).toBe(0)
})

it('resolves request references and rollout tool responses without importing unrelated logs', () => {
  const options = { card: 'sample', stage: 'writing' }
  function convert(rows: unknown[]) {
    return [...traceAttempts(rows.map(r => JSON.stringify(r)).join('\n'), options)]
  }
  const messages = [{ role: 'user', content: 'question' }]
  const raw = [{ type: 'text', text: 'answer' }]
  const claude = convert([
    { type: 'api-request-blob', hash: 'h', message: messages[0] },
    { type: 'api-request', id: 'a', timestamp: at, keep: 0, tail: ['h'] },
    { type: 'assistant', requestRef: 'a', timestamp: at, message: { id: 'x', content: raw } },
  ])
  expect(claude[0]?.payload).toMatchObject({ messages, raw, partial: true })
  const rollout = convert([
    { type: 'session_meta', payload: { id: 's', cwd: 'irrelevant' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'fact' } },
    { type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: raw } },
    { type: 'token_usage_record', timestamp: at, payload: { response_id: 'r' } },
  ])
  expect(rollout[0]?.payload.messages).toMatchObject([{ output: 'fact' }])
  expect(JSON.stringify(rollout)).not.toContain('irrelevant')
})

it('keeps malformed attempts but excludes them and unmatched edits from pairs', async () => {
  const { corpus, root } = await setup()
  await corpus.ingest(attempt)
  for (const [i, patch] of [{ messages: [null] }, { model: 1 }, { tools: [null] }, { raw: ' ' },
    { final: {} }, { system: 1 }, { parameters: [] }, { messages: [{ role: 'bad', content: 'text' }] }].entries()) {
    await corpus.ingest({ ...attempt, id: String(i), payload: { ...attempt.payload, ...patch } })
  }
  await corpus.ingest({ ...attempt, id: 'time', end: 'invalid' })
  await corpus.ingest({ ...attempt, id: 'early', end: '2025-01-01T00:00:00Z' })
  await corpus.ingest({ ...attempt, id: 'edit', parent: attempt.id, stage: 'correction',
    payload: { ...attempt.payload, final: 'edit', originalVersion: 'another' } })
  expect(await exportDataset(corpus, join(root, 'export'))).toMatchObject({ records: 12, examples: 2, corrections: 0 })
})

it('redacts nested credentials, rejects disguised binary and groups packet relations', async () => {
  const { corpus, root } = await setup()
  const secret = 'a'.repeat(40)
  await corpus.ingest({ ...attempt, payload: { ...attempt.payload, context: {
    packet: { related_cards: [{ key: 'AAA' }] }, result: [{ TINSTAR_INSTALL_TOKEN: secret }],
  } } })
  await corpus.ingest({ ...attempt, id: 'other', version: 'other' })
  expect(JSON.stringify(records(corpus))).not.toContain(secret)
  for (const bytes of [Buffer.from('TINSTAR_INSTALL_TOKEN=' + secret), Buffer.from('x\0' + secret), Buffer.from([255, 0])]) {
    await expect(corpus.object(sha(bytes), bytes)).rejects.toThrow()
  }
  await exportDataset(corpus, join(root, 'dataset'))
  expect(JSON.parse(await readFile(join(root, 'dataset/examples.jsonl'), 'utf8')).provenance.group).toBe('AAA')
})

it('separates tool calls from later results and skips private-only responses', () => {
  const rows = [
    { type: 'session_meta', payload: { id: 'one' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'question' } },
    { type: 'response_item', timestamp: at, payload: { type: 'function_call', call_id: 'a', name: 'read' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'a', output: 'fact' } },
    { type: 'token_usage_record', timestamp: at, payload: {} },
    { type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: 'answer' } },
  ]
  const convert = (items: unknown[]) => [...traceAttempts(items.map(r => JSON.stringify(r)).join('\n'), { card: 'c', stage: 's' })]
  const calls = convert(rows)
  expect(calls[0]?.payload.messages).toEqual([{ role: 'user', content: 'question' }])
  expect(calls[1]?.payload.messages).toMatchObject([{ role: 'user' }, { type: 'function_call' }, { output: 'fact' }])
  expect(convert([{ type: 'user', message: { content: 'question' } },
    { type: 'assistant', message: { content: [{ type: 'thinking' }] } }])).toEqual([])
})

it('stores malformed content blocks but exports only supported shapes', async () => {
  const { root, corpus } = await setup()
  const valid = [{ type: 'text', text: 'Look up the colour' },
    { type: 'tool_use', id: 'lookup', name: 'read', input: { tile: 1 } },
    { type: 'tool_result', tool_use_id: 'lookup', content: [{ type: 'text', text: 'blue' }] }]
  const payload = (blocks: unknown[]) => ({ ...attempt.payload,
    messages: [{ role: 'assistant', content: blocks }] })
  await corpus.ingest({ ...attempt, payload: payload(valid) })
  const bad = [
    payload([{ type: 'text', text: { value: 1 } }]),
    payload([{ ...valid[1], name: 3 }]),
    payload([{ ...valid[1], input: 'bad' }]),
    payload([{ ...valid[2], content: [{ type: 'text', text: 3 }] }]),
    payload([{ type: 'image_url', image_url: { url: 3 } }]),
    payload([{ type: 'image', source: { type: 'url', url: 1 } }]),
    payload([{ type: 'function_call_output', call_id: 'a', output: 1 }]),
    { ...attempt.payload, system: [{ type: 'text', text: true }] },
    { ...attempt.payload, instructions: [{ type: 'unknown', text: 'bad' }] },
  ]
  for (const [i, value] of bad.entries()) await corpus.ingest({ ...attempt, id: 'bad-' + i, payload: value })
  expect(await exportDataset(corpus, join(root, 'dataset'))).toMatchObject({ records: bad.length + 1, examples: 1 })
  expect(records(corpus).filter(row => row.eligible).map(row => row.id)).toEqual([attempt.id])
})

it('cleans prior placement history without changing its sweep position', async () => {
  const { root, store, corpus } = await setup()
  store.db.exec(`DROP TABLE placement_history;
    CREATE TABLE placement_history(seq INTEGER PRIMARY KEY, version TEXT, attempt TEXT, request TEXT, verdict_json TEXT, packet_json TEXT)`)
  const sensitive = 'TINSTAR_INSTALL_TOKEN=' + 'b'.repeat(40)
  store.db.prepare('INSERT INTO placement_history VALUES(7,?,?,?,?,?)').run('v', 'attempt', sensitive,
    JSON.stringify({ logged_at: at, line: sensitive, comments_read: ['old comment'] }),
    JSON.stringify({ packet: { card_key: 'c', packet_version: 'p', review_cycle_id: 'cycle', evidence: [] },
      media: ['old media'], facts: { description: sensitive } }))
  const reopened = new TinsnipsStore(join(root, 'store.sqlite'))
  try {
    const row = reopened.db.prepare('SELECT * FROM placement_history').get()
    expect(row?.seq).toBe(7)
    expect(JSON.stringify(row)).not.toMatch(/b{40}|old comment|old media/)
    await corpus.sweep(reopened)
    expect(records(corpus)[0]).toMatchObject({ stage: 'placement', card: 'c', parent: 'attempt', version: 'v' })
  } finally { reopened.close() }
})

it('keeps the displayed ID through feedback, remake placement, corpus sweep and export', async () => {
  const { store, corpus, root } = await setup()
  const version = { snip_version: attempt.version!, card_key: attempt.card, review_cycle_id: 'cycle',
    packet_version: 'revision', result_version: 'result', text: 'Tile', clip_sha256: null }
  const original = { type: 'summary', version } as const
  await corpus.ingest(attempt)
  saveFeedback(store.db, original, [
    { event_id: 'rating', kind: 'rating', payload: { value: 'down' } },
    { event_id: 'reason', kind: 'categories', payload: { taxonomy: 1, ids: ['jargon'] } },
    { event_id: 'comment', kind: 'text', payload: { text: 'Use ordinary words' } },
  ])
  saveRecording(store.db, original, 'job', 'Sample')
  saveFeedback(store.db, original, [
    { event_id: 'request', kind: 'remake', payload: { state: 'requested' } },
  ])
  const cutoff = store.db.prepare(`SELECT json_extract(payload,'$.feedback_seq') AS seq FROM snip_feedback_events
    WHERE event_id='request'`).get()
  expect(cutoff).toEqual(store.db.prepare("SELECT seq FROM snip_feedback_events WHERE event_id='comment'").get())
  const result = finishRemake(store.db, tinsnipsPlaceRequestSchema.parse({
    card_key: attempt.card, place: 'individual', line: 'Red', remake_request_id: 'request',
  }), at, null)
  const next = saveFeedback(store.db, original, []).remake!.subject!
  if (next.type === 'group') throw new Error('Expected individual remake')
  expect(next.version.snip_version).toBe(result.new_subject_id)
  expect(next.version.snip_version).not.toBe(version.snip_version)
  await corpus.ingest({ ...attempt, id: 'after', version: next.version.snip_version,
    payload: { ...attempt.payload, final: 'Red' } })
  saveFeedback(store.db, next, [{ event_id: 'positive', kind: 'rating', payload: { value: 'up' } }])
  saveFeedback(store.db, { type: 'group', topic: 'Tiles', members: [version] },
    [{ event_id: 'group', kind: 'rating', payload: { value: 'down' } }])
  await corpus.sweep(store)
  const events = records(corpus).filter(r => r.kind === 'event')
  expect(events.filter(r => r.version === version.snip_version).map(r => r.stage))
    .toEqual(['rating', 'categories', 'text', 'transcript', 'remake', 'remake'])
  expect(events.find(r => r.stage === 'group_snapshot')?.payload.data)
    .toMatchObject({ members: [{ snipVersionId: version.snip_version }] })
  await corpus.ingest({ ...attempt, id: 'another-original', payload: { ...attempt.payload, final: 'Blue' } })
  const stats = quality(qualityRows(store.db, root), new URLSearchParams('days=0&type=summary'))
  const exported = await exportDataset(corpus, join(root, 'export'))
  expect(stats.dataset).toEqual({ examples: 3, pairs: 2 })
  expect(exported).toMatchObject({ examples: stats.dataset!.examples, preferences: stats.dataset!.pairs })
  const stale = saveFeedback(store.db, original, [{ event_id: 'again', kind: 'remake', payload: { state: 'requested' } }])
  expect(stale.remake).toMatchObject({ state: 'ready', subject: next })
  await corpus.sweep(store)
  expect(quality(qualityRows(store.db, root), new URLSearchParams('days=0&type=summary')).dataset?.pairs).toBe(2)
  expect((await exportDataset(corpus, join(root, 'after-stale-request'))).preferences).toBe(2)
})

const privateText = 'Vexa Q.+ at 42 North Glimmer Lane'
const sensitive = { ...attempt, payload: { ...attempt.payload,
  messages: [{ role: 'user', content: privateText }], raw: privateText, final: privateText } }

it('omits literal private phrases and addresses before storage and excludes the attempt', async () => {
  const { corpus, root } = await setup()
  await mkdir(corpus.base)
  const file = join(corpus.base, 'private-words.txt')
  await writeFile(file, '\nVexa Q.+\n')
  await corpus.ingest(sensitive)
  const db = corpus.open()
  try {
    const row = JSON.parse(String(db.prepare('SELECT payload FROM records').get()!.payload))
    expect(row.payload).toMatchObject({ messages: [{ content: '[omitted] at [omitted]' }],
      raw: '[omitted] at [omitted]', final: '[omitted] at [omitted]' })
    expect(row.omissions).toEqual(expect.arrayContaining(['/payload/messages/0/content', '/payload/raw', '/payload/final']))
    expect(row.eligible).toBe(false)
  } finally { db.close() }
  expect((await exportDataset(corpus, join(root, 'export'))).examples).toBe(0)
  await writeFile(file, 'May Quibble\n')
  const text = 'May we continue? may Quibble, éMay Quibble, May Quibble2.'
  await corpus.ingest({ ...attempt, id: 'sentence', payload: { ...attempt.payload, final: text, raw: 'May Quibble' } })
  expect(records(corpus)[1]!.payload).toMatchObject({ final: text, raw: '[omitted]' })
})

it('recognizes text-only replays after removing a private name from the list', async () => {
  const { corpus } = await setup()
  await mkdir(corpus.base)
  const file = join(corpus.base, 'private-words.txt')
  const input = { ...attempt, payload: { ...attempt.payload, final: 'Vexa Quibble' } }
  await corpus.ingest(input)
  await writeFile(file, 'Vexa Quibble')
  await corpus.reclean()
  const second = { ...input, id: 'second' }
  const saved = await corpus.ingest(second)
  await rm(file)
  expect(await corpus.ingest(second)).toEqual(saved)
  await corpus.ingest(input)
  expect(records(corpus).map(row => row.payload.final)).toEqual(['[omitted]', '[omitted]'])
})

it('recleans shared text objects once and accepts an original replay without the old bytes', async () => {
  const { corpus } = await setup()
  const bytes = Buffer.from('Vexa Quibble')
  const hash = sha(bytes)
  await corpus.object(hash, bytes)
  const input = { ...attempt, assets: [{ role: 'caption', hash, restricted: false }],
    payload: { ...attempt.payload, raw: bytes.toString(), final: '42 North Glimmer Lane' } }
  await corpus.ingest(input)
  await corpus.ingest({ ...input, id: 'second' })
  await writeFile(join(corpus.base, 'private-words.txt'), bytes)
  expect(await corpus.reclean(true)).toEqual({ scanned: 2, records: 2, objects: 1 })
  expect(records(corpus)[0]!.payload.raw).toBe(bytes.toString())
  expect(await corpus.reclean()).toEqual({ scanned: 2, records: 2, objects: 1 })
  expect(await corpus.reclean()).toEqual({ scanned: 2, records: 0, objects: 0 })
  await expect(readFile(join(corpus.objects, hash))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(corpus.objects, sha('[omitted]')), 'utf8')).toBe('[omitted]')
  await corpus.ingest(input)
  for (const row of records(corpus)) {
    expect(row).toMatchObject({ eligible: false, payload: { raw: '[omitted]' }, assets: [{ hash: sha('[omitted]') }] })
    expect(row.omissions).toContain('omitted asset data caption')
  }
})

it('keeps captures in the outbox until the private list is readable', async () => {
  const { corpus, root } = await setup()
  const file = join(corpus.base, 'private-words.txt')
  await mkdir(file, { recursive: true })
  const caption = join(root, 'caption')
  await writeFile(caption, privateText)
  corpus.enqueue(sensitive, { caption })
  await corpus.sweep()
  expect(corpus.health.outbox).toBe(1)
  expect(corpus.health.lastFailure).toContain('EISDIR')
  expect(records(corpus)).toHaveLength(0)
  await rm(file, { recursive: true })
  await writeFile(file, 'Vexa Q.+')
  await corpus.sweep()
  expect(corpus.health.outbox).toBe(0)
  expect(records(corpus)[0]).toMatchObject({ payload: { raw: '[omitted] at [omitted]' },
    assets: [{ hash: sha('[omitted] at [omitted]') }] })
})

it('cleans feedback in the corpus while keeping the original review comment', async () => {
  const { store, corpus } = await setup()
  const file = join(corpus.base, 'private-words.txt')
  await mkdir(file, { recursive: true })
  const subject = { type: 'summary', version: { card_key: attempt.card, review_cycle_id: 'cycle',
    result_version: 'result', packet_version: null, text: 'Tile', clip_sha256: null } } as const
  const comment = { event_id: 'comment', kind: 'text', payload: { text: privateText } } as const
  saveFeedback(store.db, subject, [comment])
  await corpus.sweep(store)
  expect(records(corpus)).toHaveLength(0)
  await rm(file, { recursive: true })
  await writeFile(file, 'Vexa Q.+')
  await corpus.sweep(store)
  saveFeedback(store.db, subject, [comment])
  await corpus.sweep(store)
  expect(records(corpus)).toMatchObject([{ stage: 'text', payload: { data: { text: '[omitted] at [omitted]' } } }])
  expect(saveFeedback(store.db, subject, []).text).toBe(privateText)
})

const display = { type: 'summary', version: { card_key: attempt.card, review_cycle_id: 'cycle',
  packet_version: 'revision', result_version: 'placed', text: 'A blue tile.', clip_sha256: null } } as const

it('counts a placed writing attempt once before and after display', async () => {
  const { store, corpus, root } = await setup()
  await corpus.ingest({ ...attempt, version: 'unknown' })
  await corpus.ingest({ schema: 1, kind: 'event', id: 'placement', parent: attempt.id, card: attempt.card,
    stage: 'placement', outcome: 'placed', version: display.version.result_version, at, payload: {} })
  const read = () => quality(qualityRows(store.db, root), new URLSearchParams('days=0&type=summary&model=test'))
  expect(read()).toMatchObject({ generated: 1, shown: 0, rated: 0, dataset: { examples: 1 } })
  saveFeedback(store.db, display, [{ kind: 'rating', event_id: 'vote', payload: { value: 'up' } }])
  expect(read()).toMatchObject({ generated: 1, shown: 1, rated: 1 })
})

it('counts a placement without a writer once alongside a rated version', async () => {
  const { store, corpus, root } = await setup()
  saveFeedback(store.db, { ...display, version: { ...display.version, result_version: 'other' } },
    [{ kind: 'rating', event_id: 'vote', payload: { value: 'up' } }])
  await corpus.ingest({ schema: 1, kind: 'event', id: 'placement', card: attempt.card,
    stage: 'placement', outcome: 'placed', version: display.version.result_version, at, payload: {} })
  const read = () => quality(qualityRows(store.db, root), new URLSearchParams('days=0&type=summary'))
  expect(read()).toMatchObject({ generated: 2, shown: 1, rated: 1 })
  saveFeedback(store.db, display, [])
  expect(read()).toMatchObject({ generated: 2, shown: 2, rated: 1 })
})

it('matches a later writer to a placement before and after display', async () => {
  const { store, corpus, root } = await setup()
  await corpus.ingest({ schema: 1, kind: 'event', id: 'placement', card: attempt.card,
    stage: 'placement', outcome: 'placed', version: display.version.result_version, at, payload: {} })
  await corpus.ingest({ ...attempt, payload: { ...attempt.payload, displayedText: display.version.text,
    cycle: display.version.review_cycle_id, resultVersion: display.version.result_version } })
  const read = () => quality(qualityRows(store.db, root), new URLSearchParams('days=0&type=summary'))
  expect(read()).toMatchObject({ generated: 1, shown: 0, models: ['test'] })
  saveFeedback(store.db, display, [{ kind: 'rating', event_id: 'vote', payload: { value: 'up' } }])
  expect(read()).toMatchObject({ generated: 1, shown: 1, rated: 1, models: ['test'] })
})

it('uses placement time until display when the writer date is invalid', async () => {
  const { store, corpus, root } = await setup()
  await corpus.ingest({ ...attempt, at: 'invalid', version: 'unknown' })
  await corpus.ingest({ schema: 1, kind: 'event', id: 'placement', parent: attempt.id, card: attempt.card,
    stage: 'placement', outcome: 'placed', version: display.version.result_version, at, payload: {} })
  const read = () => quality(qualityRows(store.db, root), new URLSearchParams('days=7&type=summary&model=test'), Date.parse(at))
  expect(read().generated).toBe(1)
  saveFeedback(store.db, display, [])
  store.db.prepare('UPDATE snip_versions SET shown=?').run('2026-01-10T00:00:00Z')
  expect(read().generated).toBe(0)
})

it.each(['invalid', '2026-01-01T10:00:00+99:99'])('uses display time for invalid writing date %s in both quality views', async date => {
  const { store, corpus, root } = await setup()
  await corpus.ingest({ ...attempt, version: snipVersionId(display.version), at: date })
  saveFeedback(store.db, display, [
    { kind: 'rating', event_id: 'vote', payload: { value: 'down' } },
    { kind: 'categories', event_id: 'reason', payload: { ids: ['jargon'], taxonomy: 1 } },
  ])
  store.db.prepare('UPDATE snip_versions SET created=?').run('2000-01-01T00:00:00Z')
  const rows = qualityRows(store.db, root)
  const filters = new URLSearchParams('days=7&type=summary&model=test')
  const now = Date.now()
  expect(quality(rows, filters, now).rated).toBe(1)
  expect(proposal(rows, 7, 1, now).proposals).toHaveLength(1)
  const later = now + 8 * 86400000
  expect(quality(rows, filters, later).rated).toBe(0)
  expect(proposal(rows, 7, 1, later).proposals).toHaveLength(0)
})

it.each(['automatic', 'deleted', 'confirmed'])('checks training eligibility for %s transcript provenance', state => {
  const row = sanitize({ ...attempt, stage: 'transcript', payload: { ...attempt.payload, data: { state } } })
  expect(row.eligible).toBe(state === 'confirmed')
})
