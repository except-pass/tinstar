import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { Corpus, canonical, sha } from './corpus'

interface Job {
  corpus: Corpus
  card: string
  revision: string
  retry: boolean
  attempts: number
  stages: Map<string, string>
  version?: string
  context?: unknown
  source?: Record<string, string>
}
const current = new AsyncLocalStorage<Job>()
const now = () => new Date().toISOString()

export function captureJob<T>(corpus: Corpus, job: { card_key: string; packet_version: string; result_version?: string; attempts?: number; quota_pauses?: number }, run: () => T) {
  return current.run({ corpus, card: job.card_key, revision: job.packet_version,
    retry: (job.attempts ?? 0) > 1 || Boolean(job.quota_pauses),
    attempts: job.attempts ?? 0, stages: new Map(), version: job.result_version }, run)
}

export function sources(context: unknown, files?: Record<string, string>) {
  const job = current.getStore()
  if (job) { job.context = context; job.source = files }
}

export function step(stage: string, final: unknown, files?: Record<string, string>, version?: string, outcome = 'success') {
  const job = current.getStore()
  if (!job) return
  job.corpus.enqueue({ schema: 1, id: randomUUID(), card: job.card, at: now(), stage, kind: 'event', version: version ?? job.version,
    outcome, payload: { deterministic: true, revision: job.revision, final } }, files)
}

// A pilot plan is authored, not a model call. Keep it restricted and ineligible
// for training, with the actual files pinned before clip-work is removed.
export function captureAnimation(version: string, context: unknown, final: unknown, files: Record<string, string> & { clip: string }) {
  const job = current.getStore()
  if (!job) return
  const parent = randomUUID()
  const base = { schema: 1 as const, card: job.card, at: now(), version, outcome: 'success' }
  job.corpus.enqueue({ ...base, id: parent, kind: 'attempt', stage: 'animation', end: now(),
    payload: { deterministic: true, revision: job.revision, context, final } }, files)
  job.corpus.enqueue({ ...base, id: randomUUID(), parent, kind: 'event', stage: 'render',
    payload: { deterministic: true, revision: job.revision, final } }, { clip: files.clip })
}

interface Request {
  prompt: string
  schema: unknown
  model: string
  images?: readonly { path: string }[]
  timeoutMs?: number
  command?: string
}
type Response = { raw?: string }
const response = new AsyncLocalStorage<Response>()
export function wireOutput(raw: string) {
  const active = response.getStore()
  if (active) active.raw = raw
}

export function recorded<I extends Request, O>(stage: string, invoke: (input: I) => Promise<O>, command = false) {
  return async (input: I): Promise<O> => {
    const job = current.getStore()
    if (!job) return invoke(input)
    const parent = job.stages.get(stage)
    const attempt = { id: randomUUID(), parent, at: now(), card: job.card, version: job.version }
    const wire: Response = {}
    const files = { ...job.source }
    input.images?.forEach((image, i) => { files['image-' + i] = image.path })
    let result: O | undefined
    let error: string | undefined
    try {
      result = await response.run(wire, () => invoke(input))
      return result
    } catch (e) {
      error = e instanceof Error ? e.message : 'Model failed'
      throw e
    } finally {
      if (error) job.stages.set(stage, attempt.id)
      else job.stages.delete(stage)
      const wrapped = result && typeof result === 'object' && 'output' in result && 'tokens' in result ? result : undefined
      const parsed = wrapped ? wrapped.output : result
      const provider = !command ? 'injected' : input.command && input.command !== 'codex' ? 'custom command' : 'codex'
      job.corpus.enqueue({ schema: 1, kind: 'attempt', stage, ...attempt, end: now(),
        outcome: error ? /refus|quota|rate.limit/i.test(error) ? 'refusal' : 'failure' : 'success',
        omissions: ['instructions', 'tool transcript', 'edited and final output', 'storyboard', 'transcript', 'source proof',
          ...(!wire.raw?.trim() ? ['raw output'] : []), ...(provider === 'custom command' ? ['provider settings unavailable'] : [])],
        payload: { partial: true, generation: parent || job.retry ? 'retry' : 'unknown', jobAttempt: job.attempts, revision: job.revision, context: job.context, model: wrapped && 'model' in wrapped ? wrapped.model : input.model,
          provider, parameters: { timeoutMs: input.timeoutMs, ...(provider === 'codex' ? { sandbox: 'read-only', ephemeral: true, ignoreUserConfig: true } : {}) }, template: stage + '/1',
          outputSchema: sha(canonical(input.schema)), schema: input.schema, messages: [{ role: 'user', content: input.prompt }],
          raw: wire.raw, parsed, error, usage: wrapped?.tokens } }, files)
    }
  }
}
