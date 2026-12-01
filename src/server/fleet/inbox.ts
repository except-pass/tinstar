import { spawn } from 'node:child_process'
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getConfigRoot } from '../configRoot'
import { log } from '../logger'
import type { HomeInboxTransport } from '../reconciliation/workWaitRuntime'
import type { AttentionType } from './attention'

export interface OutboxMessage {
  requestId: string
  sourceAnchor?: string
  decisionResolution?: { cardId: string; requestId: string; answerId: string }
  watchdogFinding?: never
  home: string
  kind: 'answer' | 'message'
  taskId: string | null
  decisionKey: string | null
  holdId: string | null
  cardType: AttentionType | null
  text: string
  sentAt?: number
}

type WatchdogReceipt = { requestId: string; home: string; watchdogFinding: true; pending?: Awaited<ReturnType<HomeInboxTransport['publish']>> }
type OutboxEntry = OutboxMessage | WatchdogReceipt

export type SubmitResult = { saved: boolean; error: string | null; canReceive: boolean | 'unknown' }
export type WatchdogDelivery = { saved: boolean; error: string | null; home: string | null; pending?: true }

export type ListedMessage = OutboxMessage & {
  state: 'unknown' | 'sending' | 'saved' | 'acknowledged' | 'done'
  announced: boolean | null
  reply: string | null
  canReceive: boolean | 'unknown'
}

interface Receipt {
  request_id?: string
  acknowledged?: boolean
  announced?: boolean | null
  reply?: { body?: string } | null
}

/** Runs one script from a First Mate home's bin with FM_HOME set to that home. */
export function runHomeScript(home: string, script: string, args: string[], input?: string, timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(join(home, 'bin', script), args, { env: { ...process.env, FM_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', settled = false, timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (timedOut && !stderr.trim()) stderr = 'The First Mate script timed out.'
      resolve({ code: code ?? 1, stdout, stderr })
    })
    child.stdin.on('error', () => { /* child failure is reported by close */ })
    child.stdin.end(input)
  })
}

function inbox(home: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return runHomeScript(home, 'fm-inbox.sh', args, input)
}

async function readiness(home: string): Promise<boolean | 'unknown'> {
  const ready = await inbox(home, ['ready'])
  if (ready.code) throw new Error(ready.stderr)
  return (JSON.parse(ready.stdout) as { can_receive?: boolean | 'unknown' }).can_receive ?? 'unknown'
}

async function observe(home: string): Promise<{ receipts: Receipt[]; canReceive: boolean | 'unknown' } | null> {
  try {
    const [receipts, canReceive] = await Promise.all([inbox(home, ['receipts', '--all-pending', '--all-handled']), readiness(home)])
    if (receipts.code) throw new Error(receipts.stderr)
    const parsed = JSON.parse(receipts.stdout) as { pending?: Receipt[]; handled?: Receipt[] }
    return { receipts: [...(parsed.pending ?? []), ...(parsed.handled ?? [])], canReceive }
  } catch { return null }
}

/** Tin Star remembers unfinished submissions; First Mate receipts decide what was saved and read. */
export class FleetOutbox {
  private readonly path = join(getConfigRoot(), 'fleet-outbox.json')
  private messages: OutboxEntry[] | null = null
  private writing: Promise<unknown> = Promise.resolve()

  private async load(): Promise<OutboxEntry[]> {
    if (this.messages) return this.messages
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as unknown
      this.messages = Array.isArray(data) ? data as OutboxEntry[] : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.messages = []
    }
    return this.messages
  }

  private async write(messages: OutboxEntry[]): Promise<void> {
    await mkdir(getConfigRoot(), { recursive: true })
    const temp = `${this.path}.${randomUUID()}.tmp`
    await writeFile(temp, JSON.stringify(messages), { mode: 0o600 })
    await rename(temp, this.path)
  }

  private queue<T>(task: () => Promise<T>): Promise<T> {
    const action = this.writing.then(task)
    this.writing = action.catch(() => undefined)
    return action
  }

  async get(requestId: string): Promise<OutboxMessage | undefined> {
    return (await this.load()).find((message): message is OutboxMessage => !message.watchdogFinding && message.requestId === requestId)
  }

  async list(homes: string[], callOpen: (message: OutboxMessage) => boolean, snapshotReady = true): Promise<ListedMessage[]> {
    const messages = (await this.load()).filter((message): message is OutboxMessage => !message.watchdogFinding)
    if (!messages.length) return []
    const wanted = [...new Set(messages.map(message => message.home))].filter(home => homes.includes(home))
    const observations = new Map(await Promise.all(wanted.map(async home => [home, await observe(home)] as const)))
    const finished = new Set<string>()
    const listed = messages.map((message): ListedMessage => {
      const observation = observations.get(message.home) ?? null
      const receipt = observation?.receipts.find(item => item.request_id === message.requestId)
      const state = !observation ? 'unknown'
        : !receipt ? 'sending'
        : snapshotReady && message.kind === 'answer' && !callOpen(message) && (!message.decisionResolution || receipt.acknowledged === true) ? 'done'
        : receipt.acknowledged ? 'acknowledged' : 'saved'
      const reply = receipt?.reply?.body ?? null
      if (!message.decisionResolution && (state === 'done' || message.kind === 'answer' && reply !== null || Date.now() - (message.sentAt ?? 0) > 86_400_000)) finished.add(message.requestId)
      return { ...message, state, announced: receipt?.announced ?? null, reply, canReceive: observation?.canReceive ?? 'unknown' }
    })
    if (finished.size) {
      void this.queue(async () => {
        const next = (this.messages ?? []).filter(message => !finished.has(message.requestId))
        await this.write(next)
        this.messages = next
      }).catch(error => log.warn('fleet', `outbox prune failed: ${(error as Error).message}`))
    }
    return listed
  }

  completeDecision(requestId: string): Promise<void> {
    return this.queue(async () => {
      const messages = await this.load()
      const next = messages.filter(message => message.requestId !== requestId || message.watchdogFinding || !message.decisionResolution)
      if (messages.length === next.length) return
      await this.write(next); this.messages = next
    })
  }

  submit(message: OutboxMessage, target: string): Promise<SubmitResult> {
    return this.queue(async () => {
      const messages = await this.load()
      const old = messages.find(item => item.requestId === message.requestId)
      if (old && JSON.stringify({ ...old, sentAt: undefined }) !== JSON.stringify({ ...message, sentAt: undefined })) throw new Error('Request ID belongs to a different message')
      if (!old) await this.remember(messages, { ...message, sentAt: Date.now() })
      return this.deliver(message, target)
    })
  }

  submitWatchdogFinding(requestId: string, home: string | null, text: string, transport?: HomeInboxTransport): Promise<WatchdogDelivery> {
    return this.queue(async () => {
      const messages = await this.load()
      const prior = messages.find(item => item.requestId === requestId)
      if (prior && !prior.watchdogFinding) throw new Error('Request ID belongs to a different message')
      if (prior && !prior.pending) return { saved: true, error: null, home: prior.home }
      if (!transport) return { saved: false, error: 'Home inbox broker is not configured', home: null }
      const remaining = prior ? messages.filter(item => item !== prior) : messages
      const awaitingInbox = { saved: false, error: null, home: null, pending: true } as const
      if (prior?.pending) {
        const status = await transport.receipt(prior.pending.mate, prior.pending.receipt)
        if (status === 'pending') return awaitingInbox
        if (status === 'acknowledged') {
          await this.remember(remaining, { requestId, home: prior.home, watchdogFinding: true })
          return { saved: true, error: null, home: prior.home }
        }
      }
      if (!home) return { saved: false, error: 'Main coordinator home is not configured or is ambiguous', home: null }
      const pending = await transport.publish(home, requestId, text)
      await this.remember(remaining, { requestId, home, watchdogFinding: true, pending })
      return awaitingInbox
    })
  }

  private async remember(messages: OutboxEntry[], entry: OutboxEntry): Promise<void> {
    const next = [...messages, entry]
    await this.write(next)
    this.messages = next
  }

  private async deliver(message: OutboxMessage, target: string): Promise<SubmitResult> {
    try {
      const result = await inbox(message.home, ['note', '--request-id', message.requestId, '--json', '-'], `${target}:${message.sourceAnchor ? `\nSource: ${message.sourceAnchor}` : ''}\n${message.text}`)
      if (result.code !== 0 && result.code !== 3) return { saved: false, error: result.stderr.trim() || 'First Mate did not save the message', canReceive: 'unknown' }
      const note = JSON.parse(result.stdout) as { saved?: boolean }
      if (note.saved !== true) return { saved: false, error: result.stderr.trim() || 'First Mate did not save the message', canReceive: 'unknown' }
      const canReceive = await readiness(message.home).catch(() => 'unknown' as const)
      return { saved: true, error: result.code === 3 ? 'Saved, but First Mate was not woken. Use Retry delivery in the delivery details to wake it.' : null, canReceive }
    } catch (error) { return { saved: false, error: (error as Error).message, canReceive: 'unknown' } }
  }
}
