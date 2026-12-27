import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { reviewerVerdictCurrency, type ReviewFinding, type ReviewPacket, type ReviewerVerdictRef } from '../../shared/reviewPacket'
import { readOwnerNote } from '../../shared/ownerNote'
import { getConfigRoot } from '../configRoot'
import { inspectorPlan, type SecondLookCriterionConfirmation } from './inspectorPlan'

const openReleaseSchema = z.object({
  result: z.string().min(1),
  open_points: z.array(z.string().min(1)).min(1),
  destination: z.enum(['Done', 'Waiting for Prod Release']),
}).strict()
/** A release that names what is still open, so that the owner can decide on the card all the same. */
export type OpenRelease = z.infer<typeof openReleaseSchema>

/** The entries of released.json, written by hand after the texts were approved. An invalid entry is not released. */
export function readReleases(root = getConfigRoot()) {
  const results: Record<string, string> = {}
  const open: Record<string, OpenRelease> = {}
  try {
    for (const [key, entry] of Object.entries(z.record(z.unknown()).parse(JSON.parse(readFileSync(join(root, 'released.json'), 'utf8'))))) {
      const named = openReleaseSchema.safeParse(entry)
      if (named.success) open[key] = named.data
      if (named.success || typeof entry === 'string') results[key] = named.success ? named.data.result : entry as string
    }
  } catch { /* Nothing is released. */ }
  return { results, open }
}

const proven = (item: ReviewFinding | null | undefined) =>
  item?.state === 'pass' && item.basis === 'independent' && Array.isArray(item.evidence_ids) && item.evidence_ids.length > 0

export function openApprovalText(openCount: number, text: string, destination: string): string {
  const countLabel = openCount === 1 ? 'one point' : `${openCount} points`
  return `Accepts this card with ${countLabel} open: “${text}” The card moves to ${destination}.`
}

/**
 * What the owner decides on when Inspector does not recommend the card, but the release names every open point.
 * Null when the named points are not exactly the unproven ones, or anything else stands in the way.
 */
export function openDecision(
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  release: OpenRelease | undefined,
  hold?: string | null,
  secondLook?: SecondLookCriterionConfirmation | null,
) {
  if (!release || !verdict || release.result !== verdict.logged_at || hold?.trim()) return null
  if (reviewerVerdictCurrency(packet, verdict) !== 'current' || !['gathering', 'return'].includes(verdict.recommendation.action)) return null
  const text = readOwnerNote(verdict)?.not_perfect?.replace(/\s+/g, ' ').trim()
  const judged = inspectorPlan(packet, verdict, secondLook)
  if (!text || !judged || judged.plan.length !== packet.plan.length || judged.plan.some(item => item.owner_reserved !== null)) return null
  if ((verdict.model_draft as { question_for?: unknown } | undefined)?.question_for === 'owner' || packet.owner_choice !== null
    || packet.evidence_requests.some(item => item.state !== 'answered')) return null
  const unproven = new Set([...judged.findings, ...(verdict.findings as ReviewFinding[])].filter(item => !proven(item)).map(item => item?.criterion_id))
  const named = new Set(release.open_points)
  if (unproven.size !== named.size || [...unproven].some(id => !named.has(id))) return null
  return { text, destination: release.destination, approvalText: openApprovalText(release.open_points.length, text, release.destination) }
}
