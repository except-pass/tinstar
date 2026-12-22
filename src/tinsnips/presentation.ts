import { z } from 'zod'
import {
  findingBasisSchema,
  findingStateSchema,
  relatedCardSchema,
  tinSnipCaptionSchema,
  type EvidenceItem,
  type FindingBasis,
  type FindingState,
  type PlanCriterion,
  type RelatedCard,
  type ReviewFinding,
  type ReviewPacket,
  type TinSnipCaption,
  type TinSnipChapter,
} from '../shared/reviewPacket'

/**
 * Versioned additive presentation & contextual review contract for TinSnips (507)
 * and the TinSnips clip renderer (508). Built on top of `tinstar.review-packet.v1`
 * without duplicating shared packet schemas or types.
 */
export const PRESENTATION_SCHEMA = 'tinstar.tinsnips-presentation.v1' as const

export const presentationFormats = [
  'demonstration',
  'before_after',
  'reference_actual',
  'measurement',
  'sequence',
  'evidence_summary',
] as const
export const presentationFormatSchema = z.enum(presentationFormats)
export type PresentationFormat = z.infer<typeof presentationFormatSchema>

export const evidenceCategories = [
  'visual',
  'functional',
  'quantitative',
  'technical',
  'implementation',
] as const
export const evidenceCategorySchema = z.enum(evidenceCategories)
export type EvidenceCategory = z.infer<typeof evidenceCategorySchema>

const nonEmptyText = z.string().trim().min(1).max(12000)
const shortLabel = z.string().trim().min(1).max(256)
const nullableText = z.string().trim().min(1).max(12000).nullable()
const nonNegSeconds = z.number().finite().min(0)

export const timeRangeSchema = z
  .object({
    start_s: nonNegSeconds,
    end_s: nonNegSeconds,
  })
  .passthrough()
  .superRefine((range, ctx) => {
    if (range.end_s < range.start_s) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_s'],
        message: 'Time range end_s must be >= start_s',
      })
    }
  })
export type TimeRange = z.infer<typeof timeRangeSchema>

export const narrationCueSchema = z
  .object({
    cue_id: shortLabel,
    start_s: nonNegSeconds,
    end_s: nonNegSeconds,
    text: nonEmptyText,
    role: z.enum(['context', 'takeaway', 'question', 'transition']).optional(),
  })
  .passthrough()
  .superRefine((cue, ctx) => {
    if (cue.end_s < cue.start_s) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_s'],
        message: 'Narration cue end_s must be >= start_s',
      })
    }
  })
export type NarrationCue = z.infer<typeof narrationCueSchema>

/**
 * Stretches where synthesized narration MUST stay silent because original
 * recording audio (speech, latency, audible glitches) is being judged directly.
 */
export const silentStretchSchema = z
  .object({
    start_s: nonNegSeconds,
    end_s: nonNegSeconds,
    reason: nonEmptyText,
  })
  .passthrough()
  .superRefine((stretch, ctx) => {
    if (stretch.end_s <= stretch.start_s) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_s'],
        message: 'Silent stretch end_s must be > start_s',
      })
    }
  })
export type SilentStretch = z.infer<typeof silentStretchSchema>

const presentationBlockBaseSchema = z.object({
  block_id: shortLabel,
  tab_label: nullableText.optional().default(null),
  title: nonEmptyText,
  summary: nonEmptyText,
  source_evidence_ids: z.array(shortLabel),
  criterion_ids: z.array(shortLabel),
  original_time_range: timeRangeSchema.nullable(),
  timed_captions: z.array(tinSnipCaptionSchema),
  narration_cues: z.array(narrationCueSchema),
  silent_stretches: z.array(silentStretchSchema),
  evidence_categories: z.array(evidenceCategorySchema).default([]),
})

export const demonstrationFocusAreaSchema = z
  .object({
    label: shortLabel,
    x_pct: z.number().min(0).max(100).optional(),
    y_pct: z.number().min(0).max(100).optional(),
    w_pct: z.number().min(0).max(100).optional(),
    h_pct: z.number().min(0).max(100).optional(),
  })
  .passthrough()
export type DemonstrationFocusArea = z.infer<typeof demonstrationFocusAreaSchema>

export const demonstrationBlockSchema = presentationBlockBaseSchema
  .extend({
    format: z.literal('demonstration'),
    media_url: shortLabel,
    poster_url: nullableText,
    has_original_audio: z.boolean(),
    focus_area: demonstrationFocusAreaSchema.nullable(),
    jump_to_original_url: nullableText,
    jump_to_original_s: nonNegSeconds.nullable(),
  })
  .passthrough()
export type DemonstrationBlock = z.infer<typeof demonstrationBlockSchema>

export const comparisonSideSchema = z
  .object({
    label: shortLabel,
    media_kind: z.enum(['image', 'video']),
    media_url: shortLabel,
    poster_url: nullableText.optional().default(null),
    captured_at: nullableText.optional().default(null),
    build_revision: nullableText.optional().default(null),
  })
  .passthrough()
export type ComparisonSide = z.infer<typeof comparisonSideSchema>

export const beforeAfterBlockSchema = presentationBlockBaseSchema
  .extend({
    format: z.literal('before_after'),
    before: comparisonSideSchema,
    after: comparisonSideSchema,
    sync_playback: z.boolean(),
    default_mode: z.enum(['slider', 'auto_wipe', 'side_by_side']).default('slider'),
  })
  .passthrough()
export type BeforeAfterBlock = z.infer<typeof beforeAfterBlockSchema>

export const referenceSideSchema = z
  .object({
    label: shortLabel,
    revision: shortLabel,
    media_kind: z.enum(['image', 'video']),
    media_url: shortLabel,
    poster_url: nullableText.optional().default(null),
    notes: nullableText.optional().default(null),
  })
  .passthrough()
export type ReferenceSide = z.infer<typeof referenceSideSchema>

export const referenceActualBlockSchema = presentationBlockBaseSchema
  .extend({
    format: z.literal('reference_actual'),
    reference: referenceSideSchema,
    actual: referenceSideSchema,
    differences: z.array(nonEmptyText),
  })
  .passthrough()
export type ReferenceActualBlock = z.infer<typeof referenceActualBlockSchema>

export const measurementRowSchema = z
  .object({
    metric_id: shortLabel,
    label: shortLabel,
    expected: shortLabel,
    observed: shortLabel,
    unit: z.string().trim().max(64),
    difference: shortLabel,
    threshold: nullableText,
    status: z.enum(['within_threshold', 'exceeded', 'informational', 'untested']),
    context: nonEmptyText,
    source_label: shortLabel,
    source_url: nullableText,
  })
  .passthrough()
export type MeasurementRow = z.infer<typeof measurementRowSchema>

export const measurementBlockSchema = presentationBlockBaseSchema
  .extend({
    format: z.literal('measurement'),
    rows: z.array(measurementRowSchema).min(1),
  })
  .passthrough()
export type MeasurementBlock = z.infer<typeof measurementBlockSchema>

export const sequenceStepSchema = z
  .object({
    step_id: shortLabel,
    timestamp_label: shortLabel,
    timestamp_s: nonNegSeconds.nullable(),
    actor: shortLabel,
    action: nonEmptyText,
    observation: nonEmptyText,
    decisive: z.boolean(),
    source_evidence_id: nullableText,
    media_url: nullableText.optional().default(null),
    poster_url: nullableText.optional().default(null),
    media_caption: nullableText.optional().default(null),
  })
  .passthrough()
export type SequenceStep = z.infer<typeof sequenceStepSchema>

export const sequenceBlockSchema = presentationBlockBaseSchema
  .extend({
    format: z.literal('sequence'),
    steps: z.array(sequenceStepSchema).min(1),
  })
  .passthrough()
export type SequenceBlock = z.infer<typeof sequenceBlockSchema>

export const evidenceSummaryClaimSchema = z
  .object({
    claim_id: shortLabel,
    text: nonEmptyText,
    basis: findingBasisSchema,
    evidence_ids: z.array(shortLabel),
  })
  .passthrough()

export const evidenceSummaryUnresolvedSchema = z
  .object({
    criterion_id: shortLabel,
    state: findingStateSchema,
    gap: nonEmptyText,
  })
  .passthrough()

export const evidenceSummarySourceSchema = z
  .object({
    evidence_id: nullableText,
    label: shortLabel,
    url: nullableText,
    access_note: nullableText,
  })
  .passthrough()

export const evidenceSummaryBlockSchema = presentationBlockBaseSchema
  .extend({
    format: z.literal('evidence_summary'),
    fallback_reason: z.enum(['primary', 'missing_media', 'blocked_capture', 'render_failed']),
    supported_claims: z.array(evidenceSummaryClaimSchema),
    unresolved_checks: z.array(evidenceSummaryUnresolvedSchema),
    sources: z.array(evidenceSummarySourceSchema),
    reconstruction_disclaimer: nullableText,
  })
  .passthrough()
export type EvidenceSummaryBlock = z.infer<typeof evidenceSummaryBlockSchema>

export const presentationBlockSchema = z.discriminatedUnion('format', [
  demonstrationBlockSchema,
  beforeAfterBlockSchema,
  referenceActualBlockSchema,
  measurementBlockSchema,
  sequenceBlockSchema,
  evidenceSummaryBlockSchema,
])
export type PresentationBlock = z.infer<typeof presentationBlockSchema>

export const chapterPresentationSchema = z
  .object({
    chapter_id: shortLabel,
    card_key: shortLabel,
    criterion_ids: z.array(shortLabel),
    blocks: z.array(presentationBlockSchema).min(1),
  })
  .passthrough()
export type ChapterPresentation = z.infer<typeof chapterPresentationSchema>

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

export const contextLinkSchema = z
  .object({
    label: shortLabel,
    url: nullableText,
    unavailable_reason: nullableText.optional().default(null),
  })
  .passthrough()
export type ContextLink = z.infer<typeof contextLinkSchema>

export const relatedWorkItemSchema = z
  .object({
    label: shortLabel,
    key: shortLabel,
    url: nullableText,
    relationship: shortLabel,
  })
  .passthrough()
export type RelatedWorkItem = z.infer<typeof relatedWorkItemSchema>

export const sourceHistoryEntrySchema = z
  .object({
    entry_id: shortLabel,
    title: nonEmptyText,
    description: nonEmptyText,
    superseded: z.boolean().optional().default(false),
    inferred: z.boolean().optional().default(false),
    links: z.array(contextLinkSchema).default([]),
  })
  .passthrough()
export type SourceHistoryEntry = z.infer<typeof sourceHistoryEntrySchema>

export const checkDetailOverlaySchema = z
  .object({
    status_label: nullableText.optional().default(null),
    worker_observation: nonEmptyText,
    inspector_result: nonEmptyText,
    gap: nullableText,
    source_label: shortLabel,
    source_url: nullableText,
    source_unavailable_reason: nullableText.optional().default(null),
    cited_media_url: nullableText.optional().default(null),
    cited_time_s: nonNegSeconds.optional().nullable().default(null),
  })
  .passthrough()
export type CheckDetailOverlay = z.infer<typeof checkDetailOverlaySchema>

export const cardContextSchema = z
  .object({
    card_key: shortLabel,
    area: shortLabel,
    work_item: z
      .object({
        label: shortLabel,
        key: shortLabel,
        url: nullableText,
      })
      .passthrough(),
    card_url: nullableText,
    status_label: shortLabel,
    basis_summary: shortLabel,
    site_or_env: nullableText,
    date_label: nullableText,
    initiative: hierarchyRefSchema,
    epic: hierarchyRefSchema,
    broader_objective: nonEmptyText,
    background: nonEmptyText,
    background_inferred: z.boolean().optional().default(false),
    background_source: nullableText.optional().default(null),
    problem: nonEmptyText,
    original_design_intent: nonEmptyText,
    amendments: z.array(cardAmendmentSchema).default([]),
    related_work: z.array(relatedWorkItemSchema).default([]),
    related_cards: z.array(relatedCardSchema).default([]),
    takeaway_observed: nonEmptyText,
    takeaway_primary_links: z.array(contextLinkSchema).default([]),
    unresolved_summary: nonEmptyText,
    sources_history: z.array(sourceHistoryEntrySchema).default([]),
    check_details: z.record(shortLabel, checkDetailOverlaySchema).default({}),
    is_real_footage_simulated_review: z.boolean().optional().default(false),
  })
  .passthrough()
export type CardContext = z.infer<typeof cardContextSchema>

export const packetPresentationOverlaySchema = z
  .object({
    card_key: shortLabel,
    packet_version: shortLabel,
    context: cardContextSchema,
    chapters: z.array(chapterPresentationSchema),
  })
  .passthrough()
export type PacketPresentationOverlay = z.infer<typeof packetPresentationOverlaySchema>

export const presentationFixtureBundleSchema = z
  .object({
    schema: z.literal(PRESENTATION_SCHEMA),
    bundle_version: shortLabel,
    overlays: z.array(packetPresentationOverlaySchema).min(1),
  })
  .passthrough()
export type PresentationFixtureBundle = z.infer<typeof presentationFixtureBundleSchema>

/**
 * Re-exported shared packet types so callers can import presentation and
 * packet types together without duplicating definitions.
 */
export type {
  EvidenceItem,
  FindingBasis,
  FindingState,
  PlanCriterion,
  RelatedCard,
  ReviewFinding,
  ReviewPacket,
  TinSnipCaption,
  TinSnipChapter,
}

/**
 * Returns overlapping narration-vs-silent-stretch pairs so renderers and tests
 * verify narration stays silent whenever original audio is being judged.
 */
export function findNarrationSilentOverlaps(
  block: Pick<PresentationBlock, 'narration_cues' | 'silent_stretches'>,
): Array<{ cue_id: string; stretch_reason: string }> {
  const overlaps: Array<{ cue_id: string; stretch_reason: string }> = []
  for (const cue of block.narration_cues) {
    for (const stretch of block.silent_stretches) {
      if (cue.start_s < stretch.end_s && cue.end_s > stretch.start_s) {
        overlaps.push({ cue_id: cue.cue_id, stretch_reason: stretch.reason })
      }
    }
  }
  return overlaps
}

export function isTimeInSilentStretch(
  stretches: readonly SilentStretch[],
  timeS: number,
): SilentStretch | null {
  return stretches.find((s) => timeS >= s.start_s && timeS < s.end_s) ?? null
}

export function getActiveNarrationCue(
  block: Pick<PresentationBlock, 'narration_cues' | 'silent_stretches'>,
  timeS: number,
): NarrationCue | null {
  if (isTimeInSilentStretch(block.silent_stretches, timeS)) return null
  return block.narration_cues.find((c) => timeS >= c.start_s && timeS < c.end_s) ?? null
}

export function formatHierarchyBreadcrumb(
  initiative: HierarchyRef,
  epic: HierarchyRef,
): string {
  const parts: string[] = []
  if (initiative.state === 'assigned' && initiative.title) {
    parts.push(initiative.key ? `${initiative.key} (${initiative.title})` : initiative.title)
  }
  if (epic.state === 'assigned' && epic.title) {
    parts.push(epic.key ? `${epic.key} (${epic.title})` : epic.title)
  }
  if (parts.length > 0) return parts.join(' › ')
  if (initiative.state === 'unknown' || epic.state === 'unknown') {
    return 'Unknown'
  }
  if (initiative.state === 'inferred' || epic.state === 'inferred') {
    return 'Unassigned (related inferred)'
  }
  return 'Unassigned'
}

/**
 * Versioned public fixture covering all six presentation formats, multi-format
 * chapters, silent audio stretches, assigned vs unassigned/inferred/unknown
 * hierarchy states, amendments preserving original intent, and corrected
 * historical checks using invented DEMO-* keys.
 */
export const PRESENTATION_FIXTURE_V1: PresentationFixtureBundle =
  presentationFixtureBundleSchema.parse({
    schema: PRESENTATION_SCHEMA,
    bundle_version: '2026.12.22-r3.1',
    overlays: [
      {
        card_key: 'DEMO-1',
        packet_version: 'pkt-demo1-v1',
        context: {
          card_key: 'DEMO-1',
          area: 'Checkout',
          work_item: {
            label: 'Checkout Flow Refresh',
            key: 'DEMO-10',
            url: null,
          },
          card_url: null,
          status_label: 'Ready for review',
          basis_summary: 'Independent visual diff · Staging',
          site_or_env: 'Demo Lab A',
          date_label: 'Dec 21, 2026',
          initiative: {
            state: 'assigned',
            key: 'INIT-1',
            title: 'Mobile Checkout Ergonomics',
            url: null,
            note: 'Assigned initiative recorded at pre-pro handoff.',
          },
          epic: {
            state: 'assigned',
            key: 'EPIC-12',
            title: 'Compact Cart & Thumb Reach',
            url: null,
            note: 'Assigned epic for mobile cart spacing updates.',
          },
          broader_objective:
            'Fit one extra product row on standard phone screens without crowding the primary Checkout button.',
          background:
            'Customer usability notes showed three-item carts pushed the third item under the fold.',
          background_inferred: false,
          background_source: null,
          problem:
            'An 18px sticky footer bottom padding hid the third cart row on 390px phone screens.',
          original_design_intent:
            'Tighten sticky cart footer margin from 18px to 12px while keeping at least 44px tap clearance above the home indicator.',
          amendments: [
            {
              amendment_id: 'amend-demo1-1',
              author: 'Alex (Designer)',
              date: 'Dec 20, 2026',
              reason: 'Preserve safe-area clearance on gesture-bar phones.',
              approval_source: 'Design Review Note #14',
              criteria_affected: ['AC-01'],
              summary:
                'Added explicit check that bottom tap clearance stays >= 44px while tightening outer margin to 12px.',
            },
          ],
          related_work: [
            {
              label: 'Payment sheet keyboard layout',
              key: 'DEMO-2',
              url: null,
              relationship: 'Sibling checkout card',
            },
          ],
          related_cards: [{ key: 'DEMO-2', reason: 'Sibling checkout spacing check' }],
          takeaway_observed:
            'Before-and-after captures at 390×844 show the third cart item clearly visible at 12px spacing with the Checkout CTA still prominent.',
          takeaway_primary_links: [
            {
              label: 'Sample baseline & updated frames',
              url: './clips/snip-01-poster.png',
              unavailable_reason: null,
            },
          ],
          unresolved_summary:
            'Subjective visual sign-off: confirm the tighter 12px footer spacing feels balanced against the 18px baseline.',
          sources_history: [
            {
              entry_id: 'src-demo1-1',
              title: 'Mobile layout comparison clip',
              description: 'Sample capture on Demo Lab A, build v2.4.18.',
              superseded: false,
              inferred: false,
              links: [
                {
                  label: 'Open clip poster',
                  url: './clips/snip-01-poster.png',
                  unavailable_reason: null,
                },
              ],
            },
          ],
          check_details: {
            'AC-01': {
              worker_observation: 'Captured 18px baseline and 12px updated footer at 390×844.',
              inspector_result: 'Reserved for owner visual sign-off.',
              gap: 'Subjective visual balance sign-off needed.',
              source_label: 'Sample clip snip-01',
              source_url: './clips/snip-01.mp4',
              source_unavailable_reason: null,
              cited_media_url: './clips/snip-01.mp4',
              cited_time_s: 2,
            },
          },
          is_real_footage_simulated_review: false,
        },
        chapters: [
          {
            chapter_id: 'ch-demo1-1',
            card_key: 'DEMO-1',
            criterion_ids: ['AC-01'],
            blocks: [
              {
                block_id: 'blk-demo1-ba',
                format: 'before_after',
                title: 'Footer spacing: 18px baseline vs 12px updated',
                summary: 'Third cart row moves cleanly into view at 12px margin.',
                source_evidence_ids: ['ev-demo1-1'],
                criterion_ids: ['AC-01'],
                original_time_range: { start_s: 0, end_s: 8 },
                timed_captions: [
                  { start_s: 0, end_s: 4, text: 'Baseline 18px footer clips the third cart item.' },
                  { start_s: 4, end_s: 8, text: 'Updated 12px footer reveals the full third row.' },
                ],
                narration_cues: [
                  {
                    cue_id: 'cue-d1-1',
                    start_s: 0,
                    end_s: 3.5,
                    text: 'Compare the 18px baseline footer against the updated 12px margin.',
                    role: 'context',
                  },
                ],
                silent_stretches: [],
                evidence_categories: ['visual'],
                before: {
                  label: 'Before · 18px margin',
                  media_kind: 'video',
                  media_url: './clips/snip-01.mp4',
                  poster_url: './clips/snip-01-poster.png',
                  captured_at: '2026-12-21T10:15:00Z',
                  build_revision: 'v2.4.17',
                },
                after: {
                  label: 'After · 12px margin',
                  media_kind: 'video',
                  media_url: './clips/snip-01.mp4',
                  poster_url: './clips/snip-01-poster.png',
                  captured_at: '2026-12-21T11:05:00Z',
                  build_revision: 'v2.4.18',
                },
                sync_playback: true,
                default_mode: 'slider',
              },
              {
                block_id: 'blk-demo1-ref',
                format: 'reference_actual',
                title: 'Approved spec vs captured mobile frame',
                summary: 'Compares approved spacing target against live capture.',
                source_evidence_ids: ['ev-demo1-1'],
                criterion_ids: ['AC-01'],
                original_time_range: null,
                timed_captions: [],
                narration_cues: [],
                silent_stretches: [],
                evidence_categories: ['visual'],
                reference: {
                  label: 'Reference spec (12px target)',
                  revision: 'design-r2',
                  media_kind: 'image',
                  media_url: './clips/snip-01-poster.png',
                  poster_url: null,
                  notes: 'Target 12px outer margin with 44px CTA height.',
                },
                actual: {
                  label: 'Actual capture (v2.4.18)',
                  revision: 'v2.4.18',
                  media_kind: 'image',
                  media_url: './clips/snip-01-poster.png',
                  poster_url: null,
                  notes: 'Rendered at 390×844 on Demo Lab A.',
                },
                differences: [
                  'Third item row fits 6px higher above the sticky footer.',
                  'CTA button height remains 48px (> 44px minimum).',
                ],
              },
            ],
          },
        ],
      },
      {
        card_key: 'DEMO-4',
        packet_version: 'pkt-demo4-v1',
        context: {
          card_key: 'DEMO-4',
          area: 'Checkout',
          work_item: {
            label: 'Dark Surface Contrast',
            key: 'DEMO-40',
            url: null,
          },
          card_url: null,
          status_label: 'Ready for review',
          basis_summary: 'Independent check + audio/visual sample · Staging',
          site_or_env: 'Demo Lab A',
          date_label: 'Dec 21, 2026',
          initiative: {
            state: 'unassigned',
            key: null,
            title: null,
            url: null,
            note: 'No initiative assigned at pre-pro.',
          },
          epic: {
            state: 'inferred',
            key: 'DEMO-40',
            title: 'Checkout Accessibility Polish',
            url: null,
            note: 'Inferred from linked PR group; no formal parent epic set.',
          },
          broader_objective:
            'Ensure promo and error alerts stay legible on dark mobile surfaces without alarming contrast.',
          background:
            'Reconstructed from recent accessibility audit notes on dark checkout cards.',
          background_inferred: true,
          background_source: 'Accessibility Audit Summary (sample)',
          problem:
            'Coupon error banner used low-contrast muted text over #101922, falling below 4.5:1 ratio.',
          original_design_intent:
            'Increase coupon error banner contrast to meet WCAG AA while keeping tone calm and scannable.',
          amendments: [],
          related_work: [
            {
              label: 'Checkout Flow Refresh',
              key: 'DEMO-1',
              url: null,
              relationship: 'Group sibling',
            },
          ],
          related_cards: [],
          takeaway_observed:
            'Demonstration clip shows the updated amber-tinted error alert and voiceover check staying legible without clipping.',
          takeaway_primary_links: [
            {
              label: 'Sample demonstration clip',
              url: './clips/snip-02.mp4',
              unavailable_reason: null,
            },
          ],
          unresolved_summary:
            'Confirm updated error banner contrast and spoken screen-reader cadence.',
          sources_history: [
            {
              entry_id: 'src-demo4-1',
              title: 'Original vs corrected contrast check',
              description: 'Initial check noted 3.9:1; revised build measured 5.4:1.',
              superseded: true,
              inferred: false,
              links: [],
            },
            {
              entry_id: 'src-demo4-2',
              title: 'Corrected build v2.4.18 capture',
              description: 'Measured 5.4:1 contrast and recorded screen-reader prompt.',
              superseded: false,
              inferred: false,
              links: [
                {
                  label: 'Open clip',
                  url: './clips/snip-02.mp4',
                  unavailable_reason: null,
                },
              ],
            },
          ],
          check_details: {
            'AC-01': {
              worker_observation: 'Measured 5.4:1 contrast ratio on dark card surface.',
              inspector_result: 'Independent check verified contrast; owner visual check open.',
              gap: 'Confirm subjective readability on OLED dark surface.',
              source_label: 'Sample clip snip-02',
              source_url: './clips/snip-02.mp4',
              source_unavailable_reason: null,
              cited_media_url: './clips/snip-02.mp4',
              cited_time_s: 3,
            },
          },
          is_real_footage_simulated_review: false,
        },
        chapters: [
          {
            chapter_id: 'ch-demo4-1',
            card_key: 'DEMO-4',
            criterion_ids: ['AC-01'],
            blocks: [
              {
                block_id: 'blk-demo4-demo',
                format: 'demonstration',
                title: 'Coupon error banner & voiceover playback',
                summary: 'Listen through 2s–5s silent stretch for original screen-reader audio.',
                source_evidence_ids: ['ev-demo4-1'],
                criterion_ids: ['AC-01'],
                original_time_range: { start_s: 0, end_s: 7 },
                timed_captions: [
                  { start_s: 0, end_s: 2, text: 'Enter expired promo code.' },
                  { start_s: 2, end_s: 5, text: '[Original audio] Error banner announced cleanly.' },
                  { start_s: 5, end_s: 7, text: 'Banner remains visible above keyboard.' },
                ],
                narration_cues: [
                  {
                    cue_id: 'cue-d4-1',
                    start_s: 0,
                    end_s: 1.8,
                    text: 'Tester submits an expired coupon code.',
                    role: 'context',
                  },
                  {
                    cue_id: 'cue-d4-2',
                    start_s: 5.2,
                    end_s: 7,
                    text: 'Contrast stays legible above the keyboard.',
                    role: 'takeaway',
                  },
                ],
                silent_stretches: [
                  {
                    start_s: 2,
                    end_s: 5,
                    reason: 'Original screen-reader announcement is judged here.',
                  },
                ],
                evidence_categories: ['visual', 'functional'],
                media_url: './clips/snip-02.mp4',
                poster_url: './clips/snip-02-poster.png',
                has_original_audio: true,
                focus_area: {
                  label: 'Error banner',
                  x_pct: 12,
                  y_pct: 36,
                  w_pct: 76,
                  h_pct: 18,
                },
                jump_to_original_url: './clips/snip-02.mp4',
                jump_to_original_s: 2,
              },
              {
                block_id: 'blk-demo4-meas',
                format: 'measurement',
                title: 'Contrast & latency measurements',
                summary: 'Contrast meets 4.5:1 AA threshold; announcement latency informational.',
                source_evidence_ids: ['ev-demo4-1'],
                criterion_ids: ['AC-01'],
                original_time_range: null,
                timed_captions: [],
                narration_cues: [],
                silent_stretches: [],
                evidence_categories: ['quantitative'],
                rows: [
                  {
                    metric_id: 'contrast-ratio',
                    label: 'Error text contrast',
                    expected: '≥ 4.5',
                    observed: '5.4',
                    unit: ':1',
                    difference: '+0.9:1 margin',
                    threshold: '4.5:1 WCAG AA',
                    status: 'within_threshold',
                    context: 'Measured on #101922 card background',
                    source_label: 'Demo Lab contrast check',
                    source_url: null,
                  },
                  {
                    metric_id: 'announce-ms',
                    label: 'Alert render delay',
                    expected: 'Immediate',
                    observed: '110',
                    unit: 'ms',
                    difference: '110 ms',
                    threshold: null,
                    status: 'informational',
                    context: 'No numeric SLA defined in card criteria',
                    source_label: 'Demo Lab trace',
                    source_url: null,
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        card_key: 'DEMO-7',
        packet_version: 'pkt-demo7-v1',
        context: {
          card_key: 'DEMO-7',
          area: 'Telemetry',
          work_item: {
            label: 'Offline Sync Recovery',
            key: 'DEMO-70',
            url: null,
          },
          card_url: null,
          status_label: 'Ready for review',
          basis_summary: 'Sequence log & clip · Staging',
          site_or_env: 'Demo Lab B',
          date_label: 'Dec 21, 2026',
          initiative: {
            state: 'unknown',
            key: null,
            title: null,
            url: null,
            note: 'Parent initiative not supplied in snapshot.',
          },
          epic: {
            state: 'unassigned',
            key: null,
            title: null,
            url: null,
            note: 'No epic assigned.',
          },
          broader_objective:
            'Keep field technicians confident that queued actions synced when cellular link returns.',
          background: 'Field reports noted silent drops when LTE reconnected.',
          background_inferred: false,
          background_source: null,
          problem: 'Reconnect toast dismissed too quickly or did not appear at all.',
          original_design_intent:
            'Show a clear reconnect confirmation toast for 2.8s when queued offline actions flush.',
          amendments: [],
          related_work: [
            {
              label: 'Retry queue badge counter',
              key: 'DEMO-8',
              url: null,
              relationship: 'Shared clip chapter 2',
            },
          ],
          related_cards: [{ key: 'DEMO-8', reason: 'Same reconnect test run' }],
          takeaway_observed:
            'Sequence trace shows offline drop, LTE recovery, and a 2.8s toast appearing at t=3.2s.',
          takeaway_primary_links: [
            {
              label: 'Multi-chapter reconnect clip',
              url: './clips/snip-03.mp4',
              unavailable_reason: null,
            },
          ],
          unresolved_summary:
            'Does the 2.8s reconnect toast stay visible long enough, or bump to 4s?',
          sources_history: [
            {
              entry_id: 'src-demo7-1',
              title: 'Multi-card reconnect recording',
              description: 'Chapter 1 covers DEMO-7 (0–5s); Chapter 2 covers DEMO-8 (5–10s).',
              superseded: false,
              inferred: false,
              links: [],
            },
          ],
          check_details: {
            'AC-01': {
              worker_observation: 'Toast appeared at 3.2s and stayed visible for 2.8s.',
              inspector_result: 'Timing confirmed; duration preference is open for owner.',
              gap: 'Decide if 2.8s is sufficient or 4s is needed.',
              source_label: 'Sample clip snip-03',
              source_url: './clips/snip-03.mp4',
              source_unavailable_reason: null,
              cited_media_url: './clips/snip-03.mp4',
              cited_time_s: 3.2,
            },
          },
          is_real_footage_simulated_review: false,
        },
        chapters: [
          {
            chapter_id: 'ch-demo7-1',
            card_key: 'DEMO-7',
            criterion_ids: ['AC-01'],
            blocks: [
              {
                block_id: 'blk-demo7-seq',
                format: 'sequence',
                title: 'Offline drop to reconnect toast sequence',
                summary: 'Decisive event at 0:03.2 when LTE restores and toast renders.',
                source_evidence_ids: ['ev-demo7-1'],
                criterion_ids: ['AC-01'],
                original_time_range: { start_s: 0, end_s: 5 },
                timed_captions: [
                  { start_s: 0, end_s: 2.5, text: 'Connection drops to offline mode.' },
                  { start_s: 2.5, end_s: 5, text: 'LTE restores and 2.8s sync toast shows.' },
                ],
                narration_cues: [
                  {
                    cue_id: 'cue-d7-1',
                    start_s: 0,
                    end_s: 2.2,
                    text: 'Watch the reconnect toast timing once LTE returns.',
                    role: 'context',
                  },
                ],
                silent_stretches: [],
                evidence_categories: ['functional', 'technical'],
                steps: [
                  {
                    step_id: 'step-1',
                    timestamp_label: '0:00.4',
                    timestamp_s: 0.4,
                    actor: 'Simulator',
                    action: 'Drop network to offline',
                    observation: 'Offline banner activates with 2 queued actions.',
                    decisive: false,
                    source_evidence_id: 'ev-demo7-1',
                  },
                  {
                    step_id: 'step-2',
                    timestamp_label: '0:03.2',
                    timestamp_s: 3.2,
                    actor: 'App client',
                    action: 'Restore LTE & flush queue',
                    observation: 'Reconnect confirmation toast renders for 2.8s.',
                    decisive: true,
                    source_evidence_id: 'ev-demo7-1',
                  },
                  {
                    step_id: 'step-3',
                    timestamp_label: '0:06.0',
                    timestamp_s: 6.0,
                    actor: 'App client',
                    action: 'Auto-dismiss toast',
                    observation: 'Toast clears cleanly with queue empty.',
                    decisive: false,
                    source_evidence_id: 'ev-demo7-1',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        card_key: 'DEMO-11',
        packet_version: 'pkt-demo11-v1',
        context: {
          card_key: 'DEMO-11',
          area: 'Auth',
          work_item: {
            label: 'Biometric Resume',
            key: 'DEMO-110',
            url: null,
          },
          card_url: null,
          status_label: 'Ready for review',
          basis_summary: 'Worker note only · missing lock-screen video',
          site_or_env: 'Demo Lab A',
          date_label: 'Dec 21, 2026',
          initiative: {
            state: 'unassigned',
            key: null,
            title: null,
            url: null,
            note: 'No initiative assigned.',
          },
          epic: {
            state: 'unassigned',
            key: null,
            title: null,
            url: null,
            note: 'No epic assigned.',
          },
          broader_objective:
            'Keep biometric session resume reliable from both backgrounded and cold-started states.',
          background: 'Cold-start unlock occasionally looped back to PIN entry.',
          background_inferred: false,
          background_source: null,
          problem: 'AC-03 lock-screen cold-start recording was never attached.',
          original_design_intent:
            'Verify biometric prompt succeeds from a locked cold start without falling back to PIN.',
          amendments: [],
          related_work: [],
          related_cards: [],
          takeaway_observed:
            'Warm background resume passed, but no media exists for the required AC-03 locked cold-start path.',
          takeaway_primary_links: [
            {
              label: 'AC-03 cold-start recording',
              url: null,
              unavailable_reason: 'No recording was attached by the implementing worker.',
            },
          ],
          unresolved_summary:
            'Missing AC-03 lock-screen cold-start recording; cannot mark as pass.',
          sources_history: [
            {
              entry_id: 'src-demo11-1',
              title: 'Missing cold-start evidence',
              description: 'Inspector marked AC-03 missing; use Get more evidence to request capture.',
              superseded: false,
              inferred: false,
              links: [],
            },
          ],
          check_details: {
            'AC-01': {
              worker_observation: 'Warm resume succeeded in 420ms.',
              inspector_result: 'Independent check confirmed AC-01 pass.',
              gap: null,
              source_label: 'Warm resume log',
              source_url: null,
              source_unavailable_reason: 'Inline text log in sample fixture (no external host).',
              cited_media_url: null,
              cited_time_s: null,
            },
            'AC-03': {
              worker_observation: 'Worker did not capture locked cold-start video.',
              inspector_result: 'Marked missing — cannot pass without proof.',
              gap: 'Missing AC-03 lock-screen cold-start recording',
              source_label: 'Missing recording',
              source_url: null,
              source_unavailable_reason: 'No artifact uploaded for AC-03 yet.',
              cited_media_url: null,
              cited_time_s: null,
            },
          },
          is_real_footage_simulated_review: false,
        },
        chapters: [
          {
            chapter_id: 'ch-demo11-1',
            card_key: 'DEMO-11',
            criterion_ids: ['AC-03'],
            blocks: [
              {
                block_id: 'blk-demo11-sum',
                format: 'evidence_summary',
                title: 'Missing AC-03 cold-start proof summary',
                summary: 'Media missing for AC-03; warm resume passed separately.',
                source_evidence_ids: [],
                criterion_ids: ['AC-01', 'AC-03'],
                original_time_range: null,
                timed_captions: [],
                narration_cues: [],
                silent_stretches: [],
                evidence_categories: ['functional'],
                fallback_reason: 'missing_media',
                supported_claims: [
                  {
                    claim_id: 'claim-1',
                    text: 'Warm resume succeeds after 5-minute backgrounding.',
                    basis: 'independent',
                    evidence_ids: ['ev-demo11-1'],
                  },
                ],
                unresolved_checks: [
                  {
                    criterion_id: 'AC-03',
                    state: 'missing',
                    gap: 'Missing AC-03 lock-screen cold-start recording.',
                  },
                ],
                sources: [
                  {
                    evidence_id: null,
                    label: 'AC-03 Cold-Start Capture',
                    url: null,
                    access_note: 'No capture uploaded yet; request via Get more evidence.',
                  },
                ],
                reconstruction_disclaimer:
                  'Summary generated from available warm-resume packet; missing AC-03 video is not simulated as proof.',
              },
            ],
          },
        ],
      },
      {
        card_key: 'DEMO-14',
        packet_version: 'pkt-demo14-v1',
        context: {
          card_key: 'DEMO-14',
          area: 'Auth',
          work_item: {
            label: 'Session Timeout',
            key: 'DEMO-140',
            url: null,
          },
          card_url: null,
          status_label: 'Ready for review',
          basis_summary: 'Stale build clip + scoped waiver · Demo Lab A',
          site_or_env: 'Demo Lab A',
          date_label: 'Dec 22, 2026',
          initiative: {
            state: 'unassigned',
            key: null,
            title: null,
            url: null,
            note: 'No initiative assigned.',
          },
          epic: {
            state: 'unassigned',
            key: null,
            title: null,
            url: null,
            note: 'No epic assigned.',
          },
          broader_objective:
            'Warn idle mobile users 45 seconds before session expiry so unsaved edits are protected.',
          background: 'Build v2.4.18 landed after the v2.4.15 modal capture.',
          background_inferred: false,
          background_source: null,
          problem: 'Existing capture is from replaced build v2.4.15; v2.4.18 clip render failed.',
          original_design_intent:
            'Show a 45-second countdown modal before expiring an idle mobile session.',
          amendments: [],
          related_work: [],
          related_cards: [],
          takeaway_observed:
            'v2.4.15 modal passed earlier, but v2.4.18 clip render failed and AC-02 relies on a scoped waiver.',
          takeaway_primary_links: [],
          unresolved_summary:
            'Build v2.4.18 replaced v2.4.15 after capture — ship as-is or get re-verified proof?',
          sources_history: [
            {
              entry_id: 'src-demo14-1',
              title: 'Superseded build v2.4.15 recording',
              description: 'Replaced by v2.4.18.',
              superseded: true,
              inferred: false,
              links: [],
            },
          ],
          check_details: {
            'AC-01': {
              worker_observation: 'Captured on superseded build v2.4.15.',
              inspector_result: 'Marked stale against build v2.4.18.',
              gap: 'Re-capture on v2.4.18 required for fresh pass.',
              source_label: 'Superseded clip snip-05',
              source_url: './clips/snip-05.mp4',
              source_unavailable_reason: null,
              cited_media_url: './clips/snip-05.mp4',
              cited_time_s: 2,
            },
            'AC-02': {
              worker_observation: 'Waiver applied for legacy Safari 15 viewport.',
              inspector_result: 'Waived (never standing pass); source & scope recorded.',
              gap: 'Scoped waiver does not prove current build.',
              source_label: 'Owner waiver #DEMO-W1',
              source_url: null,
              source_unavailable_reason: 'Recorded inline in sample fixture.',
              cited_media_url: null,
              cited_time_s: null,
            },
          },
          is_real_footage_simulated_review: false,
        },
        chapters: [
          {
            chapter_id: 'ch-demo14-1',
            card_key: 'DEMO-14',
            criterion_ids: ['AC-01', 'AC-02'],
            blocks: [
              {
                block_id: 'blk-demo14-renderfail',
                format: 'evidence_summary',
                title: 'v2.4.18 render unavailable — stale & waived summary',
                summary: 'Generation failed for v2.4.18 clip; stale build and scoped waiver shown honestly.',
                source_evidence_ids: ['ev-demo-14-1'],
                criterion_ids: ['AC-01', 'AC-02'],
                original_time_range: null,
                timed_captions: [],
                narration_cues: [],
                silent_stretches: [],
                evidence_categories: ['functional'],
                fallback_reason: 'render_failed',
                supported_claims: [],
                unresolved_checks: [
                  {
                    criterion_id: 'AC-01',
                    state: 'stale',
                    gap: 'Build v2.4.18 replaced v2.4.15 after capture.',
                  },
                  {
                    criterion_id: 'AC-02',
                    state: 'waived',
                    gap: 'Waived for Legacy Safari 15 only (#DEMO-W1).',
                  },
                ],
                sources: [
                  {
                    evidence_id: 'ev-demo-14-1',
                    label: 'Superseded v2.4.15 recording',
                    url: './clips/snip-05.mp4',
                    access_note: 'Stale build v2.4.15',
                  },
                ],
                reconstruction_disclaimer:
                  'Renderer failed for v2.4.18; superseded v2.4.15 clip and waiver are shown distinctly from passes.',
              },
              {
                block_id: 'blk-demo14-stale-demo',
                format: 'demonstration',
                title: 'Superseded v2.4.15 capture (stale reference)',
                summary: 'Captured on older build v2.4.15 prior to v2.4.18.',
                source_evidence_ids: ['ev-demo-14-1'],
                criterion_ids: ['AC-01'],
                original_time_range: { start_s: 0, end_s: 7 },
                timed_captions: [
                  { start_s: 0, end_s: 7, text: 'Recorded on superseded build v2.4.15.' },
                ],
                narration_cues: [],
                silent_stretches: [],
                evidence_categories: ['visual'],
                media_url: './clips/snip-05.mp4',
                poster_url: './clips/snip-05-poster.png',
                has_original_audio: false,
                focus_area: null,
                jump_to_original_url: './clips/snip-05.mp4',
                jump_to_original_s: 0,
              },
            ],
          },
        ],
      },
    ],
  })
