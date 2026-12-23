import { z } from 'zod'

const nonEmptyText = z.string().trim().min(1).max(12000)
const shortLabel = z.string().trim().min(1).max(256)
const nullableText = nonEmptyText.nullable()

export const reviewUrlSchema = z.string().trim().min(1).max(2048).refine(value => {
  if (value.charCodeAt(0) < 32 || value.startsWith('//') || value.includes('\\') || /[\t\r\n]/.test(value)) return false
  try {
    const absolute = /^[a-z][a-z\d+.-]*:/i.test(value)
    const url = new URL(value, absolute ? undefined : 'https://review.invalid')
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username && !url.password && (absolute || url.origin === 'https://review.invalid')
  } catch {
    return false
  }
}, 'Expected a credential-free HTTP(S) URL or same-origin path')

/**
 * Hierarchy reference preserving assigned, unassigned, unknown, and inferred as
 * distinct states.
 */
export const hierarchyStates = ['assigned', 'unassigned', 'unknown', 'inferred'] as const
export const hierarchyStateSchema = z.enum(hierarchyStates)
export type HierarchyState = z.infer<typeof hierarchyStateSchema>

export const hierarchyRefSchema = z
  .object({
    state: hierarchyStateSchema,
    key: nullableText,
    title: nullableText,
    url: nullableText,
    note: nonEmptyText,
  })
  .passthrough()
  .superRefine((ref, ctx) => {
    if (ref.state === 'assigned' && (!ref.key || !ref.title)) {
      ctx.addIssue({
        code: 'custom',
        path: ['key'],
        message: 'Assigned initiative or epic must provide both key and title',
      })
    }
  })
export type HierarchyRef = z.infer<typeof hierarchyRefSchema>

export const cardAmendmentSchema = z
  .object({
    amendment_id: shortLabel,
    author: shortLabel,
    date: shortLabel,
    reason: nonEmptyText,
    approval_source: shortLabel,
    criteria_affected: z.array(shortLabel),
    summary: nonEmptyText,
  })
  .passthrough()
export type CardAmendment = z.infer<typeof cardAmendmentSchema>

export const DESIGN_CONTEXT_SCHEMA = 'tinstar.design-context.v1' as const

// Keep approved wording verbatim, including line breaks and surrounding spaces.
const wording = z.string().min(1)
export const designContextSchema = z.object({
  schema: z.literal(DESIGN_CONTEXT_SCHEMA),
  initiative: hierarchyRefSchema.optional(),
  epic: hierarchyRefSchema.optional(),
  background: wording,
  background_inferred: z.boolean().default(false),
  background_source: nullableText.default(null),
  broader_objective: wording,
  problem: wording,
  original_design_intent: wording,
  rationale: wording,
  design_references: z.array(z.object({
    label: shortLabel,
    version: shortLabel,
    url: reviewUrlSchema,
  })),
  amendment: cardAmendmentSchema.optional(),
})
export type DesignContext = z.infer<typeof designContextSchema>
