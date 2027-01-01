import type { IncomingMessage } from 'node:http'

const MAX_BODY_BYTES = 1_000_000  // 1 MB
const READ_TIMEOUT_MS = 5_000

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    const timer = setTimeout(() => {
      try { req.destroy() } catch { /* ignore */ }
      reject(new Error('body read timeout'))
    }, READ_TIMEOUT_MS)
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        clearTimeout(timer)
        try { req.destroy() } catch { /* ignore */ }
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', e => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

/** What a refused request may still send. Past either limit the answer goes out and the connection closes. */
export const DISCARD_LIMITS = { bytes: 32 * 1024 * 1024, ms: 10_000 }

/**
 * Reads the rest of a request and throws it away, so that the sender is done before the answer goes out.
 * Node closes the connection when an answer ends first, and a sender that is still writing then sees only a broken connection.
 */
export function discardBody(req: IncomingMessage, limits = DISCARD_LIMITS): Promise<void> {
  return new Promise(resolve => {
    if (req.readableEnded || req.destroyed) { resolve(); return }
    let left = limits.bytes
    const done = () => {
      clearTimeout(timer)
      req.off('data', count).off('end', done).off('close', done).off('error', done)
      resolve()
    }
    const count = (chunk: Buffer) => { if ((left -= chunk.length) < 0) done() }
    const timer = setTimeout(done, limits.ms)
    req.on('data', count).on('end', done).on('close', done).on('error', done)
    // Unpiping leaves the request paused, and a new listener does not start it again.
    req.resume()
  })
}
