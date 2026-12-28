import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Corpus, copyAsset, canonical, publish, recordSchema, sanitize, sha, type Capture } from '../src/server/tinsnips/corpus'
import { exportDataset } from '../src/server/tinsnips/dataset'
import { traceAttempts } from '../src/server/tinsnips/traces'

const corpus = new Corpus()
const queue = join(corpus.base, 'agent-outbox')
const [command, file, card, stage, group] = process.argv.slice(2)

async function stageRecord(input: Capture) {
  const entry = sanitize(input)
  const body = canonical(entry)
  await publish(queue, sha(body) + '.json', body)
  return entry.id
}

async function send(base: URL, path: string, bytes: Buffer | string) {
  const token = process.env.TINSTAR_INSTALL_TOKEN
  if (!token) throw new Error('Missing installation token')
  const reply = await fetch(new URL('/api/tinsnips/corpus' + path, base), { method: 'POST',
    redirect: 'error', headers: { Authorization: 'Bearer ' + token }, body: new Uint8Array(Buffer.from(bytes)) })
  if (!reply.ok || !(await reply.json()).ok) throw new Error('Submission failed: HTTP ' + reply.status)
}

async function drain(base?: URL) {
  await mkdir(queue, { mode: 0o700, recursive: true })
  for (const name of await readdir(queue)) {
    if (!name.endsWith('.json')) continue
    const path = join(queue, name)
    const entry = sanitize(recordSchema.parse(JSON.parse(await readFile(path, 'utf8'))))
    for (const { hash } of entry.assets) {
      if (!base) continue
      const path = join(corpus.objects, hash)
      await copyAsset(path, undefined, hash)
      await send(base, '/objects/' + hash, await readFile(path))
    }
    if (base) await send(base, '', canonical(entry))
    else await corpus.ingest(entry)
    await rm(path)
    console.log('Recorded', entry.id)
  }
}

async function main() {
  if (command === 'reclean' && (!file || file === '--dry-run') && !card) {
    console.log(canonical(await corpus.reclean(file === '--dry-run')))
  } else if (command === 'trace' && file && card && stage) {
    const ids = []
    for (const entry of traceAttempts(await readFile(file, 'utf8'), { card, stage, group })) ids.push(await stageRecord(entry))
    console.log(JSON.stringify({ count: ids.length, ids }))
  } else if (command === 'stage' && file) {
    console.log(await stageRecord(recordSchema.parse(JSON.parse(await readFile(file, 'utf8')))))
  } else if (command === 'object' && file) {
    await mkdir(corpus.objects, { recursive: true, mode: 0o700 })
    const { hash, omitted } = await copyAsset(file, corpus.objects)
    if (omitted) throw new Error('Asset redacted. Mark it omitted in the attempt.')
    console.log(hash)
  } else if (command === 'send' && file) {
    const url = new URL(file)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      throw new Error('Use TLS to protect the installation token')
    }
    await drain(url)
  } else if (command === 'local') await drain()
  else if (command === 'export' && file) console.log(canonical(await exportDataset(corpus, file)))
  else if (command === 'backup' && file) {
    await mkdir(file, { mode: 0o700 })
    const db = corpus.open()
    try { db.prepare('VACUUM INTO ?').run(join(file, 'corpus.sqlite')) } finally { db.close() }
    await mkdir(corpus.objects, { recursive: true, mode: 0o700 })
    await cp(corpus.objects, join(file, 'corpus/objects'), { recursive: true })
  } else throw new Error('Use trace FILE CARD STAGE [GROUP], stage FILE, object FILE, send ORIGIN, local, reclean [--dry-run], export DIR or backup DIR')
}

process.umask(0o077)
main().catch(error => {
  // A parser error can contain the input itself.
  console.error(command === 'reclean' ? 'Reclean failed' : error instanceof SyntaxError || error.name === 'ZodError' ? 'Invalid input' : error.message)
  process.exitCode = 1
})
