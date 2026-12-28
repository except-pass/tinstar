import { sha, type Capture } from './corpus'

interface TraceOptions {
  card: string
  stage: string
  group?: string
  parent?: string
}

function survives(value: unknown): boolean {
  if (typeof value === 'string') return !!value.trim()
  if (Array.isArray(value)) return value.some(survives)
  if (!value || typeof value !== 'object') return false
  const block = value as Record<string, unknown>
  if (['thinking', 'redacted_thinking', 'reasoning'].includes(String(block.type))) return false
  if ('content' in block) return survives(block.content)
  if ('text' in block) return survives(block.text)
  return Object.keys(block).length > 0
}

// Session formats are open-ended. Select generation fields only. Never copy a whole log row.
export function* traceAttempts(jsonl: string, options: TraceOptions): Generator<Capture> {
  const rows = jsonl.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  let parent = options.parent
  const base = { schema: 1, kind: 'attempt', ...options } as const
  const meta = rows.find(r => r.type === 'session_meta')?.payload
  if (meta) {
    let context: { model?: string; effort?: string } | null = null
    const messages: unknown[] = []
    const output: unknown[] = []
    let start = ''
    let index = 0
    function flush(end?: string, usage?: { response_id?: string; usage?: unknown }): Capture | undefined {
      if (!output.length) return
      const raw = output.splice(0)
      const at = start
      start = ''
      if (!messages.length) return
      const id = sha(JSON.stringify([meta.id, usage?.response_id, at, index++]))
      const entry: Capture = { ...base, id, parent, at, end, outcome: 'partial',
        omissions: ['rollout lacks resolved wire request and start time', ...(!usage ? ['missing response boundary'] : [])],
        payload: { partial: true, messages: [...messages], raw, system: meta.base_instructions,
          provider: meta.model_provider, model: context?.model, parameters: { effort: context?.effort },
          template: meta.cli_version, usage: usage?.usage, response: usage?.response_id } }
      parent = id
      messages.push(...raw)
      return entry
    }
    for (const row of rows) {
      const p = row.payload
      const input = row.type === 'response_item' && ((p.type === 'message' && p.role !== 'assistant') || p.type.endsWith('_output'))
      if (input || row.type === 'turn_context' || row.type === 'token_usage_record') {
        const entry = row.type === 'token_usage_record' ? flush(row.timestamp, p) : flush()
        if (entry) yield entry
      }
      if (row.type === 'turn_context') context = p
      if (row.type !== 'response_item') continue
      if (p.type === 'message' && !survives(p.content)) continue
      if (input) {
        if (p.type === 'message') messages.push({ role: p.role, content: p.content })
        else if (survives(p.output)) messages.push({ type: p.type, call_id: p.call_id, output: p.output })
      } else if (p.type === 'message' || p.type.endsWith('_call')) {
        start ||= row.timestamp
        output.push(p.type === 'message' ? { role: p.role, content: p.content, phase: p.phase }
          : { type: p.type, name: p.name, call_id: p.call_id, arguments: p.arguments, input: p.input })
      }
    }
    const last = flush()
    if (last) yield last
    return
  }

  const blobs = new Map(rows.filter(r => r.type === 'api-request-blob').map(r => [r.hash, r.message]))
  const shapes = new Map(rows.filter(r => r.type === 'api-request-shape').map(r => [r.shapeHash, r.shape]))
  const threads = new Map<string, string[]>()
  const requests = rows.filter(r => r.type === 'api-request')
  for (const request of requests) {
    const replies = rows.filter(r => r.type === 'assistant' && r.requestRef === request.id)
    const prior = threads.get(request.thread?.previous_message_id) ?? []
    const hashes = [...prior.slice(0, request.keep), ...request.tail]
    if (!replies.length) continue
    const last = replies.at(-1)
    threads.set(last.message.id, hashes)
    const messages = hashes.map(hash => blobs.get(hash))
    if (!messages.some(survives)) continue
    const shape = shapes.get(request.shapeHash)
    const blocks = replies.flatMap(r => r.message.content)
    const raw = blocks.filter(survives)
    if (!raw.length) continue
    const omissions = ['session backfill']
    if (!shape || messages.some(m => !m) || prior.length < request.keep) omissions.push('missing request blocks')
    if (raw.length !== blocks.length) omissions.push('private reasoning omitted')
    const id = sha(JSON.stringify([request.sessionId, request.id]))
    yield { ...base, id, parent, at: request.timestamp, end: last.timestamp, omissions,
      outcome: last.isApiErrorMessage ? 'failure' : last.message.stop_reason === 'refusal' ? 'refusal' : 'partial',
      payload: { partial: true, messages, raw, system: shape?.system, tools: shape?.tools, cacheControl: request.cacheControl,
        provider: 'claude-code', model: last.message.model, parameters: request.params, template: request.version,
        response: last.message.id, usage: last.message.usage, stop: last.message.stop_reason, request: request.id } }
    parent = id
  }

  // Older sessions only retain conversation messages.
  if (!requests.length) {
    const messages: unknown[] = []
    for (const row of rows) {
      if (row.type === 'user' && survives(row.message.content)) messages.push({ role: 'user', content: row.message.content })
      if (row.type !== 'assistant' || !messages.length) continue
      const id = sha(JSON.stringify([row.sessionId, row.uuid, row.timestamp]))
      const raw = row.message.content.filter(survives)
      if (!raw.length) continue
      yield { ...base, id, parent, at: row.timestamp, outcome: 'partial', omissions: ['conversation only'],
        payload: { partial: true, model: row.message.model, messages: [...messages], raw } }
      parent = id
      messages.push({ role: 'assistant', content: raw })
    }
  }
}
