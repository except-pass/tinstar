import type { PresentationBlock } from '../../../tinsnips/presentation'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'

export interface Comparison {
  kind: 'before_after' | 'reference_actual' | 'versions'
  labels: [string, string]
  first: TinsnipsMediaDescriptor
  second: TinsnipsMediaDescriptor
}

const REFERENCE_WORDS = new Set(['legacy', 'reference', 'baseline', 'old'])
const COMMIT = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{7,12}$/
/** A requirement number such as d3 or g11, which older and newer pictures share. */
const REQUIREMENT = /^[a-z]{1,3}\d{1,3}$/

const tokens = (filename: string) => filename.toLowerCase().replace(/\.\w+$/, '').split(/[^a-z0-9]+/).filter(Boolean)
const withoutDates = (list: string[]) => list.filter(item => !/^\d{4,8}$/.test(item))

/** The commit a picture names in its own file name. */
export function buildInName(filename: string): string | null {
  return tokens(filename).find(item => COMMIT.test(item)) ?? null
}

/** Later uploads of a file with the same name replace earlier ones. */
function newestCopies(pictures: TinsnipsMediaDescriptor[]) {
  const byName = new Map<string, TinsnipsMediaDescriptor>()
  for (const item of pictures) {
    const known = byName.get(item.filename)
    if (!known || item.media_id.localeCompare(known.media_id, undefined, { numeric: true }) > 0) byName.set(item.filename, item)
  }
  return [...byName.values()]
}

/** Pairs whose names differ in one word only: before and after, or a reference and its counterpart. */
function namedPairs(pictures: TinsnipsMediaDescriptor[], kind: Comparison['kind'], isFirst: (word: string) => boolean, isSecond: (word: string) => boolean): Comparison[] {
  const parsed = newestCopies(pictures).map(media => ({ media, words: withoutDates(tokens(media.filename)) }))
  return parsed.flatMap(first => {
    const at = first.words.findIndex(isFirst)
    if (at < 0) return []
    const second = parsed.find(other => other.words.length === first.words.length && isSecond(other.words[at]!)
      && other.words.every((word, index) => index === at || word === first.words[index]))
    return second ? [{
      kind,
      first: first.media,
      second: second.media,
      labels: kind === 'before_after' ? ['Before', 'After'] : [`Reference: ${first.words[at]}`, `Actual: ${second.words[at]}`],
    } satisfies Comparison] : []
  })
}

/** Older and newer pictures of one requirement. Labelled by build, because they need not show the same view. */
function versionPairs(older: TinsnipsMediaDescriptor[], newer: TinsnipsMediaDescriptor[], builds: [string, string]): Comparison[] {
  const used = new Set<string>()
  return newer.flatMap(second => tokens(second.filename).filter(word => REQUIREMENT.test(word)).flatMap(word => {
    const first = older.find(item => tokens(item.filename).includes(word))
    if (!first || used.has(word) || used.has(second.media_id)) return []
    used.add(word).add(second.media_id)
    return [{ kind: 'versions', first, second, labels: [`Older build ${builds[0].slice(0, 12)}`, `Newer build ${builds[1].slice(0, 12)}`] } satisfies Comparison]
  }))
}

export function findComparisons(pictures: TinsnipsMediaDescriptor[], versions: { older: TinsnipsMediaDescriptor[]; newer: TinsnipsMediaDescriptor[]; builds: [string, string] } | null): Comparison[] {
  const beforeAfter = namedPairs(pictures, 'before_after', word => word === 'before', word => word === 'after')
  if (beforeAfter.length) return beforeAfter
  const reference = namedPairs(pictures, 'reference_actual', word => REFERENCE_WORDS.has(word), word => /^[a-z]+$/.test(word) && !REFERENCE_WORDS.has(word))
  if (reference.length) return reference
  return versions ? versionPairs(versions.older, versions.newer, versions.builds) : []
}

/** The pairs as the page's own comparison formats, with the untouched originals. */
export function comparisonBlocks(chapterId: string, comparisons: Comparison[], criterionIds: string[],
  sameShape: (item: Comparison) => boolean, buildOf: (media: TinsnipsMediaDescriptor) => string | null): PresentationBlock[] {
  return comparisons.map((item, index) => {
    const base = {
      block_id: `blk-${chapterId}-pair-${index + 1}`,
      title: `${item.labels[0]} and ${item.labels[1]}`,
      summary: `${item.first.filename} and ${item.second.filename}`,
      source_evidence_ids: [item.first.media_id, item.second.media_id],
      criterion_ids: criterionIds,
      original_time_range: null, timed_captions: [], narration_cues: [], silent_stretches: [],
      evidence_categories: ['visual' as const],
    }
    const side = (media: TinsnipsMediaDescriptor, label: string) => ({ label, media_kind: 'image' as const, media_url: media.media_url, poster_url: null })
    if (item.kind === 'reference_actual') {
      const revised = (media: TinsnipsMediaDescriptor, label: string) => ({ ...side(media, label), revision: buildOf(media) ?? 'Not recorded', notes: null })
      return { ...base, format: 'reference_actual' as const, reference: revised(item.first, item.labels[0]), actual: revised(item.second, item.labels[1]), differences: [] }
    }
    const dated = (media: TinsnipsMediaDescriptor, label: string) => ({ ...side(media, label), captured_at: null, build_revision: buildOf(media) })
    return {
      ...base, format: 'before_after' as const, before: dated(item.first, item.labels[0]), after: dated(item.second, item.labels[1]),
      // A slider over pictures of different shape or content would suggest a match that is not there.
      sync_playback: false, default_mode: item.kind === 'before_after' && sameShape(item) ? 'slider' as const : 'side_by_side' as const,
    }
  })
}
