import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'

export interface TimeCitation {
  media: TinsnipsMediaDescriptor
  time_s: number
  /** The words around the time, copied from the source. */
  clause: string
  /** The line the time stands in, used to find the criterion. */
  line: string
}

export interface CitationScan {
  citations: TimeCitation[]
  /** Clauses with a recording time that fits more than one recording. */
  ambiguous: string[]
}

export const NAMED_RECORDING = /[\w.-]+\.(?:mp4|webm|mov|m4v|mkv|m4a|mp3|wav|ogg)\b/gi
const TIME = /(?<![\d:T.\-/])(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])|\bat\s+(\d{1,4}(?:\.\d+)?)\s*(?:s|sec|seconds)\b/g
const ZONE = String.raw`(?:Z\b|UTC\b|GMT\b|BST\b|CES?T\b|[ECMP][SD]T\b|[AaPp]\.?[Mm]\b)`
const CLOCK_AFTER = new RegExp(String.raw`^\s*(?:(?:to|and|until|-|–|—)\s*\d{1,2}:\d{2}(?::\d{2})?\s*)?${ZONE}`)
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*'
const DATE_BEFORE = new RegExp(String.raw`(?:\d{4}-\d{2}-\d{2}|\b\d{1,2} ${MONTH}(?: \d{4})?|\b${MONTH} \d{1,2}),?\s*(?:at|about|around)?\s*(?:about|around)?\s*$`, 'i')
const RANGE_JOIN = /^\s*(?:to|and|until|-|–|—)\s*$/
const RECORDING_WORD = /\b(?:recordings?|videos?|clips?|footage|audio|screencasts?|timestamps?)\b/i

export function formatTime(seconds: number): string {
  const whole = Math.floor(seconds)
  const h = Math.floor(whole / 3600)
  const m = Math.floor(whole / 60) % 60
  const s = String(whole % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function references(text: string, files: TinsnipsMediaDescriptor[]) {
  const names = files.flatMap(media => [...text.matchAll(new RegExp(
    '(?<![\\w.-])' + escapeRegex(media.filename) + '(?![\\w-]|\\.\\w)', 'gi',
  ))].map(match => ({ media, at: match.index })))
  const rest = names.reduce((line, { media, at }) =>
    line.slice(0, at) + ' '.repeat(media.filename.length) + line.slice(at + media.filename.length), text)
  const ids = [...rest.matchAll(/\battachment\s+#?(\d+)\b|(?<![\w.-])(\d+)-[\w.-]+\.\w+\b/gi)]
    .flatMap(match => files.filter(media => media.media_id === (match[1] ?? match[2]))
      .map(media => ({ media, at: match.index, token: match[0] })))
  return { names, ids, unmatched: ids.reduce((line, id) => line.replace(id.token, ''), rest) }
}

function mentioned({ names, ids }: ReturnType<typeof references>, start = 0, end = Infinity) {
  const within = ({ at }: { at: number }) => at >= start && at < end
  const named = [...new Set(names.filter(within).map(item => item.media))]
  const identified = [...new Set(ids.filter(within).map(item => item.media))]
  if (!named.length) return identified
  if (named.length > 1 && named.every(item => item.filename === named[0]!.filename)
    && identified.length === 1 && named.includes(identified[0]!)) return identified
  return named
}

export function mentionsMedia(text: string, media: TinsnipsMediaDescriptor, files: TinsnipsMediaDescriptor[]): boolean {
  const matches = mentioned(references(text, files))
  return matches.includes(media) && !matches.some(other => other.media_id !== media.media_id && other.filename === media.filename)
}

/** "clip 03" names the file whose own number is 3. The card key inside a filename does not count. */
function numberedRecording(clause: string, recordings: TinsnipsMediaDescriptor[]) {
  const number = /\b(?:clip|recording|video|part)\s*#?0*(\d{1,3})\b/i.exec(clause)?.[1]
  if (!number) return null
  const matches = recordings.filter(item => {
    const name = item.filename.replace(new RegExp(escapeRegex(item.card_key), 'gi'), '').replace(/\.\w+$/, '')
    return (name.match(/\d+/g) ?? []).some(token => Number(token) === Number(number))
  })
  return matches.length === 1 ? matches[0]! : null
}

function clauseAround(line: string, start: number, end: number): string {
  const left = line.slice(0, start)
  const right = line.slice(end)
  const sentence = left.lastIndexOf('. ')
  const hardLeft = Math.max(left.lastIndexOf('('), left.lastIndexOf(')'), left.lastIndexOf(';'), sentence < 0 ? -1 : sentence + 1)
  const hardRight = right.search(/[();]|\.(?:\s|$)/)
  let from = hardLeft + 1
  const to = end + (hardRight < 0 ? right.length : hardRight)
  const comma = left.lastIndexOf(', ')
  if (comma > from && line.slice(comma + 2, start).trim().split(/\s+/).length >= 3) from = comma + 2
  const commaRight = line.slice(end, to).indexOf(', ')
  const stop = commaRight < 0 ? to : end + commaRight
  return line.slice(from, stop).replace(/^[\s:,–—-]+/, '').replace(/\s+/g, ' ').trim()
}

/**
 * Finds recording times in free text and the recording each one belongs to.
 * Clock times ("14:30 UTC", "6:40 PM") are not recording times. A time that
 * fits several recordings is returned as ambiguous instead of being guessed.
 */
export function scanCitations(text: string, recordings: TinsnipsMediaDescriptor[]): CitationScan {
  const citations: TimeCitation[] = []
  const ambiguous: string[] = []
  const namedInText = mentioned(references(text, recordings))
  for (const line of text.split(/\r?\n|(?<=[.!?])\s+/)) {
    const refs = references(line, recordings)
    if (refs.unmatched.match(NAMED_RECORDING)) continue
    const inLine = mentioned(refs)
    let previousEnd = 0
    let previousClock = false
    for (const match of line.matchAll(TIME)) {
      const at = match.index
      const end = at + match[0].length
      const gap = line.slice(previousEnd, at)
      const clock: boolean = match[4] === undefined && (CLOCK_AFTER.test(line.slice(end))
        || DATE_BEFORE.test(line.slice(0, at)) || (previousClock && RANGE_JOIN.test(gap)))
      const seconds = match[4] !== undefined ? Number(match[4])
        : match[3] !== undefined ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
          : Number(match[1]) * 60 + Number(match[2])
      const valid = match[4] !== undefined || (Number(match[2]) < 60 && Number(match[3] ?? 0) < 60)
      const near = mentioned(refs, previousEnd, at)
      previousClock = clock
      previousEnd = end
      if (clock || !valid) continue

      const clause = clauseAround(line, at, end)
      const media = near.length === 1 ? near[0]!
        : numberedRecording(clause, recordings) ?? (near.length > 1 ? null
            : citations.at(-1)?.line === line ? citations.at(-1)!.media
              : inLine.length === 1 ? inLine[0]!
                : inLine.length > 1 ? null
                  : namedInText.length === 1 ? namedInText[0]!
                    : !namedInText.length && recordings.length === 1 && RECORDING_WORD.test(line) ? recordings[0]!
                      : null)
      if (media) citations.push({ media, time_s: seconds, clause, line })
      else if (inLine.length || namedInText.length || RECORDING_WORD.test(line)) ambiguous.push(clause)
    }
  }
  return { citations, ambiguous }
}
