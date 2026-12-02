import { jiraWorkIdentity } from '../../shared/workIdentity'
import { notionPageId } from './notion'

export interface CardReference {
  pageId: string
  basis: 'explicit' | 'textual'
  source: string
}

// One URL pattern for title/raw scans and for a work_item that is itself a Notion page URL.
const NOTION_URL = /https:\/\/(?:www\.|app\.)?notion\.(?:so|com)\/[^\s<>"()]*/gi
const PAGE_ID_AT_END = /([a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\/?$/i

function pageIdFromNotionUrl(url: string): string | null {
  return notionPageId(new URL(url).pathname.match(PAGE_ID_AT_END)?.[1])
}

/** Brief text is evidence only. The text itself is never returned. */
function textual(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join('\n')
  return null
}

/** Confirm only a whole canonical card ID or a Notion page URL, never a title match. */
function explicitWorkItem(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (jiraWorkIdentity(value)) return value
  const bare = notionPageId(value)
  if (bare) return bare
  const match = new RegExp(NOTION_URL.source, 'i').exec(value)
  if (!match || match.index !== 0 || match[0].length !== value.length) return null
  return pageIdFromNotionUrl(match[0])
}

/** Extract identifiers only; never publish backlog raw text or brief contents. */
export function cardReferences(row: Record<string, unknown>, prefix: string): CardReference[] {
  const refs: CardReference[] = []
  const explicit = notionPageId(row.notion_page_id)
  if (explicit) refs.push({ pageId: explicit, basis: 'explicit', source: `${prefix}.notion_page_id` })
  const workItem = explicitWorkItem(row.work_item)
  if (workItem) refs.push({ pageId: workItem, basis: 'explicit', source: `${prefix}.work_item` })
  for (const field of ['title', 'raw', 'body_excerpt', 'body_lines']) {
    const value = textual(row[field])
    if (!value) continue
    const patterns = [
      /\bcard\s+([a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?![a-f\d-])/gi,
      new RegExp(NOTION_URL.source, NOTION_URL.flags),
    ]
    for (const pattern of patterns) for (const match of value.matchAll(pattern)) {
      const pageId = match[1] ? notionPageId(match[1]) : pageIdFromNotionUrl(match[0])
      if (pageId && !refs.some(ref => ref.pageId === pageId && ref.source === `${prefix}.${field}`)) {
        refs.push({ pageId, basis: 'textual', source: `${prefix}.${field}` })
      }
    }
  }
  return refs
}
