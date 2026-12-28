import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { Corpus, canonical, sha } from './corpus'

interface Job {
  corpus: Corpus
  card: string
  revision: string
  attempts: number
  stages: Set<string>
  version?: string
  parent?: string
  context?: unknown
  source?: Record<string, string>
}
const current = new AsyncLocalStorage<Job>()
const now = () => new Date().toISOString()

export function captureJob<T>(corpus: Corpus, job: { card_key: string; packet_version: string; result_version?: string; attempts?: number }, run: () => T) {
  return current.run({ corpus, card: job.card_key, revision: job.packet_version,
    attempts: job.attempts ?? 0, stages: new Set(), version: job.result_version, parent: corpus.previous.get(job.card_key) }, run)
}

export function sources(context: unknown, files?: Record<string, string>) {
  const job = current.getStore()
  if (job) { job.context = context; job.source = files }
}

function next(job: Job) {
  const id = randomUUID()
  const parent = job.parent
  job.parent = id
  job.corpus.previous.set(job.card, id)
  return { id, parent, card: job.card, version: job.version, at: now() }
}

export function step(stage: string, final: unknown, files?: Record<string, string>, version?: string, outcome = 'success') {
  const job = current.getStore()
  if (!job) return
  job.corpus.enqueue({ schema: 1, ...next(job), stage, kind: 'event', version: version ?? job.version,
    outcome, payload: { deterministic: true, revision: job.revision, final } }, files)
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
    const attempt = next(job)
    const generation = job.stages.has(stage) ? 'regeneration' : job.attempts > 1 ? 'retry' : 'initial'
    job.stages.add(stage)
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
      const wrapped = result && typeof result === 'object' && 'output' in result && 'tokens' in result ? result : undefined
      const parsed = wrapped ? wrapped.output : result
      const provider = !command ? 'injected' : input.command && input.command !== 'codex' ? 'custom command' : 'codex'
      job.corpus.enqueue({ schema: 1, kind: 'attempt', stage, ...attempt, end: now(),
        outcome: error ? /refus|quota|rate.limit/i.test(error) ? 'refusal' : 'failure' : 'success',
        eligible: provider !== 'custom command',
        omissions: provider === 'custom command' ? ['provider settings unavailable'] : [],
        payload: { generation, jobAttempt: job.attempts, revision: job.revision, context: job.context, model: wrapped && 'model' in wrapped ? wrapped.model : input.model,
          provider, parameters: { timeoutMs: input.timeoutMs, ...(provider === 'codex' ? { sandbox: 'read-only', ephemeral: true, ignoreUserConfig: true } : {}) }, template: stage + '/1',
          outputSchema: sha(canonical(input.schema)), schema: input.schema, messages: [{ role: 'user', content: input.prompt }],
          raw: wire.raw ?? parsed, parsed, final: parsed, error, usage: wrapped?.tokens } }, files)
    }
  }
}
