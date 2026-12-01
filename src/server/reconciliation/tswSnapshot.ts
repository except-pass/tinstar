import { parseDispatchProvenance, type DispatchProvenance } from './dispatchProvenance'
import { tswKey } from './tswIdentity'

export { tswKey, tswProjectId } from './tswIdentity'
export const tswEvidence = Symbol('TSW status evidence')
type Evidence = {
  dispatchProvenance: DispatchProvenance
  yolo: 'on' | 'off' | null
}

/** Collect only the status coordinator's source fields, without publishing note bodies. */
export function tswSnapshot(row: Record<string, unknown>, source: string, yolo?: unknown): { [tswEvidence]?: Evidence } {
  return { [tswEvidence]: {
    dispatchProvenance: parseDispatchProvenance(row.body_lines, source, tswKey),
    yolo: yolo === 'on' || yolo === 'off' ? yolo : null,
  } }
}
