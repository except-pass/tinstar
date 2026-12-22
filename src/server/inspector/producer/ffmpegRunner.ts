import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import type { FfmpegExecutor } from './types'

export const MAX_OUTPUT_CLIP_DURATION_S = 60

export function resolveFfmpegBinary(): string {
  if (typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0) {
    return ffmpegStatic
  }
  return 'ffmpeg'
}

export const defaultFfmpegExecutor: FfmpegExecutor = (args) =>
  new Promise((resolve) => {
    const bin = resolveFfmpegBinary()
    execFile(bin, args, { timeout: 55_000, maxBuffer: 4 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) {
        resolve({
          exitCode: typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code || 1)
            : 1,
          stderr: stderr || error.message,
        })
        return
      }
      resolve({ exitCode: 0, stderr: stderr ?? '' })
    })
  })

/**
 * Checks whether a local video container can be played directly by browsers
 * using a media time range without cutting a new file.
 */
export function isDirectlyRangePlayable(pathOrUrl: string | null | undefined): boolean {
  if (!pathOrUrl) return false
  const clean = pathOrUrl.split('?')[0]?.split('#')[0] ?? ''
  const ext = extname(clean).toLowerCase()
  return ext === '.mp4' || ext === '.webm'
}

export async function extractPosterFrame(params: {
  sourcePath: string
  timeS: number
  outputPath: string
  ffmpegExec?: FfmpegExecutor
}): Promise<void> {
  mkdirSync(dirname(params.outputPath), { recursive: true })
  const exec = params.ffmpegExec ?? defaultFfmpegExecutor
  const safeTime = Math.max(0, params.timeS).toFixed(2)
  const res = await exec([
    '-ss',
    safeTime,
    '-i',
    params.sourcePath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    '-y',
    params.outputPath,
  ])
  if (res.exitCode !== 0) {
    throw new Error(`Poster extraction failed (exit ${res.exitCode}): ${res.stderr.slice(0, 400)}`)
  }
}

/**
 * Cuts a bounded clip (<= 60s) preserving original speech and delay timing.
 * Invoked only when playing the original file with a time range is insufficient.
 */
export async function cutClipWithOriginalTiming(params: {
  sourcePath: string
  startS: number
  endS: number
  outputPath: string
  keepAudio?: boolean
  ffmpegExec?: FfmpegExecutor
}): Promise<void> {
  const durationS = params.endS - params.startS
  if (!Number.isFinite(durationS) || durationS <= 0) {
    throw new Error(`Invalid clip time range: ${params.startS}..${params.endS}`)
  }
  if (durationS > MAX_OUTPUT_CLIP_DURATION_S) {
    throw new Error(
      `Clip duration ${durationS.toFixed(2)}s exceeds ${MAX_OUTPUT_CLIP_DURATION_S}s cap.`,
    )
  }

  mkdirSync(dirname(params.outputPath), { recursive: true })
  const exec = params.ffmpegExec ?? defaultFfmpegExecutor
  const args = [
    '-ss',
    Math.max(0, params.startS).toFixed(2),
    '-t',
    durationS.toFixed(2),
    '-i',
    params.sourcePath,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '24',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
  ]

  if (params.keepAudio === false) {
    args.push('-an')
  } else {
    args.push('-c:a', 'aac', '-b:a', '128k')
  }

  args.push('-y', params.outputPath)
  const res = await exec(args)
  if (res.exitCode !== 0) {
    throw new Error(`Clip cut failed (exit ${res.exitCode}): ${res.stderr.slice(0, 400)}`)
  }
}

export function writeSummaryPosterSvg(params: {
  outputPath: string
  cardKey: string
  title: string
  buildRevision: string
  note: string
}): void {
  mkdirSync(dirname(params.outputPath), { recursive: true })
  const esc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="405" viewBox="0 0 720 405">
  <rect width="720" height="405" fill="#090f15"/>
  <rect x="24" y="24" width="672" height="357" rx="16" fill="#101a23" stroke="#293844"/>
  <text x="48" y="72" fill="#61e3db" font-family="monospace" font-size="22" font-weight="bold">${esc(params.cardKey)} · Build ${esc(params.buildRevision)}</text>
  <text x="48" y="128" fill="#f3f7fb" font-family="sans-serif" font-size="26" font-weight="bold">${esc(params.title.slice(0, 56))}</text>
  <text x="48" y="186" fill="#ffcd85" font-family="sans-serif" font-size="18">${esc(params.note.slice(0, 82))}</text>
</svg>\n`
  writeFileSync(params.outputPath, svg, 'utf8')
}
