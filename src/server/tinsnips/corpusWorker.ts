import { DatabaseSync } from 'node:sqlite'
import { Corpus } from './corpus'

const corpus = new Corpus(process.argv[2])
const db = new DatabaseSync(process.argv[3]!, { readOnly: true })
async function run() {
  await corpus.sweep({ db })
  if (process.connected) process.send?.(corpus.health)
}
process.once('disconnect', () => process.exit())
process.on('message', run)
void run()
