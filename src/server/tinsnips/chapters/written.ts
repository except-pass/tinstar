import type { PresentationBlock } from '../../../tinsnips/presentation'
import type { ReviewFinding, ReviewPacket } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'

/** What is used of a finding. Inspector verdicts and packets write the rest differently. */
type Finding = Pick<ReviewFinding, 'criterion_id' | 'state' | 'evidence_ids'> & { basis?: ReviewFinding['basis']; note?: string | null }

/** A measured value the Inspector read in an attached file. */
export interface Measurement {
  criterion_id: string
  expected: string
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
const TEXT_FILE = /^text\/|\.(?:txt|md|csv|tsv|json|log)$/i
const CARD_KEY = /\b[A-Z][A-Z0-9_]*-[1-9]\d*\b/g

const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=[\p{Lu}\d])|\s+\|\s+/u).map(item => item.replace(/^proof:\s*/i, '').trim()).filter(Boolean)
/** The finding itself, without the lists the review tools add behind it. */
const plain = (note: string | null | undefined) => note?.split(/\s\|\s/)[0]!.trim() || 'Not recorded'
const short = (text: string) => text.length <= 256 ? text : 'See the criterion'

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
    const expected = packet.plan.find(item => item.criterion_id === finding.criterion_id)?.outcome.expect.trim() || 'Not stated'
    return sentences(finding.note ?? '').flatMap(context => [...context.matchAll(QUANTITY)].map(match => ({
      criterion_id: finding.criterion_id, expected: short(expected), observed: match[1]!, unit: match[2]!, context, source,
    })))
  })
  return rows.filter((row, index) => rows.findIndex(item => item.observed === row.observed && item.unit === row.unit) === index).slice(0, MAX_ROWS)
}

/** True when the file really holds the measured number. */
export function holdsNumber(text: string, observed: string): boolean {
  const number = (value: string) => new RegExp(`(?<![\\d.])${value.replace(/[.]/g, '\\.')}(?![\\d]|\\.\\d)`)
  return number(observed).test(text) || number(observed.replace(/,/g, '')).test(text.replace(/(?<=\d),(?=\d{3})/g, ''))
}

/** A blocker the card records about itself. A card that is merely mentioned elsewhere is not held. */
export function findHold(packet: ReviewPacket): CardHold | null {
  const comments = packet.evidence.filter(item => item.source.kind === 'jira_comment')
    .map(item => ({ captured_at: item.captured_at, observation: item.observation ?? '' }))
    .sort((a, b) => b.captured_at.localeCompare(a.captured_at))
  for (const item of comments) {
    if (!/^\s*(?:blocker|blocked|on hold|hold)\b/i.test(item.observation)) continue
    const [text] = sentences(item.observation)
    const key = text?.match(CARD_KEY)?.find(value => value !== packet.card_key)
    if (!key) continue
    const lifted = comments.some(other => other.captured_at > item.captured_at && other.observation.includes(key)
      && /\b(?:unblocked|no longer blocked|blocker (?:is )?(?:resolved|removed|gone))\b/i.test(other.observation))
    return lifted ? null : { waits_for: key, text: text!, recorded_at: item.captured_at }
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
      summary: 'Read by the Inspector and found again in the attached file. The card states no limit to compare them with.',
      evidence_categories: ['quantitative'],
      rows: proof.measurements.map((item, index) => ({
        metric_id: `metric-${index + 1}`, label: item.criterion_id, expected: item.expected, observed: item.observed, unit: item.unit,
        difference: 'No limit stated', threshold: null, status: 'informational' as const, context: item.context,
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
