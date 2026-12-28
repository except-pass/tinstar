import { DatabaseSync } from 'node:sqlite'
import { Corpus, fileHash } from './corpus'

const corpus = new Corpus(process.argv[2])
const db = new DatabaseSync(process.argv[3]!, { readOnly: true })
async function run() {
  await corpus.sweep({ db })
  if (process.connected) process.send?.(corpus.health)
}
process.once('disconnect', () => process.exit())
process.on('message', async (message: 'sweep' | { path: string; stamp: string }) => {
  if (message === 'sweep') return run()
  const hash = await fileHash(message.path).catch(error => { corpus.failure(error); return undefined })
  if (process.connected) process.send?.({ ...message, hash })
})
void run()
