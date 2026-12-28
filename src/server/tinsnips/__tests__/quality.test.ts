import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { it, expect } from 'vitest'
import { saveFeedback } from '../feedback'
import { quality, qualityRows } from '../quality'
import { proposal } from '../qualityReport'
import { TinsnipsStore } from '../store'
import { snipVersionId } from '../../../shared/snipVersion'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

it('counts shown versions, current ratings and exportable examples separately', () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-'))
  const store = new TinsnipsStore(':memory:')
  const db = store.db
  const read = (query = '') => quality(qualityRows(db, root), new URLSearchParams(query))
  try {
    expect(read()).toMatchObject({ generated: 0, dataset: null, weeks: [] })
    mkdirSync(join(root, 'tinsnips'))
    const corpus = new DatabaseSync(join(root, 'tinsnips', 'corpus.sqlite'))
    corpus.exec('CREATE TABLE records(kind TEXT,payload TEXT)')
    const ids: string[] = []
    for (let i = 0; i < 100; i++) {
      const version = { card_key: 'DEMO', review_cycle_id: 'cycle', packet_version: 'packet',
        result_version: String(i), text: 'Example', clip_sha256: 'clip' }
      const id = snipVersionId(version)
      ids.push(id)
      if (i < 80) saveFeedback(db, { type: 'snip', version }, i < 60 ? [
        { kind: 'rating', event_id: 'rate' + i, payload: { value: i < 20 ? 'down' : 'up' } },
        { kind: 'categories', event_id: 'reasons' + i, payload: { ids: ['jargon', 'jargon'], taxonomy: 1 } },
      ] : [])
      if (i === 0) saveFeedback(db, { type: 'snip', version }, [{ kind: 'rating', event_id: 'clear', payload: { value: null } }])
      corpus.prepare("INSERT INTO records VALUES('attempt',?)").run(JSON.stringify({
        version: id, outcome: 'success', eligible: i !== 1, omissions: [], card: 'DEMO',
        assets: [{ role: 'clip' }], at: new Date(Date.now() - (i % 4) * 7 * 86400000).toISOString(),
        payload: { template: 'v1', model: i < 50 ? 'small' : 'large', revision: i === 21 ? 'other' : 'packet',
          messages: ['Same input'], final: i === 1 ? 'Excluded' : 'Output ' + i },
      }))
    }
    corpus.close()
    db.prepare('UPDATE snip_versions SET parent=? WHERE id IN (?,?)').run(ids[2]!, ids[20]!, ids[21]!)
    expect(read()).toMatchObject({ generated: 100, shown: 80, rated: 59, up: 40,
      complaints: [['jargon', 19]], dataset: { examples: 99, pairs: 1 } })
    expect(read().weeks).toHaveLength(4)
    expect(read('days=6').generated).toBe(25)
    expect(read('template=v1&model=small').generated).toBe(50)
    expect(read('type=summary').generated).toBe(0)
    const rows = qualityRows(db, root)
    expect(proposal(rows, 30, 20).proposals).toEqual([])
    const report = proposal(rows, 30, 2)
    expect(report.proposals[0]).toMatchObject({ count: 19, reason: 'jargon', template: 'v1' })
    expect(report.proposals[0]!.examples).toHaveLength(3)
    expect(JSON.stringify(report)).not.toContain('Excluded')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
