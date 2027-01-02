import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { tinsnipsCardOkSchema, tinsnipsErrorSchema } from '../../../shared/tinsnipsApi'
import { discardBody } from '../../api/readBody'
import type { JiraAttachmentSummary } from '../../reconciliation/jiraWork'
import { SNIP_CLIP_MAX_BYTES } from '../upload'
import { makeInventedPacket, removePlaceRoots, setupPlaceEnv } from './placeEnv'

const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic ? ffmpegStatic : 'ffmpeg'
let media: string
let clip: Buffer
const make = (name: string, size: string, seconds: number, codec: string[] = ['-c:v', 'libx264']) => {
  const path = join(media, name)
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=s=${size}:r=5:d=${seconds}`,
    '-f', 'lavfi', '-i', `anullsrc=r=44100:cl=mono:d=${seconds}`, '-shortest', ...codec, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', path])
  return readFileSync(path)
}
beforeAll(async () => {
  media = await mkdtemp(join(tmpdir(), 'snip-upload-media-'))
  clip = make('good.mp4', '160x200', 16)
})
afterAll(() => rm(media, { recursive: true, force: true }))
afterEach(async () => { vi.restoreAllMocks(); await removePlaceRoots() })

const captions = 'WEBVTT\n\n00:00.000 --> 00:04.000\nThe reserve now shows.\n\n00:04.000 --> 00:15.500\nAccept this?\n'
const text = {
  card: 'DEMO-901', title: 'The tile shows the battery reserve', question: 'Accept this?',
  asked: 'Show the battery reserve on the summary tile.', got: 'The tile shows the reserve in percent.',
  missing: 'It was tried on a sample site only.', more: 'The number updates every minute.', where: 'The sample dashboard, recorded today.',
  destination: 'Waiting for Prod Release', read_at: '2026-12-27T10:10:00Z',
}
const { title, question, asked, got, missing, more, where, card: key, destination, read_at } = text
const single = { card: key, place: 'individual', title, question, asked, got, missing, more, where, destination, read_at }
const bulk = { card: key, place: 'bulk', topic: 'Battery tiles', line: 'The tile now shows the reserve in percent.', destination: 'Done', read_at }
type Env = Awaited<ReturnType<typeof setupPlaceEnv>>
type Parts = { clip?: Buffer; captions?: string; snip?: unknown }
async function send(env: Env, parts: Parts = {}, token: string | null = env.token) {
  const form = new FormData()
  const all = { clip, captions, snip: text, ...parts }
  if (all.clip) form.append('clip', new Blob([new Uint8Array(all.clip)]), 'DEMO-901.mp4')
  if (all.captions !== undefined) form.append('captions', new Blob([all.captions]), 'DEMO-901.vtt')
  if (all.snip !== undefined) form.append('snip', new Blob([typeof all.snip === 'string' ? all.snip : JSON.stringify(all.snip)]), 'DEMO-901.json')
  const res = await fetch(env.base + 'upload', { method: 'POST', body: form, headers: token ? { Authorization: `Bearer ${token}` } : {} })
  return { status: res.status, json: await res.json() }
}
/** Sends one file in 50 steps over a plain socket, and says which part was sent when the answer came. */
function sendSlowly(url: string, token: string | null, field: string, size: number) {
  const { host, port, pathname } = new URL(url)
  const form = Buffer.from(`--cut\r\nContent-Disposition: form-data; name="${field}"; filename="a"\r\n\r\n${'x'.repeat(size)}\r\n--cut--\r\n`)
  return new Promise<{ status?: string; body: string; sentWhenAnswered: number }>((resolve, reject) => {
    const socket = connect(Number(port), '127.0.0.1')
    let body = ''
    let sent = 0
    let sentWhenAnswered = 0
    socket.on('data', data => {
      body += data
      sentWhenAnswered ||= Math.min(1, sent / form.length)
      if (body.includes('"ok":')) { socket.destroy(); resolve({ status: body.split(' ')[1], body, sentWhenAnswered }) }
    })
    socket.on('error', reject)
    socket.on('close', () => reject(new Error(`Closed after ${sent} of ${form.length} bytes`)))
    socket.write([`POST ${pathname} HTTP/1.1`, `Host: ${host}`, 'Content-Type: multipart/form-data; boundary=cut', `Content-Length: ${form.length}`,
      ...token ? [`Authorization: Bearer ${token}`] : [], '', ''].join('\r\n'))
    const step = Math.ceil(form.length / 50)
    const next = () => {
      if (sent >= form.length || socket.destroyed) return
      socket.write(form.subarray(sent, sent += step))
      setTimeout(next, 5)
    }
    next()
  })
}
const stored = (env: Env) => { try { return readdirSync(join(env.root, 'prepared-clips')) } catch { return [] } }
async function withEnv(run: (env: Env) => Promise<void>, ...args: Parameters<typeof setupPlaceEnv>) {
  const env = await setupPlaceEnv(...args)
  try { await run(env) } finally { await env.close() }
}
const card = async (env: Env) => {
  await env.ownerCall('queue?scope=live&wait=1')
  return tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-901?scope=live')).json).data
}

describe('POST /api/tinsnips/upload', () => {
  it('puts a finished Snip with its clip on the page in one call', () => withEnv(async env => {
    const sent = await send(env)
    expect(sent.json).toMatchObject({ ok: true, data: { card_key: 'DEMO-901', place: 'individual' } })
    const shown = await card(env)
    expect(shown.prepared_title).toBe(text.title)
    expect(shown.chapters[0]).toMatchObject({ voice_available: true, media_url: '/api/tinsnips/media/DEMO-901/prepared' })
    expect(shown.chapters[0]!.captions.map(item => item.text)).toEqual(['The reserve now shows.', 'Accept this?'])
    expect(env.liveStore.latestVerdict('DEMO-901')).toMatchObject({
      recommendation: { destination: 'Waiting for Prod Release' },
      owner_note: { asked_for: text.asked, got: text.got, not_perfect: text.missing, looking_at: text.where, more: text.more, question: 'Accept this?' },
    })
    const played = await fetch(env.base + 'media/DEMO-901/prepared', { headers: { 'Tailscale-User-Login': 'owner' } })
    expect(Buffer.from(await played.arrayBuffer()).equals(clip)).toBe(true)
  }, [makeInventedPacket()]))

  it('answers a repeat without placing again, also after the card was taken off', () => withEnv(async env => {
    const [first, second] = await Promise.all([send(env), send(env)])
    const at = first.json.data.logged_at
    expect(second.json.data).toMatchObject({ logged_at: at, repeated: true, on_page: true })
    expect((await env.placeCall({ card_key: 'DEMO-901', place: 'off' })).status).toBe(200)
    expect((await send(env)).json.data).toMatchObject({ logged_at: at, repeated: true, on_page: false })
    expect(env.liveStore.placedCardKeys()).toEqual([])
  }, [makeInventedPacket()]))

  it('replaces the Snip when the text changes', () => withEnv(async env => {
    await send(env)
    expect((await send(env, { snip: { ...text, title: 'A clearer title' } })).status).toBe(200)
    expect((await card(env)).prepared_title).toBe('A clearer title')
  }, [makeInventedPacket()]))

  it.each([null, 'wrong'])('refuses the token %s and stores nothing', token => withEnv(async env => {
    expect((await send(env, {}, token)).status).toBe(401)
    expect(stored(env)).toEqual([])
  }, [makeInventedPacket()]))

  const long = 'word '.repeat(21).trim()
  it.each<[string, Parts, number, RegExp]>([
    ['a missing file', { captions: undefined }, 400, /Missing or empty: captions/],
    ['broken JSON', { snip: '{' }, 400, /not valid JSON/],
    ['an unknown field', { snip: { ...text, link: 'x' } }, 400, /link/],
    ['a missing honest line', { snip: { ...text, missing: undefined } }, 400, /missing: /],
    ['another question', { snip: { ...text, question: 'OK?' } }, 400, /question: /],
    ['too many words', { snip: { ...text, asked: long, got: long } }, 400, /42 words together\. The limit is 40/],
    ['captions in another format', { captions: '1\n00:00:00,000 --> 00:00:02,000\nHi\n' }, 400, /no WebVTT captions/],
    ['captions past the end', { captions: 'WEBVTT\n\n00:00.000 --> 00:40.000\nHi\n' }, 400, /past the end/],
    ['a file that is no video', { clip: Buffer.from('not a video') }, 400, /not a complete MP4/],
    ['a clip that is too large', { clip: Buffer.alloc(SNIP_CLIP_MAX_BYTES + 1) }, 413, /larger than 10 MB/],
    ['captions that are too large', { captions: 'x'.repeat(70_000) }, 413, /captions file is larger than 64 KB/],
    ['a card that is not in review', { snip: { ...text, card: 'DEMO-999' } }, 409, /not in review/],
    ['a card that changed after it was read', { snip: { ...text, read_at: '2026-12-27T09:00:00Z' } }, 409, /newer than read_at/],
  ])('refuses %s with a reason and leaves nothing behind', (_name, parts, status, reason) => withEnv(async env => {
    const sent = await send(env, parts)
    expect(sent.status).toBe(status)
    expect(tinsnipsErrorSchema.parse(sent.json).error.message).toMatch(reason)
    expect(stored(env)).toEqual([])
    expect(env.liveStore.placedCardKeys()).toEqual([])
  }, [makeInventedPacket()]))

  // The answer must wait for the sender. A server that answers first closes the connection under it.
  it.each<[string, string | null, string, number, string]>([
    ['no token', null, 'clip', 200_000, '401'],
    ['a wrong token', 'wrong', 'clip', 200_000, '401'],
    ['captions that are too large', 'right', 'captions', 200_000, '413'],
    ['a file that does not belong', 'right', 'other', 200_000, '400'],
  ])('lets a slow sender finish before it refuses %s', (_name, token, field, size, status) => withEnv(async env => {
    const answer = await sendSlowly(env.base + 'upload', token === 'right' ? env.token : token, field, size)
    expect(answer).toMatchObject({ status, sentWhenAnswered: 1 })
    expect(answer.body).toMatch(/"ok":false/)
  }, [makeInventedPacket()]))

  it.each([{ bytes: 50_000, ms: 60_000 }, { bytes: 1e9, ms: 100 }])('stops reading a refused request at %o', async limits => {
    const server = createServer((req, res) => void discardBody(req, limits).then(() => { res.writeHead(401); res.end('{"ok":false}') }))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      expect((await sendSlowly(`http://127.0.0.1:${port}/`, null, 'clip', 2_000_000)).sentWhenAnswered).toBeLessThan(1)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('refuses the wrong shape, length and codec and a cut-off file', () => withEnv(async env => {
    const reasons: string[] = []
    for (const bad of [
      make('wide.mp4', '200x160', 16), make('short.mp4', '160x200', 5), make('long.mp4', '160x200', 40),
      make('old.mp4', '160x200', 16, ['-c:v', 'mpeg4']),
      make('fast.mp4', '160x200', 16, ['-c:v', 'libx264', '-movflags', '+faststart']).subarray(0, -20_000),
    ]) reasons.push((await send(env, { clip: bad, captions: 'WEBVTT\n\n00:00.000 --> 00:02.000\nHi\n' })).json.error?.message ?? 'accepted')
    expect(reasons).toEqual([
      expect.stringMatching(/200x160\. Use a 4:5/), expect.stringMatching(/5\.0 seconds long/), expect.stringMatching(/40\.0 seconds long/),
      expect.stringMatching(/uses mpeg4/), expect.stringMatching(/not a complete MP4/),
    ])
    expect(stored(env)).toEqual([])
  }, [makeInventedPacket()]), 30_000)

  it('passes on the hold of a card', () => withEnv(async env => {
    const sent = await send(env)
    expect(sent.status).toBe(409)
    expect(sent.json.error.message).toBe('Waits for a part')
  }, [makeInventedPacket()], undefined, { 'DEMO-901': 'Waits for a part' }))
})

describe('reviews without a clip', () => {
  const alone = (env: Env, snip: unknown) => send(env, { clip: undefined, captions: undefined, snip })

  it('puts a bulk pick in its topic', () => withEnv(async env => {
    expect((await alone(env, bulk)).json.data).toMatchObject({ card_key: 'DEMO-901', place: 'bulk' })
    const queue = (await env.ownerCall('queue?scope=live&wait=1')).json.data
    expect(queue.topics).toEqual([expect.objectContaining({ name: 'Battery tiles', cards: [expect.objectContaining({ line: bulk.line, destination: 'Done' })] })])
    expect(stored(env)).toEqual([])
  }, [makeInventedPacket()]))

  it('puts a single review on the page with its title and text', () => withEnv(async env => {
    expect((await alone(env, single)).json.data).toMatchObject({ card_key: 'DEMO-901', place: 'individual' })
    expect((await card(env)).owner_note).toMatchObject({ asked_for: asked, got, looking_at: where, not_perfect: missing, more })
    const queue = (await env.ownerCall('queue?scope=live&wait=1')).json.data
    expect(queue.cards).toEqual([expect.objectContaining({ card_key: 'DEMO-901', owner_note: expect.objectContaining({ got }) })])
    expect(stored(env)).toEqual([])
  }, [makeInventedPacket()]))

  it('leaves a waiting review alone unless the text says replace', () => withEnv(async env => {
    await send(env)
    const first = env.liveStore.placement('DEMO-901')!.logged_at
    const kept = await alone(env, bulk)
    expect([kept.status, kept.json.error.message]).toEqual([409, expect.stringMatching(/already waits for the owner/)])
    expect(env.liveStore.placement('DEMO-901')!.logged_at).toBe(first)
    expect((await alone(env, { ...bulk, replace: true })).status).toBe(200)
    expect((await alone(env, { ...bulk, replace: true })).json.data).toMatchObject({ repeated: true, on_page: true })
  }, [makeInventedPacket()]))

  it.each<[string, unknown, Parts, RegExp]>([
    ['a bulk pick with a doubt', { ...bulk, missing }, {}, /missing/],
    ['a bulk pick without a topic', { ...bulk, topic: undefined }, {}, /topic: /],
    ['a single review without proof', { ...single, where: undefined }, {}, /where: /],
    ['too many words', { ...single, got: 'word '.repeat(40) }, {}, /The limit is 40/],
    ['another place', { ...bulk, place: 'off' }, {}, /place: /],
    ['a clip next to a place', bulk, { clip, captions }, /has no clip/],
    ['a Snip that lost its clip', text, {}, /Missing or empty: clip, captions/],
  ])('refuses %s', (_name, snip, parts, reason) => withEnv(async env => {
    const sent = await send(env, { clip: undefined, captions: undefined, ...parts, snip })
    expect([sent.status, sent.json.error.message]).toEqual([400, expect.stringMatching(reason)])
    expect(env.liveStore.placedCardKeys()).toEqual([])
  }, [makeInventedPacket()]))
})

describe('Snips attached to the Jira card', () => {
  const at = (second: number) => `2026-12-27T11:00:0${second}.000Z`
  const file = (id: string, filename: string, bytes: Buffer, second: number, author_id = 'will-account'): JiraAttachmentSummary & { bytes: Buffer } =>
    ({ id, filename, mime_type: 'application/octet-stream', size: bytes.length, created_at: at(second), author: 'Will', author_id, bytes })
  const snipFiles = (snip: unknown = text) => [
    file('11', 'DEMO-901.mp4', clip, 1), file('12', 'DEMO-901.vtt', Buffer.from(captions), 2), file('13', 'DEMO-901.json', Buffer.from(JSON.stringify(snip)), 3)]

  /** The files show up as proof on the card and move its edit time, as they do in Jira. */
  function attach(env: Env, files: Array<JiraAttachmentSummary & { bytes: Buffer }>, uploaders: string[] = ['will-account'], editedAt = at(4)) {
    const config = join(env.root, 'config.json')
    const raw = JSON.parse(readFileSync(config, 'utf8'))
    writeFileSync(config, JSON.stringify({ ...raw, tinsnips: { ...raw.tinsnips, snip_uploaders: uploaders } }))
    const base = makeInventedPacket()
    const packet = { ...base, card_updated_at: editedAt, evidence: [...base.evidence, ...files.map(item => ({
      ...base.evidence[0]!, evidence_id: `att-${item.id}`, criterion_ids: [], captured_at: item.created_at!,
      source: { kind: 'jira_attachment' as const, id: item.id, url: null } }))] }
    env.liveCards.replace([packet])
    const jira = env.liveCards.jiraTarget
    const list = vi.spyOn(jira, 'listAttachments').mockResolvedValue(files)
    const read = vi.spyOn(jira, 'readAttachmentContent').mockImplementation(async (_card, id) => {
      const attachment = files.find(item => item.id === id)!
      return { attachment, content: attachment.bytes }
    })
    // The sample Jira cannot save notes. The operation ID makes the real one send each note once.
    const edit = vi.spyOn(jira, 'edit').mockImplementation(async input => ({ outcome: 'saved', operation_id: input.operation_id, card_id: input.card_id }) as unknown as Awaited<ReturnType<typeof jira.edit>>)
    return { list, read, edit, notes: () => edit.mock.calls.map(([input]) => input.note) }
  }

  it('is off until an uploader is named', () => withEnv(async env => {
    const jira = attach(env, snipFiles(), [])
    await env.api.uploads.pickUp()
    expect(jira.list).not.toHaveBeenCalled()
    expect(env.liveStore.placedCardKeys()).toEqual([])
  }, [makeInventedPacket()]))

  it('places the Snip once, answers on the card and keeps its own files out of the proof', () => withEnv(async env => {
    const jira = attach(env, snipFiles())
    await env.api.uploads.pickUp()
    expect(env.liveStore.placedCardKeys()).toEqual(['DEMO-901'])
    expect(env.liveStore.placement('DEMO-901')!.packet.evidence.map(item => item.evidence_id)).toEqual(['ev-1'])
    expect(jira.notes()).toEqual(['This Snip is on the TinSnips page.'])
    expect((await card(env)).prepared_title).toBe(text.title)

    // Taking it off is final for these files, also when the card changes or the server restarts.
    await env.placeCall({ card_key: 'DEMO-901', place: 'off' })
    ;(env.api.uploads as unknown as { looked: Map<string, unknown> }).looked.clear()
    await env.api.uploads.pickUp()
    expect(env.liveStore.placedCardKeys()).toEqual([])
    expect(jira.notes()).toHaveLength(1)
  }, [makeInventedPacket()]))

  it.each([['a bulk pick', bulk, 'This bulk pick is on the TinSnips page.'], ['a single review', single, 'This Snip is on the TinSnips page.']])(
    'places %s from its text file alone, also beside an older clip', (_name, snip, note) => withEnv(async env => {
      const files = snipFiles(snip)
      for (const attached of [files.slice(2), files]) {
        const jira = attach(env, attached)
        await env.api.uploads.pickUp()
        expect(jira.read).toHaveBeenCalledTimes(1)
        expect(jira.notes()).toEqual([note])
        expect(env.liveStore.placement('DEMO-901')!.packet.evidence.map(item => item.evidence_id)).toEqual(['ev-1'])
        vi.restoreAllMocks()
        env.liveStore.db.exec('DELETE FROM snip_uploads')
        await env.placeCall({ card_key: 'DEMO-901', place: 'off' })
        ;(env.api.uploads as unknown as { looked: Map<string, unknown> }).looked.clear()
      }
    }, [makeInventedPacket()]))

  it('reads files that Jira renamed because the card already has one with that name', () => withEnv(async env => {
    const renamed = snipFiles().map(item => ({ ...item, filename: item.filename.replace('.', ' (a046307d-a5ff-450e-9bf9-29c541c0bc60).') }))
    const older = { ...file('10', 'DEMO-901.mp4', Buffer.from('an earlier recording'), 0, 'somebody-else'), created_at: '2026-12-26T09:00:00Z' }
    const jira = attach(env, [older, ...renamed])
    await env.api.uploads.pickUp()
    expect(jira.read.mock.calls.map(([, id]) => id)).toEqual(['13', '11', '12'])
    expect(jira.notes()).toEqual(['This Snip is on the TinSnips page.'])
  }, [makeInventedPacket()]))

  it('ignores files from anybody else', () => withEnv(async env => {
    const jira = attach(env, snipFiles().map(item => ({ ...item, author_id: 'somebody-else' })))
    await env.api.uploads.pickUp()
    expect(jira.read).not.toHaveBeenCalled()
    expect(jira.notes()).toEqual([])
    expect(env.liveStore.placedCardKeys()).toEqual([])
  }, [makeInventedPacket()]))

  it.each<[string, () => Array<JiraAttachmentSummary & { bytes: Buffer }>, RegExp]>([
    ['a clip that is not there yet', () => snipFiles().slice(1), /Attach DEMO-901\.mp4 first and DEMO-901\.json last/],
    ['a text for another card', () => snipFiles({ ...text, card: 'DEMO-902' }), /names DEMO-902, but it is attached to DEMO-901/],
    ['a failed check', () => snipFiles({ ...text, title: 'x'.repeat(81) }), /title: /],
  ])('says once on the card why it refuses %s', (_name, files, reason) => withEnv(async env => {
    const jira = attach(env, files())
    await env.api.uploads.pickUp()
    await env.api.uploads.pickUp()
    expect(jira.notes()).toEqual([expect.stringMatching(reason)])
    expect(env.liveStore.placedCardKeys()).toEqual([])
  }, [makeInventedPacket()]))

  it('refuses a card that was edited after the files were attached', () => withEnv(async env => {
    const jira = attach(env, snipFiles(), undefined, '2026-12-27T12:00:00Z')
    await env.api.uploads.pickUp()
    expect(jira.notes()).toEqual([expect.stringMatching(/changed after read_at/)])
  }, [makeInventedPacket()]))

  it('repeats an unconfirmed note under the same operation ID and places the Snip once', () => withEnv(async env => {
    const jira = attach(env, snipFiles())
    jira.edit.mockResolvedValueOnce({ outcome: 'partially-saved' } as Awaited<ReturnType<typeof env.liveCards.jiraTarget.edit>>)
    await env.api.uploads.pickUp()
    const placedAt = env.liveStore.placement('DEMO-901')!.logged_at
    await env.api.uploads.pickUp()
    await env.api.uploads.pickUp()
    expect(jira.edit.mock.calls.map(([input]) => input.operation_id)).toEqual(['snip-upload-13', 'snip-upload-13'])
    expect(env.liveStore.placement('DEMO-901')!.logged_at).toBe(placedAt)
  }, [makeInventedPacket()]))

  it('tries again after a failed read without a note', () => withEnv(async env => {
    const jira = attach(env, snipFiles())
    jira.read.mockRejectedValueOnce(new Error('offline'))
    await env.api.uploads.pickUp()
    expect(jira.notes()).toEqual([])
    await env.api.uploads.pickUp()
    expect(env.liveStore.placedCardKeys()).toEqual(['DEMO-901'])
  }, [makeInventedPacket()]))
})
