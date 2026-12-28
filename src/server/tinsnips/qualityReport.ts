import { feedbackCategories } from '../../shared/snipFeedback'
import type { qualityRows } from './quality'

const edits: Record<keyof typeof feedbackCategories, string> = {
  jargon: 'Expand abbreviations on first use and replace internal labels with familiar words.',
  background_missing: 'Open with who needs this change and why.',
  hard_to_understand: 'State the user-visible result in one sentence before explaining how it works.',
  too_dense: 'Give each step its own short sentence.',
  too_long: 'Keep the main explanation to three sentences and move details to More.',
  too_little_detail: 'Name the action, the screen and the expected result.',
  irrelevant_details: 'Remove build logs and implementation history from the summary.',
  before_after_missing: 'Contrast the previous behavior with the result of the same action now.',
  evidence_insufficient: 'Point to a specific visible observation supporting each claim.',
  factually_incorrect: 'Check each claim against the supplied evidence and mark unknowns explicitly.',
  poor_visuals: 'Frame the changed control and hold the resulting state on screen.',
  poor_narration: 'Time each spoken instruction to the corresponding action on screen.',
}

export function proposal({ versions }: ReturnType<typeof qualityRows>, days: number, minimum: number, now = Date.now()) {
  const groups = new Map<string, { type: string; template: string; model: string; reason: string
    count: number; examples: string[]; edit: string }>()
  for (const v of versions.values()) {
    if (v.rating !== 'down' || Date.parse(v.at) < now - days * 86400000 || Date.parse(v.at) > now) continue
    const a = v.attempt
    const template = typeof a?.payload.template === 'string' ? a.payload.template : 'Unknown'
    const model = typeof a?.payload.model === 'string' ? a.payload.model : 'Unknown'
    for (const reason of v.reasons) {
      const key = JSON.stringify([v.type, template, model, reason])
      const group = groups.get(key) ?? { type: v.type, template, model, reason, count: 0, examples: [] as string[],
        edit: edits[reason as keyof typeof edits] }
      group.count++
      if (a?.eligible && !a.omissions.length && group.examples.length < 3) {
        const output = a.payload.final
        const example = (typeof output === 'string' ? output : JSON.stringify(output))?.slice(0, 360)
        if (example && !group.examples.includes(example)) group.examples.push(example)
      }
      groups.set(key, group)
    }
  }
  return { asOf: new Date(now).toISOString(), days, minimum,
    proposals: [...groups.values()].filter(g => g.count >= minimum).sort((a, b) => b.count - a.count) }
}
