import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { snipVersionId } from '../../../shared/snipVersion'
import { clipDigest } from '../clipDigest'
import { saveFeedback } from '../feedback'
import { TinsnipsStore } from '../store'

it('keeps the displayed text and clip version even when the same file is replaced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feedback-'))
  const store = new TinsnipsStore(':memory:')
  try {
    const path = join(dir, 'sample.mp4')
    await writeFile(path, 'original')
    const version = {
      card_key: 'DEMO-1', review_cycle_id: 'cycle', packet_version: 'packet', result_version: 'result',
      text: 'Save a draft', clip_sha256: await clipDigest([path]),
    }
    expect(version.clip_sha256).toBe(createHash('sha256').update('original').digest('hex'))
    const subject = { type: 'snip', version } as const
    const event = { kind: 'rating', event_id: 'first', payload: { value: 'down' } } as const
    saveFeedback(store.db, subject, [event, event])
    saveFeedback(store.db, subject, [{ ...event, event_id: 'second', payload: { value: 'up' } }])
    expect(saveFeedback(store.db, subject, [event]).rating).toBe('up')
    await writeFile(path, 'replacement')
    for (const change of [{ clip_sha256: await clipDigest([path]) }, { text: 'New wording' }, { result_version: 'next' }]) {
      expect(saveFeedback(store.db, { ...subject, version: { ...version, ...change } }, []).rating).toBeNull()
    }
    const rows = store.db.prepare('SELECT subject_id, event_id FROM snip_feedback_events ORDER BY seq').all()
    expect(rows).toEqual(['first', 'second'].map(event_id => ({ event_id, subject_id: snipVersionId(version) })))
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
