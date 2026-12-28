import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Corpus } from '../corpus'
import { it, expect } from 'vitest'
import { saveFeedback } from '../feedback'
import { quality, qualityRows } from '../quality'
import { proposal } from '../qualityReport'
import { TinsnipsStore } from '../store'
import { snipVersionId } from '../../../shared/snipVersion'

it('counts shown versions, current ratings and exportable examples separately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-'))
  const store = new TinsnipsStore(':memory:')
  const db = store.db
  const read = (query = '') => quality(qualityRows(db, root), new URLSearchParams('type=summary&' + query))
  try {
    expect(read()).toMatchObject({ generated: 0, dataset: null, weeks: [] })
    const corpus = new Corpus(root)
    const ids: string[] = []
    for (let i = 0; i < 100; i++) {
      const version = { card_key: 'DEMO', review_cycle_id: 'cycle', packet_version: 'packet',
        result_version: String(i), text: 'Example', clip_sha256: null }
      const id = snipVersionId(version)
      ids.push(id)
      if (i < 80) saveFeedback(db, { type: 'summary', version }, i < 60 ? [
        { kind: 'rating', event_id: 'rate' + i, payload: { value: i < 20 ? 'down' : 'up' } },
        { kind: 'categories', event_id: 'reasons' + i, payload: { ids: ['jargon', 'jargon'], taxonomy: 1 } },
      ] : [])
      if (i === 0) saveFeedback(db, { type: 'summary', version }, [{ kind: 'rating', event_id: 'clear', payload: { value: null } }])
      const at = new Date(Date.now() - (i % 4) * 7 * 86400000).toISOString()
      await corpus.ingest({
        schema: 1, kind: 'attempt', stage: 'writing', id: 'attempt-' + i,
        version: id, outcome: 'success', eligible: i !== 1, card: 'DEMO', at, end: at,
        payload: { template: 'v1', model: i < 50 ? 'small' : 'large', revision: i === 21 ? 'other' : 'packet',
          provider: 'fixture', outputSchema: 'plain', parameters: {}, raw: 'Output ' + i,
          messages: [{ role: 'user', content: 'Same input' }], final: i === 1 ? 'Excluded' : 'Output ' + i },
      })
    }
    db.prepare('UPDATE snip_versions SET parent=? WHERE id IN (?,?)').run(ids[2]!, ids[20]!, ids[21]!)
    for (const stage of ['snip_plan', 'clip_verify']) {
      await corpus.ingest({ schema: 1, kind: 'attempt', stage, id: stage, version: stage === 'snip_plan' ? 'f'.repeat(64) : ids[2]!,
        outcome: 'success', card: 'DEMO', at: new Date().toISOString(), payload: { model: 'verifier' } })
    }
    expect(read().models).toEqual(['large', 'small'])
    expect(read()).toMatchObject({ generated: 100, shown: 80, rated: 59, up: 40,
      complaints: [['jargon', 19]], dataset: { examples: 99, pairs: 0 } })
    expect(read().weeks).toHaveLength(4)
    expect(read('days=6').generated).toBe(25)
    expect(read('template=v1&model=small').generated).toBe(50)
    expect(quality(qualityRows(db, root), new URLSearchParams()).generated).toBe(0)
    const rows = qualityRows(db, root)
    expect(proposal(rows, 30, 20).proposals).toEqual([])
    const report = proposal(rows, 30, 2)
    expect(report.proposals[0]).toMatchObject({ count: 19, reason: 'jargon', template: 'v1' })
    expect(report.proposals[0]!.examples).toHaveLength(3)
    expect(JSON.stringify(report)).not.toContain('Excluded')
    const repeated = rows.versions.get(ids[3]!)!.attempt!
    repeated.payload.final = 'Output 2'
    expect(proposal(rows, 30, 2).proposals[0]!.examples).toEqual(['Output 2', 'Output 4', 'Output 5'])
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
