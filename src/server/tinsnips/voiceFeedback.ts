import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { link, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { voiceBytes, voiceDay, type VoiceResult } from '../../shared/snipVoice'
import { fail, ok } from '../api/envelope'

// Clean up even when the speech service is stopped. The worker independently
// expires jobs while the web server is down. Neither discards an unread result.
function expire(dir: string, created: number) {
  const remaining = created + voiceDay - Date.now()
  if (remaining > 0) {
    setTimeout(() => expire(dir, created), remaining).unref()
    return
  }
  if (!existsSync(join(dir, 'ready'))) void rm(dir, { recursive: true, force: true }).catch(() => {})
  void rm(dir + '.closed', { force: true }).catch(() => {})
}

export async function restoreRecordingExpiry(root: string) {
  const jobs = join(root, 'tinsnips-voice', 'jobs')
  for (const id of await readdir(jobs).catch(() => [])) {
    if (/^\d{13}-[a-f0-9-]{36}$/.test(id)) expire(join(jobs, id), Number(id.slice(0, 13)))
  }
}

async function state(dir: string): Promise<VoiceResult> {
  if (existsSync(dir + '.closed')) return { state: 'expired' }
  if (existsSync(join(dir, 'ready'))) return { state: 'ready', text: await readFile(join(dir, 'ready'), 'utf8') }
  if (existsSync(join(dir, 'failed'))) return { state: 'failed' }
  return { state: existsSync(join(dir, 'audio')) ? 'waiting' : 'missing' }
}

// Publish only a complete recording. Concurrent retries cannot replace the first one.
async function upload(req: IncomingMessage, dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, randomUUID())
  const file = await open(temp, 'wx', 0o600)
  try {
    let bytes = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length
      if (bytes > voiceBytes) return false
      await file.writeFile(chunk)
    }
    if (!bytes || !req.complete) return false
    if ((await state(dir)).state === 'missing') {
      try {
        await link(temp, join(dir, 'audio'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    return true
  } finally {
    await file.close()
    await rm(temp, { force: true })
    if (existsSync(dir + '.closed')) await rm(dir, { recursive: true, force: true })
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
      expire(dir, created)
      if (Number(req.headers['content-length']) > voiceBytes || !await upload(req, dir)) {
        return fail(res, 'BAD_REQUEST', 'Empty or oversized recording', { headers, status: 413 })
      }
    }
    return ok(res, await state(dir), { headers })
  } catch {
    return fail(res, 'BACKEND_UNAVAILABLE', 'Recording unavailable', { headers })
  }
}
