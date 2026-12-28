import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { snipVersionId } from '../../../shared/snipVersion'
import { clipFiles, combinedHash } from '../clipDigest'
import { Corpus } from '../corpus'
import { saveFeedback } from '../feedback'
import { TinsnipsStore } from '../store'

it('keeps the displayed text and clip version even when the same file is replaced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feedback-'))
  const store = new TinsnipsStore(':memory:')
  try {
    const corpus = new Corpus(dir)
    const path = join(dir, 'sample.mp4')
    await writeFile(path, 'original')
    const version = {
      card_key: 'DEMO-1', review_cycle_id: 'cycle', packet_version: 'packet', result_version: 'result',
      text: 'Save a draft', clip_sha256: await corpus.retainClip(path),
    }
    expect(version.clip_sha256).toBe(createHash('sha256').update('original').digest('hex'))
    const subject = { type: 'snip', version } as const
    const event = { kind: 'rating', event_id: 'first', payload: { value: 'down' } } as const
    saveFeedback(store.db, subject, [event, event])
    saveFeedback(store.db, subject, [{ ...event, event_id: 'second', payload: { value: 'up' } }])
    expect(saveFeedback(store.db, subject, [event]).rating).toBe('up')
    await writeFile(path, 'replacement')
    const [file] = clipFiles(new Corpus(dir), version.clip_sha256)
    expect(await readFile(file!, 'utf8')).toBe('original')
    for (const change of [{ clip_sha256: await corpus.retainClip(path) }, { text: 'New wording' }, { result_version: 'next' }]) {
      expect(saveFeedback(store.db, { ...subject, version: { ...version, ...change } }, []).rating).toBeNull()
    }
    const rows = store.db.prepare('SELECT subject_id, event_id FROM snip_feedback_events ORDER BY seq').all()
    expect(rows).toEqual(['first', 'second'].map(event_id => ({ event_id, subject_id: snipVersionId(version) })))
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('restores a missing chapter by its original digest during the worker sweep after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feedback-'))
  const store = new TinsnipsStore(':memory:')
  try {
    const corpus = new Corpus(dir)
    const paths = ['first', 'second'].map(name => join(dir, name))
    const hashes = await Promise.all(paths.map(async (path, i) => {
      await writeFile(path, 'chapter ' + i)
      return corpus.retainClip(path)
    }))
    const digest = combinedHash(hashes)
    corpus.indexClip(digest, hashes, paths)
    await rm(join(corpus.objects, hashes[1]!))
    await writeFile(paths[0]!, 'replacement')
    saveFeedback(store.db, { type: 'snip', version: {
      card_key: 'DEMO', review_cycle_id: 'cycle', packet_version: 'packet',
      result_version: 'result', text: 'Review', clip_sha256: digest,
    } }, [{ event_id: 'again', kind: 'remake', payload: { state: 'requested' } }])
    const restarted = new Corpus(dir)
    await restarted.sweep(store)
    expect(await Promise.all(clipFiles(restarted, digest).map(file => readFile(file, 'utf8'))))
      .toEqual(['chapter 0', 'chapter 1'])
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
