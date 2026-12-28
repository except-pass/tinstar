import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

const digests = new Map<string, { stamp: string; value: Promise<string> }>()

async function hashFile(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** A prepared clip can be replaced at the same URL. Reuse the digest only for unchanged files. */
export async function clipDigest(paths: string[]): Promise<string | null> {
  if (!paths.length) return null
  const parts = await Promise.all(paths.map(async path => {
    const file = await stat(path, { bigint: true })
    const stamp = [file.ino, file.size, file.ctimeNs].join(':')
    const cached = digests.get(path)
    if (cached?.stamp === stamp) return cached.value
    const value = hashFile(path)
    digests.set(path, { stamp, value })
    return value.catch(error => {
      digests.delete(path)
      throw error
    })
  }))
  return parts.length === 1 ? parts[0]! : createHash('sha256').update(parts.join('')).digest('hex')
}
