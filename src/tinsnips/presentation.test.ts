import { describe, expect, it } from 'vitest'
import {
  PRESENTATION_FIXTURE_V1,
  PRESENTATION_SCHEMA,
  findNarrationSilentOverlaps,
  formatHierarchyBreadcrumb,
  getActiveNarrationCue,
  presentationFixtureBundleSchema,
  presentationFormats,
} from './presentation'

describe('TinSnips presentation contract v1', () => {
  it('validates the versioned presentation fixture and covers all six formats', () => {
    const parsed = presentationFixtureBundleSchema.parse(PRESENTATION_FIXTURE_V1)
    expect(parsed.schema).toBe(PRESENTATION_SCHEMA)

    const seenFormats = new Set<string>()
    for (const overlay of parsed.overlays) {
      for (const chapter of overlay.chapters) {
        for (const block of chapter.blocks) {
          seenFormats.add(block.format)
          expect(findNarrationSilentOverlaps(block)).toEqual([])
        }
      }
    }

    for (const fmt of presentationFormats) {
      expect(seenFormats.has(fmt)).toBe(true)
    }
  })

  it('silences narration cues during silent stretches for original audio', () => {
    const demo4 = PRESENTATION_FIXTURE_V1.overlays.find((o) => o.card_key === 'DEMO-4')
    const block = demo4?.chapters[0]?.blocks.find((b) => b.format === 'demonstration')
    expect(block).toBeDefined()
    expect(getActiveNarrationCue(block!, 1.0)?.cue_id).toBe('cue-d4-1')
    expect(getActiveNarrationCue(block!, 3.0)).toBeNull()
    expect(getActiveNarrationCue(block!, 6.0)?.cue_id).toBe('cue-d4-2')
  })

  it('preserves assigned, unassigned, unknown, and inferred hierarchy states', () => {
    const demo1 = PRESENTATION_FIXTURE_V1.overlays.find((o) => o.card_key === 'DEMO-1')!.context
    const demo4 = PRESENTATION_FIXTURE_V1.overlays.find((o) => o.card_key === 'DEMO-4')!.context
    const demo7 = PRESENTATION_FIXTURE_V1.overlays.find((o) => o.card_key === 'DEMO-7')!.context
    const demo11 = PRESENTATION_FIXTURE_V1.overlays.find((o) => o.card_key === 'DEMO-11')!.context

    expect(formatHierarchyBreadcrumb(demo1.initiative, demo1.epic)).toContain('EPIC-12')
    expect(formatHierarchyBreadcrumb(demo4.initiative, demo4.epic)).toBe('Unassigned (related inferred)')
    expect(formatHierarchyBreadcrumb(demo7.initiative, demo7.epic)).toBe('Unknown')
    expect(formatHierarchyBreadcrumb(demo11.initiative, demo11.epic)).toBe('Unassigned')
    expect(demo1.amendments.length).toBeGreaterThan(0)
    expect(demo1.original_design_intent).toBeTruthy()
  })
})
