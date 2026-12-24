import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commandVoice } from '../voice'

let dir: string
let wav: string

/** A voice program that writes a tenth of a second for each letter it was given. */
const program = (after = '') => {
  const path = join(dir, 'say.mjs')
  writeFileSync(path, `import { readFileSync, writeFileSync } from 'node:fs'
const [tenths, out] = process.argv.slice(2)
if (!out.endsWith('.wav')) process.exit(1)
const data = Buffer.alloc(readFileSync(0, 'utf8').length * 1600 * Number(tenths))
const head = Buffer.alloc(44)
head.write('RIFF'); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16)
head.writeUInt32LE(16000, 28); head.write('data', 36); head.writeUInt32LE(data.length, 40)
writeFileSync(out, Buffer.concat([head, data]))
${after}`)
  return `${process.execPath} ${path} 1`
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tinsnips-voice-'))
  wav = join(dir, 'line.wav')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('voice command', () => {
  it('gives the text to the command and keeps the file it writes', async () => {
    vi.stubEnv('TINSNIPS_VOICE_COMMAND', program())
    expect(await commandVoice('ten signs.', wav)).toBeCloseTo(1, 5)
    expect(readdirSync(dir).sort()).toEqual(['line.wav', 'say.mjs'])
    vi.stubEnv('TINSNIPS_VOICE_COMMAND', '/missing/program')
    expect(await commandVoice('ten signs.', wav)).toBeCloseTo(1, 5)
  })

  it('stays silent without a command, and when the command fails', async () => {
    vi.stubEnv('TINSNIPS_VOICE_COMMAND', '')
    expect(await commandVoice('ten signs.', wav)).toBeNull()
    vi.stubEnv('TINSNIPS_VOICE_COMMAND', '/missing/program')
    expect(await commandVoice('ten signs.', wav)).toBeNull()
    vi.stubEnv('TINSNIPS_VOICE_COMMAND', program('process.exit(1)'))
    expect(await commandVoice('ten signs.', wav)).toBeNull()
    expect(readdirSync(dir)).toEqual(['say.mjs'])
  })
})
