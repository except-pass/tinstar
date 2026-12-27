import type { PresentationBlock } from '../../../tinsnips/presentation'
import type { ReviewFinding, ReviewPacket } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'

/** What is used of a finding. Inspector verdicts and packets write the rest differently. */
type Finding = Pick<ReviewFinding, 'criterion_id' | 'state' | 'evidence_ids'> & { basis?: ReviewFinding['basis']; note?: string | null }

/** A measured value the Inspector read in an attached file. */
export interface Measurement {
  criterion_id: string
  expected: string | null
  observed: string
  unit: string
  context: string
  source: TinsnipsMediaDescriptor
}

export interface WrittenProof {
  summary: string
  measurements: Measurement[]
  findings: Finding[]
  sources: TinsnipsMediaDescriptor[]
  hold: CardHold | null
  untested: string[]
}

export interface CardHold {
  waits_for: string
  text: string
  recorded_at: string
}

const MAX_ROWS = 6
const QUANTITY = /(?<![\w.,-])(\d[\d,]*(?:\.\d+)?)\s?(ms|seconds?|minutes?|%|kWh|Wh|kW|MW|W|V|A|KB|MB|GB)(?!\w)/g
const TEXT_FILE = /^text\/|application\/(?:json|javascript|x-javascript|typescript|x-sh|sql|xml|ya?ml)|\.(?:txt|md|csv|tsv|json|log|mjs|cjs|js|jsx|ts|tsx|py|sh|bash|zsh|sql|ya?ml|html?|htm|xml|css)$/i
const CARD_KEY = /\b[A-Z][A-Z0-9_]*-[1-9]\d*\b/g

const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=[\p{Lu}\d])|\s+\|\s+/u).map(item => item.replace(/^proof:\s*/i, '').trim()).filter(Boolean)
/** The finding itself, without the lists the review tools add behind it. */
const plain = (note: string | null | undefined) => note?.split(/\s\|\s/)[0]!.trim() || 'Not recorded'

/** The Inspector also notes background as "context". That is not a check with a result. */
export function checksOnly<T extends { state: string }>(findings: T[]) {
  return findings.filter((item): item is Exclude<T, { state: 'context' }> & { state: Exclude<T['state'], 'context'> } => item.state !== 'context')
}

export function isTextFile(media: TinsnipsMediaDescriptor): boolean {
  return TEXT_FILE.test(media.mime_type) || TEXT_FILE.test(media.filename)
}

/** Measured values in independent findings that name an attached text file. Still to be checked against that file. */
export function findMeasurements(packet: ReviewPacket, findings: Finding[], media: TinsnipsMediaDescriptor[]): Measurement[] {
  const rows = findings.filter(item => item.basis === 'independent').flatMap(finding => {
    const source = media.find(item => isTextFile(item) && item.access === 'available'
      && finding.evidence_ids.some(id => id === item.media_id || id.endsWith(`-${item.media_id}`)))
    if (!source) return []
    const requirement = packet.plan.find(item => item.criterion_id === finding.criterion_id)?.outcome.expect ?? ''
    const note = finding.note ?? ''
    const limits = [...`${requirement}. ${note}`.matchAll(QUANTITY)].flatMap(match => {
      const prefix = match.input!.slice(0, match.index).split(/[.;\n]/).at(-1)!
      const marker = /(?:\b(?:limit|maximum|minimum|target|required|requirement|requires?|within|under|at most|at least|less than|more than|below|above)\s*(?:(?:is|was|of)\s*)?[:=]?|[<>≤≥]=?)\s*$/i.exec(prefix)
      return marker ? [{ subject: prefix.slice(0, marker.index).trim().toLowerCase(), value: match[1]!, unit: match[2] }] : []
    })
    return sentences(note).flatMap(context => [...context.matchAll(QUANTITY)].flatMap(match => {
      const before = context.slice(0, match.index)
      const marker = /\b(?:observed|measured|recorded|actual|observation|took|lasted|read|returned|median was|average was)\s*(?:(?:value|time|latency|was|is|of|at)\s*)*[:=]?\s*$/i.exec(before)
      if (!marker || /\b(?:must|shall|should|required|expected|target|limit|maximum|minimum)\b/i.test(before.split(/[.,;]|\b(?:but|and)\b/i).at(-1)!)) return []
      const subject = before.slice(0, marker.index).trim().toLowerCase()
      const related = limits.filter(limit => limit.unit === match[2] && limit.subject === subject)
      const expected = related.length === 1 ? related[0]!.value : null
      return [{ criterion_id: finding.criterion_id, expected, observed: match[1]!, unit: match[2]!, context, source }]
    }))
  })
  return rows.filter((row, index) => rows.findIndex(item => item.criterion_id === row.criterion_id && item.source.media_id === row.source.media_id && item.observed === row.observed && item.unit === row.unit) === index).slice(0, MAX_ROWS)
}

/** True when the file really holds the measured number. */
export function holdsNumber(text: string, observed: string): boolean {
  const number = (value: string) => new RegExp(`(?<![\\d.])${value.replace(/[.]/g, '\\.')}(?![\\d]|\\.\\d)`)
  return number(observed).test(text) || number(observed.replace(/,/g, '')).test(text.replace(/(?<=\d),(?=\d{3})/g, ''))
}

/** A blocker the card records about itself. A card that is merely mentioned elsewhere is not held. */
export function findHold(packet: ReviewPacket): CardHold | null {
  const comments = packet.hold_comments ?? packet.evidence.filter(item => item.source.kind === 'jira_comment')
    .map(item => ({ captured_at: item.captured_at, observation: item.observation ?? '' }))
  const released = new Set<string>()
  for (const item of [...comments].reverse().sort((a, b) => b.captured_at.localeCompare(a.captured_at))) {
    for (const text of sentences(item.observation).flatMap(line => line.split(/[,;]?\s+but\s+|;\s*/i)).reverse()) {
      const keys = text.match(CARD_KEY)?.filter(key => key !== packet.card_key) ?? []
      if (keys.length === 1 && text.startsWith(keys[0]!)
        && /^ (?:is (?:now )?(?:unblocked|no longer blocked)|is live, so this is unblocked|blocker (?:is )?(?:resolved|removed|gone))[.,!]?$/i.test(text.slice(keys[0]!.length))) {
        released.add(keys[0]!)
      } else if (/^(?:(?:we are |this is )?(?:still )?blocked|blocker|on hold|hold)\b/i.test(text)) {
        const key = keys.find(value => !released.has(value))
        if (key) return { waits_for: key, text, recorded_at: item.captured_at }
      }
    }
  }
  return null
}

/** What the worker says was not tested. Dated, because a later comment may have changed it. */
export function findUntested(packet: ReviewPacket): string[] {
  return packet.evidence.filter(item => item.source.kind === 'jira_comment' && item.basis !== 'independent')
    .sort((a, b) => b.captured_at.localeCompare(a.captured_at))
    .flatMap(item => [...(item.observation ?? '').matchAll(/(?:^|[\n.]|\s-)\s*not tested:\s*([^\n]+?)(?=\.(?:\s|$)|\n|$)/gi)]
      .map(match => `Not tested, the worker wrote on ${item.captured_at.slice(0, 10)}: ${match[1]!.trim()}.`))
    .slice(0, 5)
}

export function writtenBlocks(chapterId: string, proof: WrittenProof): PresentationBlock[] {
  const base = (format: string, ids: string[]) => ({
    block_id: `blk-${chapterId}-${format}`, source_evidence_ids: proof.sources.map(item => item.media_id), criterion_ids: ids,
    original_time_range: null, timed_captions: [], narration_cues: [], silent_stretches: [],
  })
  const passed = proof.findings.filter(item => item.state === 'pass')
  const open = proof.findings.filter(item => item.state !== 'pass')
  const blocks: PresentationBlock[] = []
  if (proof.measurements.length) {
    blocks.push({
      ...base('measurement', [...new Set(proof.measurements.map(item => item.criterion_id))]),
      format: 'measurement',
      title: 'Measured values',
      summary: 'Read by the Inspector in the attached file.',
      evidence_categories: ['quantitative'],
      rows: proof.measurements.map((item, index) => ({
        metric_id: `metric-${index + 1}`, label: item.criterion_id, expected: item.expected, observed: item.observed, unit: item.unit,
        difference: null, threshold: item.expected ? `${item.expected} ${item.unit}` : null, status: 'informational' as const, context: item.context,
        source_label: item.source.filename, source_url: item.source.media_url,
      })),
    })
  }
  blocks.push({
    ...base('evidence_summary', proof.findings.map(item => item.criterion_id)),
    format: 'evidence_summary',
    title: 'Written proof',
    summary: proof.summary,
    evidence_categories: ['functional'],
    fallback_reason: 'missing_media',
    supported_claims: passed.map((item, index) => ({ claim_id: `claim-${index + 1}`, text: plain(item.note), basis: item.basis ?? 'reported', evidence_ids: item.evidence_ids })),
    unresolved_checks: [
      ...(proof.hold ? [{ criterion_id: 'hold', state: 'blocked' as const, gap: proof.hold.text }] : []),
      ...proof.untested.map(gap => ({ criterion_id: 'not-tested', state: 'missing' as const, gap })),
      ...open.map(item => ({ criterion_id: item.criterion_id, state: item.state, gap: plain(item.note) })),
    ],
    sources: proof.sources.map(item => ({ evidence_id: item.media_id, label: item.filename, url: item.access === 'available' ? item.media_url : null, access_note: item.access_reason })),
    reconstruction_disclaimer: null,
  })
  return blocks
}
