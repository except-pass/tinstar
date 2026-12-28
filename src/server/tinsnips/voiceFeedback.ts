import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { feedbackSubject } from '../../shared/snipFeedback'
import { voiceBytes, voiceDay, type VoiceResult } from '../../shared/snipVoice'
import { fail, ok } from '../api/envelope'

// Clean up even when the speech service is stopped. The worker independently
// expires jobs while the web server is down. Neither discards an unread result.
function expire(dir: string, created: number): NodeJS.Timeout | undefined {
  const remaining = created + voiceDay - Date.now()
  if (remaining > 0) {
    return setTimeout(() => expire(dir, created), remaining).unref()
  }
  if (!existsSync(join(dir, 'ready'))) void rm(dir, { recursive: true, force: true }).catch(() => {})
  void rm(dir + '.closed', { force: true }).catch(() => {})
}

export async function restoreRecordingExpiry(root: string) {
  const jobs = join(root, 'tinsnips-voice', 'jobs')
  for (const id of await readdir(jobs).catch(() => [])) {
    const match = /^(?:\.upload-)?(\d{13})-[a-f0-9-]{36}$/.exec(id)
    if (match) expire(join(jobs, id), Number(match[1]))
  }
}

async function state(dir: string): Promise<VoiceResult> {
  if (existsSync(dir + '.closed')) return { state: 'expired' }
  if (existsSync(join(dir, 'ready'))) return { state: 'ready', text: await readFile(join(dir, 'ready'), 'utf8') }
  if (existsSync(join(dir, 'failed'))) return { state: 'failed' }
  return { state: existsSync(join(dir, 'audio')) ? 'waiting' : 'missing' }
}

// Match the feedback request budget without charging metadata against audio.
const maxSubjectBytes = 1_000_000

async function upload(req: IncomingMessage, dir: string, created: number) {
  const length = req.headers['x-voice-subject-bytes']
  const size = length === undefined ? 0 : Number(length)
  if (length !== undefined && (!Number.isSafeInteger(size) || size < 1)) return 400
  if (size > maxSubjectBytes || Number(req.headers['content-length']) > voiceBytes + size) return 413

  // Workers only pick up timestamp-prefixed names. Rename the complete pair
  // together so even simultaneous uploads cannot mix subjects and recordings.
  const temp = join(dir, '..', '.upload-' + created + '-' + randomUUID())
  await mkdir(temp, { recursive: true, mode: 0o700 })
  const stagingExpiry = expire(temp, created)
  try {
    const subject = Buffer.alloc(size)
    let offset = 0
    let bytes = 0
    const file = await open(join(temp, 'audio'), 'wx', 0o600)
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        const count = Math.min(size - offset, chunk.length)
        if (count) {
          chunk.copy(subject, offset, 0, count)
          offset += count
        }
        bytes += chunk.length - count
        if (bytes > voiceBytes) return 413
        if (chunk.length > count) await file.writeFile(chunk.subarray(count))
      }
    } finally {
      await file.close()
    }
    if (offset !== size) return 400
    if (!bytes || !req.complete) return 413
    if (size) {
      let parsed
      try {
        parsed = feedbackSubject.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(subject)))
      } catch {
        return 400
      }
      await writeFile(join(temp, 'subject.json'), JSON.stringify(parsed), { mode: 0o600 })
    }
    for (let attempt = 0; ; attempt++) {
      if (created + voiceDay <= Date.now() || existsSync(dir + '.closed')) return
      try {
        await rename(temp, dir)
        expire(dir, created)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
        if ((await state(dir)).state !== 'missing') break
        if (attempt) throw error
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (entry.isFile() && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(entry.name)) {
            await rm(join(dir, entry.name), { force: true })
          }
        }
      }
    }
    if (existsSync(dir + '.closed')) await rm(dir, { recursive: true, force: true })
  } finally {
    clearTimeout(stagingExpiry)
    await rm(temp, { recursive: true, force: true })
  }
}

export async function voiceFeedback(root: string, route: string, req: IncomingMessage, res: ServerResponse, headers: Record<string, string>) {
  const base = join(root, 'tinsnips-voice')
  const enabled = existsSync(join(base, 'installed'))
  if (route === 'voice' && req.method === 'GET') return ok(res, { enabled }, { headers })
  const match = /^voice\/(\d{13}-[a-f0-9-]{36})(?:\/(cancel|retry|ack))?$/.exec(route)
  if (!match || (req.method !== 'POST' && (req.method !== 'GET' || match[2]))) {
    return fail(res, 'BAD_REQUEST', 'Invalid recording request', { headers })
  }
  if (!enabled) return fail(res, 'BACKEND_UNAVAILABLE', 'Speech unavailable', { headers })
  const [, id, action] = match
  const dir = join(base, 'jobs', id!)
  const created = Number(id!.slice(0, 13))
  try {
    if (action === 'cancel' || action === 'ack') {
      // Keep only a short-lived tombstone so a delayed POST cannot resurrect audio.
      await writeFile(dir + '.closed', '', { mode: 0o600 })
      await rm(dir, { recursive: true, force: true })
      return ok(res, { state: 'expired' }, { headers })
    }
    const prior = await state(dir)
    if (prior.state === 'ready') return ok(res, prior, { headers })
    if (created > Date.now() + 60000 || created + voiceDay <= Date.now()) {
      return ok(res, { state: 'expired' }, { headers })
    }
    if (action === 'retry') await rm(join(dir, 'failed'), { force: true })
    else if (req.method === 'POST' && prior.state === 'missing') {
      const status = await upload(req, dir, created)
      if (status) return fail(res, 'BAD_REQUEST', status === 400 ? 'Invalid recording subject' : 'Empty or oversized upload', { headers, status })
    }
    return ok(res, await state(dir), { headers })
  } catch {
    return fail(res, 'BACKEND_UNAVAILABLE', 'Recording unavailable', { headers })
  }
}
