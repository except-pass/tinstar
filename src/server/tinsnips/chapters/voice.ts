import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'

const VOICE_TIMEOUT_MS = 15_000

/**
 * Writes the spoken text to a WAV file and returns its length in seconds, or
 * null when no voice is available. Replace this one function to change the voice.
 */
export type Speak = (text: string, wavPath: string) => Promise<number | null>

export function wavSeconds(path: string): number | null {
  const bytes = readFileSync(path)
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF') return null
  const rate = bytes.readUInt32LE(28)
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4)
    if (bytes.toString('latin1', at, at + 4) === 'data') {
      const length = Math.min(size, bytes.length - at - 8)
      return rate && length ? length / rate : null
    }
    at += 8 + size + (size % 2)
  }
  return null
}

export const espeakVoice: Speak = async (text, wavPath) => {
  if (existsSync(wavPath)) return wavSeconds(wavPath)
  const partial = `${wavPath}.${process.pid}.part`
  const done = await new Promise<boolean>(resolve => {
    const child = spawn('espeak-ng', ['-v', 'en-us', '-s', '165', '--stdin', '-w', partial], { stdio: ['pipe', 'ignore', 'ignore'], timeout: VOICE_TIMEOUT_MS })
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
  if (!done || !existsSync(partial)) {
    rmSync(partial, { force: true })
    return null
  }
  renameSync(partial, wavPath)
  return wavSeconds(wavPath)
}
