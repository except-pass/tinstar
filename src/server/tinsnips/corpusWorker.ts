import { DatabaseSync } from 'node:sqlite'
import { Corpus } from './corpus'

const corpus = new Corpus(process.argv[2])
const db = new DatabaseSync(process.argv[3]!, { readOnly: true })
async function run() {
  await corpus.sweep({ db })
  if (process.connected) process.send?.(corpus.health)
}
process.once('disconnect', () => process.exit())
process.on('message', async (message: 'sweep' | { path: string; stamp: string } | { digest: string; hashes: string[]; paths: string[] }) => {
  if (message === 'sweep') return run()
  if ('digest' in message) {
    try { corpus.indexClip(message.digest, message.hashes, message.paths) } catch (error) { corpus.failure(error) }
    return
  }
  const hash = await corpus.retainClip(message.path).catch(error => { corpus.failure(error); return undefined })
  if (process.connected) process.send?.({ ...message, hash })
})
void run()
