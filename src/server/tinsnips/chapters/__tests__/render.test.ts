import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { probeRecording, resolveFfmpegBinary } from '../../../inspector/producer'
import { labelStrip } from '../../../inspector/producer/narratedClip'
import { ChapterService } from '../service'
import { wavSeconds, type Speak } from '../voice'
import { demoContext, demoMedia, demoPacket } from './demo'

let dir: string
const ffmpeg = (...args: string[]) => {
  const result = spawnSync(resolveFfmpegBinary(), ['-hide_banner', '-y', ...args], { encoding: 'utf8', timeout: 30_000 })
  if (result.status !== 0) throw new Error(result.stderr.slice(-600))
  return result.stderr
}
/** Loudest moment between two clip times inside one frequency band. */
const peak = (path: string, from: number, to: number, filter: string) =>
  Number(/max_volume: (-?[\d.]+) dB/.exec(ffmpeg('-ss', String(from), '-t', String(to - from), '-i', path, '-vn', '-af', `${filter},volumedetect`, '-f', 'null', '-'))![1])

/** A 3 kHz tone in place of a voice. The recording holds only 200 Hz, so the two can be told apart. */
const tone: Speak = async (_text, path) => {
  const rate = 16_000
  const samples = Buffer.alloc(rate * 2 * 2)
  for (let i = 0; i < rate * 2; i++) samples.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * 3000 * i) / rate)), i * 2)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(36 + samples.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(samples.length, 40)
  writeFileSync(path, Buffer.concat([head, samples]))
  return wavSeconds(path)
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tinsnips-render-'))
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=10:d=30', '-f', 'lavfi', '-i', 'sine=f=200:d=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', join(dir, 'lamp.mp4'))
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=180x320:d=1', '-frames:v', '1', join(dir, 'step.png'))
}, 60_000)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('real clips from generated media', () => {
  const service = () => new ChapterService({ dir: join(dir, 'out'), speak: tone, clipJobs: { lockFilePath: join(dir, 'job.lock') } })
  const fetchMedia = async (media: { filename: string }) => ({ ok: true as const, path: join(dir, media.filename) })

  it('plays the original without narration and at its own level, and narrates around it', async () => {
    const made = service()
    const [chapter] = (await made.make(demoContext(), fetchMedia)).chapters
    expect(chapter).toMatchObject({ current: true, fallback_text: null })
    const clip = made.clipPath('DEMO-1', chapter!.media_id!)!
    const probe = await probeRecording(clip, { lockFilePath: join(dir, 'job.lock') })
    expect(probe).toMatchObject({ width: 320, height: 180 + labelStrip(320), has_audio: true })
    expect(Math.abs(probe.duration_s - chapter!.duration_s)).toBeLessThan(0.1)

    const { start_s, end_s } = chapter!.silent_stretches[0]!
    // The label stands above the picture, so its corner is still the original.
    const strip = labelStrip(320)
    const alike = (at: number, original: number) => Number(/All:([\d.]+)/.exec(ffmpeg('-ss', String(at), '-i', clip,
      '-ss', String(original), '-i', join(dir, 'lamp.mp4'), '-filter_complex', `[0:v]crop=96:24:0:${strip}[a];[1:v]fps=30,crop=96:24:0:0[b];[a][b]ssim`, '-frames:v', '1', '-f', 'null', '-'))![1])
    expect(alike(0.5, chapter!.original_start_s!)).toBeGreaterThan(0.9)

    const voiceBand = 'highpass=f=2000,highpass=f=2000'
    const originalBand = 'lowpass=f=600,lowpass=f=600'
    expect(peak(clip, start_s + 0.05, end_s - 0.05, voiceBand)).toBeLessThan(-50)
    expect(peak(clip, 0.5, 2, voiceBand)).toBeGreaterThan(-20)
    expect(peak(clip, end_s + 0.6, end_s + 2, voiceBand)).toBeGreaterThan(-20)
    // Measured in the pauses, because a trace of the voice tone also passes the low filter.
    expect(peak(clip, 0, 0.35, originalBand)).toBeLessThan(-60)
    expect(peak(clip, start_s - 0.35, start_s - 0.05, originalBand)).toBeLessThan(-60)
    expect(peak(clip, end_s + 0.05, end_s + 0.35, originalBand)).toBeLessThan(-60)
    const own = peak(join(dir, 'lamp.mp4'), 5, 20, originalBand)
    expect(Math.abs(peak(clip, start_s + 0.5, end_s - 0.5, originalBand) - own)).toBeLessThan(1)
  }, 60_000)

  it('makes a narrated sequence from pictures', async () => {
    const made = service()
    const [chapter] = (await made.make({ packet: demoPacket({ card_key: 'DEMO-2' }), media: [demoMedia('1', 'step.png', { card_key: 'DEMO-2' })] }, fetchMedia)).chapters
    expect(chapter).toMatchObject({ current: true, fallback_text: null })
    expect(await probeRecording(made.clipPath('DEMO-2', chapter!.media_id!)!, { lockFilePath: join(dir, 'job.lock') })).toMatchObject({ width: 720, height: 1280 + labelStrip(720) })
  }, 60_000)
})
