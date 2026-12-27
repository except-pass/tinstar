import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'

const VOICE_TIMEOUT_MS = 90_000

/** Writes the spoken text to a WAV file and returns its length in seconds, or null when no voice is available. */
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

/** The program that speaks, with its arguments, for example `python3 /opt/voice/say.py`. Not set means no voice. */
export const voiceCommand = () => process.env.TINSNIPS_VOICE_COMMAND?.trim() ?? ''

let warnedMissingVoice = false

/** Runs the voice command with the text on stdin and the WAV path as its last argument. */
export const commandVoice: Speak = async (text, wavPath) => {
  const [program, ...args] = voiceCommand().split(/\s+/)
  if (!program) {
    if (!warnedMissingVoice) {
      warnedMissingVoice = true
      console.warn('[tinsnips] Voice command is not configured; cannot render narrated clips.')
    }
    return null
  }
  if (existsSync(wavPath)) return wavSeconds(wavPath)
  // Voice programs choose the format by the ending of the name, so it stays .wav.
  const partial = `${wavPath}.${process.pid}.part.wav`
  const done = await new Promise<boolean>(resolve => {
    const child = spawn(program, [...args, partial], { stdio: ['pipe', 'ignore', 'ignore'], timeout: VOICE_TIMEOUT_MS, killSignal: 'SIGKILL' })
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
