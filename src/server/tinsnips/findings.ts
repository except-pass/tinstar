import { z } from 'zod'
import { NO_CRITERIA_ID, findingStateSchema, type ReviewPacket, type ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { TinsnipsCheck, TinsnipsMediaDescriptor } from '../../shared/tinsnipsApi'

const findingSchema = z.object({
  criterion_id: z.string().min(1),
  state: findingStateSchema,
  basis: z.string().nullish(),
  note: z.string().nullish(),
  /** Only in the draft. A finished finding has it at the end of its note. */
  opened_proof: z.string().nullish(),
  remaining_gap: z.string().nullish(),
  evidence_ids: z.array(z.string()).catch([]),
})
type Finding = z.infer<typeof findingSchema>

const list = <T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T[] =>
  (Array.isArray(value) ? value : []).flatMap(item => {
    const parsed = schema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })

export function inspectorFindings(verdict: ReviewerVerdictRef, names: Map<string, string>) {
  const confirmed = list(findingSchema, verdict.findings)
  const draft = list(findingSchema, (verdict.model_draft as { findings?: unknown } | undefined)?.findings)
    .filter(item => names.has(item.criterion_id) && !confirmed.some(other => other.criterion_id === item.criterion_id))
  return { confirmed, draft }
}

function proofLink(id: string, urls: Map<string, string>, media: TinsnipsMediaDescriptor[]): TinsnipsCheck['links'][number] {
  const [, kind, rest] = /^(?:opened-)?(comment|att|text-attachment|image|pr|run|job-log|commit|card)-(.+)$/.exec(id) ?? []
  const [, repo, number] = /^([^/]+\/.+)-(\w+)$/.exec(rest ?? '') ?? []
  // The Inspector records no link of its own for some pull requests and runs.
  const url = urls.get(id) ?? (repo && kind === 'pr' ? `https://github.com/${repo}/pull/${number}`
    : repo && kind === 'run' ? `https://github.com/${repo}/actions/runs/${number}` : null)
  const file = media.find(item => item.media_id === rest)?.filename
  const label = kind === 'comment' ? `Comment ${rest}` : kind === 'card' ? rest! : kind === 'pr' ? `PR ${number}`
    : kind === 'run' ? `Run ${number}` : kind === 'job-log' ? `Job log ${number}` : kind === 'commit' ? `Commit ${number?.slice(0, 8)}`
      : kind ? file ?? `Attachment ${rest}` : id
  return { label, url }
}

/**
 * The checks of a current result with their proof. A card without a list of
 * criteria is checked against the requirements that Inspector found in its text.
 * Older results keep those only in Inspector's own draft.
 */
export function inspectorChecks(packet: ReviewPacket, verdict: ReviewerVerdictRef, media: TinsnipsMediaDescriptor[]): TinsnipsCheck[] {
  const urls = new Map(list(z.object({ label: z.string(), url: z.string() }), verdict.proof_links).map(item => [item.label, item.url]))
  const names = new Map([
    ...list(z.string(), verdict.omitted_criteria_caught).map(text => /^([^:\s]+):\s*(.+)$/s.exec(text)).filter(match => match !== null).map(match => [match[1]!, match[2]!] as const),
    ...list(z.object({ criterion_id: z.string(), outcome: z.object({ expect: z.string() }) }), verdict.plan).map(item => [item.criterion_id, item.outcome.expect] as const),
  ])
  const { confirmed, draft } = inspectorFindings(verdict, names)
  const check = (item: Finding, own: boolean): TinsnipsCheck => ({
    criterion_id: item.criterion_id,
    on_card: packet.plan.some(criterion => criterion.criterion_id === item.criterion_id),
    expected: names.get(item.criterion_id)?.trim() || null,
    state: item.state,
    confirmed: own,
    note: [item.note?.trim(), item.opened_proof?.trim() && `proof: ${item.opened_proof.trim()}`].filter(Boolean).join(' | ') || null,
    gap: item.remaining_gap?.trim() || null,
    links: item.evidence_ids.map(id => proofLink(id, urls, media))
      .filter((link, index, all) => all.findIndex(other => other.label === link.label && other.url === link.url) === index),
  })
  return [...confirmed.map(item => check(item, true)), ...draft.map(item => check(item, false))]
    .filter(item => item.criterion_id !== NO_CRITERIA_ID)
    .sort((a, b) => a.criterion_id.localeCompare(b.criterion_id, 'en', { numeric: true }))
}
