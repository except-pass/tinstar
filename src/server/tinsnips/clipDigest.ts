import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const sources = new Map<string, string[]>()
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
  return rememberClip(paths, parts)
}

function combinedHash(parts: string[]) {
  return parts.length === 1 ? parts[0]! : createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function rememberClip(paths: string[], hashes: string[]) {
  const digest = combinedHash(hashes)
  sources.set(digest, paths)
  return digest
}

export function archivePath(root: string, hash: string, index: number) {
  return join(root, 'tinsnips', 'remakes', hash, index + '.mp4')
}

// Copy only the requested clip. Recheck the copy because prepared media can
// be replaced in place between display and a later, possibly offline, tap.
export async function archiveClip(root: string, hash: string, paths = sources.get(hash)) {
  if (!paths || !/^[a-f0-9]{64}$/.test(hash)) return
  const folder = join(root, 'tinsnips', 'remakes', hash)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const files = paths.map(() => join(folder, randomUUID()))
  try {
    for (const [i, path] of paths.entries()) await copyFile(path, files[i]!)
    const parts = await Promise.all(files.map(hashFile))
    const actual = combinedHash(parts)
    if (actual !== hash) throw new Error('Clip changed')
    for (const [i, file] of files.entries()) await rename(file, archivePath(root, hash, i))
  } finally {
    await Promise.all(files.map(path => rm(path, { force: true })))
  }
}
