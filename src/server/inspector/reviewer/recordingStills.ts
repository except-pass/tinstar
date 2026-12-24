import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  ClipJobBusyError,
  ClipResourceLimitError,
  DEFAULT_CLIP_JOB_TIMEOUT_MS,
  MAX_CLIP_THREADS,
  createMemoryLimitedCommandExecutor,
  detectSpeechMemoryLimiter,
  ffmpegBinaryAvailable,
  resolveFfmpegBinary,
  type ClipJobRunOptions,
  type FfmpegExecutor,
  type MemoryLimitedCommandExecutor,
} from '../producer/ffmpegRunner'

export const MAX_RECORDING_STILLS = 12
export const MAX_RECORDING_WIDTH = 1280
export const RECORDING_GAP_FILL_S = 8
export const SPEECH_JOB_TIMEOUT_MS = 90_000
export const INSPECTOR_SPEECH_COMMAND_ENV = 'INSPECTOR_SPEECH_COMMAND'
export const SILENCE_NOISE_DB = -38
export const SILENCE_MIN_S = 0.5
export const MAX_MEASURED_PAUSES = 40

export interface MeasuredPause {
  start: number
  end: number
  durationS: number
}

const SCENE_THRESHOLD = 0.3
const NEAR_IDENTICAL_SSIM = 0.98
const TIME_EPSILON_S = 0.05
const STILL_RETRY_EARLIER_S = [0, 0.5, 1, 2]

export interface RecordingStill {
  timeS: number
  path: string
  bytes: number
  mimeType: 'image/jpeg'
  width: number
  height: number
}

export interface SpeechLine {
  start: number
  end: number
  text: string
}

export interface RecordingReadOptions extends ClipJobRunOptions {
  ffmpegBinary?: string
  commandExec?: MemoryLimitedCommandExecutor
  speechCommand?: string | null
}

export class RecordingOpenError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecordingOpenError'
  }
}

export function formatRecordingTime(timeS: number): string {
  const total = Math.max(0, Math.floor(timeS + 1e-6))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function recordingStillEvidenceId(attachmentId: string, timeS: number): string {
  return `opened-rec-${attachmentId}-t${Math.max(0, Math.round(timeS * 1000))}`
}

export function recordingSpeechEvidenceId(attachmentId: string, startS: number, index = 0): string {
  return `opened-rec-${attachmentId}-s${Math.max(0, Math.round(startS * 1000))}-${index}`
}

export function recordingPauseEvidenceId(attachmentId: string): string {
  return `opened-rec-${attachmentId}-pauses`
}

export function recordingPictureLabel(filename: string, timeS: number): string {
  return `recording ${filename}, at ${formatRecordingTime(timeS)}`
}

function jpegSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++
      continue
    }
    const marker = bytes[offset + 1]!
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    const size = (bytes[offset + 2]! << 8) | bytes[offset + 3]!
    if (size < 2) return null
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
        width: (bytes[offset + 7]! << 8) | bytes[offset + 8]!,
      }
    }
    offset += 2 + size
  }
  return null
}

function parseDurationS(stderr: string): number | null {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  const total = hours * 3600 + minutes * 60 + seconds
  return Number.isFinite(total) && total > 0 ? total : null
}

function parseSceneTimes(stderr: string): number[] {
  const times: number[] = []
  const re = /pts_time:(\d+(?:\.\d+)?)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(stderr))) {
    const timeS = Number(match[1])
    if (Number.isFinite(timeS) && timeS >= 0) times.push(timeS)
  }
  return times
}

function parseSsim(text: string): number | null {
  const match = /All:(\d+(?:\.\d+)?)/.exec(text)
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

function uniqueSortedTimes(times: number[], durationS: number): number[] {
  const lastS = Math.max(0, durationS - TIME_EPSILON_S)
  const cleaned = times
    .map(timeS => Math.min(lastS, Math.max(0, timeS)))
    .filter(timeS => Number.isFinite(timeS))
    .sort((a, b) => a - b)
  const unique: number[] = []
  for (const timeS of cleaned) {
    if (unique.length === 0 || timeS - unique[unique.length - 1]! > TIME_EPSILON_S) {
      unique.push(timeS)
    }
  }
  return unique
}

export function chooseRecordingTimes(params: {
  durationS: number
  sceneTimes: number[]
  maxPictures: number
}): number[] {
  const durationS = Math.max(TIME_EPSILON_S, params.durationS)
  const lastS = Math.max(0, durationS - TIME_EPSILON_S)
  const firstS = 0
  const sceneTimes = uniqueSortedTimes(params.sceneTimes, durationS)
    .filter(timeS => timeS > TIME_EPSILON_S && timeS < lastS - TIME_EPSILON_S)

  const cap = Math.max(1, Math.min(MAX_RECORDING_STILLS, params.maxPictures))
  if (cap === 1) {
    return uniqueSortedTimes([firstS], durationS)
  }
  const kept = uniqueSortedTimes([firstS, lastS], durationS)

  const scenesBetween = (start: number, end: number): number[] =>
    sceneTimes.filter(timeS => timeS > start + TIME_EPSILON_S && timeS < end - TIME_EPSILON_S)

  const gapNeedsPicture = (start: number, end: number): boolean => {
    const gap = end - start
    return gap > RECORDING_GAP_FILL_S + TIME_EPSILON_S || scenesBetween(start, end).length > 0
  }

  while (kept.length < cap) {
    let gapIndex = -1
    let bestGap = -1
    for (let i = 0; i < kept.length - 1; i++) {
      const start = kept[i]!
      const end = kept[i + 1]!
      const gap = end - start
      if (!gapNeedsPicture(start, end)) continue
      if (gap > bestGap) {
        bestGap = gap
        gapIndex = i
      }
    }
    if (gapIndex < 0) break
    const start = kept[gapIndex]!
    const end = kept[gapIndex + 1]!
    const scenesInGap = scenesBetween(start, end)
    const midpoint = (start + end) / 2
    const nearestScene = scenesInGap.length > 0
      ? scenesInGap.reduce((best, timeS) => Math.abs(timeS - midpoint) < Math.abs(best - midpoint) ? timeS : best)
      : null
    const pick = nearestScene ?? midpoint
    if (pick - start <= TIME_EPSILON_S || end - pick <= TIME_EPSILON_S) break
    kept.push(pick)
    kept.sort((a, b) => a - b)
  }

  return uniqueSortedTimes(kept, durationS)
}

function jobFailureReason(kind: string, result: { busy?: boolean; timedOut?: boolean; exitCode: number; stderr: string }): string {
  if (result.busy) return 'busy lock: another media job is already running on this machine'
  if (result.timedOut) return `${kind} timed out`
  const detail = result.stderr.trim().split('\n').filter(Boolean).slice(-2).join(' ')
  return detail ? `${kind} failed: ${detail.slice(0, 240)}` : `${kind} failed`
}

async function runFfmpeg(
  exec: FfmpegExecutor,
  args: string[],
  timeoutMs = DEFAULT_CLIP_JOB_TIMEOUT_MS,
  allowNonZero = false,
): Promise<{ stderr: string; stdout: string; exitCode: number }> {
  const result = await exec(args, { timeoutMs })
  if (result.busy || result.exitCode === 75) {
    throw new ClipJobBusyError('busy: another media job is currently running on this machine.')
  }
  if (result.timedOut) {
    throw new RecordingOpenError('ffmpeg timed out')
  }
  if (result.exitCode !== 0 && !allowNonZero) {
    throw new RecordingOpenError(jobFailureReason('ffmpeg', result))
  }
  return { stderr: result.stderr, stdout: result.stdout ?? '', exitCode: result.exitCode }
}

function resolveExec(options: RecordingReadOptions): FfmpegExecutor {
  if (options.ffmpegExec) return options.ffmpegExec
  const binary = options.ffmpegBinary ?? resolveFfmpegBinary()
  const run = createMemoryLimitedCommandExecutor({
    detectLimiter: options.detectMemoryLimiter,
    detectFlock: options.detectFlock,
    lockFilePath: options.lockFilePath,
    lockMode: options.lockMode,
    lockWaitTimeoutMs: options.lockWaitTimeoutMs,
    maxLogBytes: 256 * 1024,
  })
  return (args, execOptions) => run(binary, args, execOptions)
}

export async function extractRecordingStills(
  params: {
    recordingPath: string
    outputDir: string
    maxPictures?: number
  } & RecordingReadOptions,
): Promise<RecordingStill[]> {
  const binary = params.ffmpegBinary ?? resolveFfmpegBinary()
  if (!params.ffmpegExec && !ffmpegBinaryAvailable(binary)) {
    throw new RecordingOpenError('ffmpeg is not available')
  }
  if (!existsSync(params.recordingPath) || statSync(params.recordingPath).size === 0) {
    throw new RecordingOpenError('recording file is missing or empty')
  }

  mkdirSync(params.outputDir, { recursive: true })
  const exec = resolveExec(params)
  const maxPictures = Math.max(1, Math.min(MAX_RECORDING_STILLS, params.maxPictures ?? MAX_RECORDING_STILLS))

  let probe
  try {
    probe = await runFfmpeg(exec, [
      '-hide_banner',
      '-threads', String(MAX_CLIP_THREADS),
      '-i', params.recordingPath,
    ], DEFAULT_CLIP_JOB_TIMEOUT_MS, true)
  } catch (error) {
    if (error instanceof ClipJobBusyError || error instanceof ClipResourceLimitError) throw error
    throw new RecordingOpenError(
      error instanceof Error ? error.message : 'recording could not be read',
    )
  }

  const durationS = parseDurationS(probe.stderr)
  if (durationS === null) {
    throw new RecordingOpenError('recording has no readable video duration')
  }

  let sceneTimes: number[] = []
  try {
    const scene = await runFfmpeg(exec, [
      '-hide_banner',
      '-threads', String(MAX_CLIP_THREADS),
      '-i', params.recordingPath,
      '-an',
      '-vf', `select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
      '-vsync', 'vfr',
      '-f', 'null',
      '-',
    ])
    sceneTimes = parseSceneTimes(scene.stderr)
  } catch (error) {
    if (error instanceof ClipJobBusyError || error instanceof ClipResourceLimitError) throw error
    sceneTimes = []
  }

  const times = chooseRecordingTimes({ durationS, sceneTimes, maxPictures })
  const extracted: RecordingStill[] = []
  for (const [index, timeS] of times.entries()) {
    const outputPath = join(params.outputDir, `still-${String(index + 1).padStart(2, '0')}.jpg`)
    let taken: RecordingStill | null = null
    for (const earlierS of STILL_RETRY_EARLIER_S) {
      const tryTimeS = Math.max(0, timeS - earlierS)
      try {
        await runFfmpeg(exec, [
          '-hide_banner',
          '-threads', String(MAX_CLIP_THREADS),
          '-ss', tryTimeS.toFixed(3),
          '-i', params.recordingPath,
          '-threads', String(MAX_CLIP_THREADS),
          '-frames:v', '1',
          '-vf', `scale='min(${MAX_RECORDING_WIDTH},iw)':-2`,
          '-q:v', '2',
          '-y', outputPath,
        ])
      } catch (error) {
        if (error instanceof ClipJobBusyError || error instanceof ClipResourceLimitError) throw error
        continue
      }
      if (!existsSync(outputPath) || statSync(outputPath).size === 0) continue
      const bytes = readFileSync(outputPath)
      const size = jpegSize(bytes)
      taken = {
        timeS: tryTimeS,
        path: outputPath,
        bytes: bytes.byteLength,
        mimeType: 'image/jpeg',
        width: size?.width ?? 0,
        height: size?.height ?? 0,
      }
      break
    }
    if (taken) extracted.push(taken)
  }

  if (extracted.length === 0) {
    throw new RecordingOpenError('recording produced no pictures')
  }

  const kept: RecordingStill[] = [extracted[0]!]
  for (let i = 1; i < extracted.length; i++) {
    const previous = kept[kept.length - 1]!
    const current = extracted[i]!
    let identical = false
    try {
      const compared = await runFfmpeg(exec, [
        '-hide_banner',
        '-i', previous.path,
        '-i', current.path,
        '-lavfi', 'ssim',
        '-f', 'null',
        '-',
      ])
      const score = parseSsim(`${compared.stderr}\n${compared.stdout}`)
      identical = score !== null && score >= NEAR_IDENTICAL_SSIM
    } catch (error) {
      if (error instanceof ClipJobBusyError || error instanceof ClipResourceLimitError) throw error
      identical = false
    }
    const isLast = i === extracted.length - 1
    if (!identical || isLast) kept.push(current)
  }
  return kept
}

function parseSpeechJson(raw: string): SpeechLine[] | null {
  const trimmed = raw.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed)) return null
    const lines: SpeechLine[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') return null
      const start = (item as { start?: unknown }).start
      const end = (item as { end?: unknown }).end
      const text = (item as { text?: unknown }).text
      if (typeof text !== 'string') return null
      if (typeof start !== 'number' || typeof end !== 'number') continue
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0 || end < start) continue
      const clean = text.trim()
      if (!clean) continue
      lines.push({ start, end, text: clean })
    }
    return lines
  } catch {
    return null
  }
}

function splitSpeechCommand(command: string): { binary: string; args: string[] } {
  const parts = command.trim().split(/\s+/).filter(Boolean)
  return { binary: parts[0] ?? '', args: parts.slice(1) }
}

export async function transcribeRecordingSpeech(
  params: {
    recordingPath: string
  } & RecordingReadOptions,
): Promise<{ lines: SpeechLine[]; notice: string | null }> {
  const configured = params.speechCommand === undefined
    ? (process.env[INSPECTOR_SPEECH_COMMAND_ENV] ?? '')
    : (params.speechCommand ?? '')
  if (!configured.trim()) {
    return { lines: [], notice: 'the words were not written down' }
  }

  const { binary, args } = splitSpeechCommand(configured)
  if (!binary) {
    return { lines: [], notice: 'the words were not written down' }
  }

  const run = params.commandExec ?? createMemoryLimitedCommandExecutor({
    detectLimiter: params.detectMemoryLimiter ?? detectSpeechMemoryLimiter,
    detectFlock: params.detectFlock,
    lockFilePath: params.lockFilePath,
    lockMode: params.lockMode,
    lockWaitTimeoutMs: params.lockWaitTimeoutMs,
    captureStdout: true,
    maxLogBytes: 1024 * 1024,
  })

  const failedNotice = (reason: string) => {
    const short = reason.trim().split('\n').map(line => line.trim()).filter(Boolean).slice(-2).join(' ').slice(0, 160)
    return short ? `the words were not written down: ${short}` : 'the words were not written down'
  }

  try {
    const result = await run(binary, [...args, params.recordingPath], { timeoutMs: SPEECH_JOB_TIMEOUT_MS })
    if (result.busy) return { lines: [], notice: failedNotice('busy lock') }
    if (result.timedOut) return { lines: [], notice: failedNotice('speech command timed out') }
    if (result.exitCode !== 0) {
      return { lines: [], notice: failedNotice(result.stderr || `speech command exited ${result.exitCode}`) }
    }
    const lines = parseSpeechJson(result.stdout ?? '')
    if (!lines) return { lines: [], notice: failedNotice('speech command did not print the expected JSON') }
    if (lines.length === 0) return { lines: [], notice: failedNotice('speech command printed no words') }
    return { lines, notice: null }
  } catch (error) {
    return { lines: [], notice: failedNotice(error instanceof Error ? error.message : String(error)) }
  }
}

function parseSilencePauses(stderr: string): { pauses: MeasuredPause[]; incomplete: boolean; completed: boolean } {
  const pauses: MeasuredPause[] = []
  let pendingStart: number | null = null
  for (const line of stderr.split('\n')) {
    if (!/\[silencedetect\b/i.test(line)) continue
    const startMatch = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (startMatch) {
      pendingStart = Number(startMatch[1])
      continue
    }
    const endMatch = /silence_end:\s*(-?\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(\d+(?:\.\d+)?)/.exec(line)
    if (endMatch) {
      const end = Number(endMatch[1])
      const durationS = Number(endMatch[2])
      if (pendingStart === null) {
        return { pauses, incomplete: true, completed: false }
      }
      const start = pendingStart
      if (Number.isFinite(start) && Number.isFinite(end) && durationS >= SILENCE_MIN_S) {
        pauses.push({ start: Math.max(0, start), end, durationS })
      }
      pendingStart = null
    }
  }
  const completed = /time=\d{2}:\d{2}:\d{2}(?:\.\d+)?/.test(stderr)
  return { pauses, incomplete: pendingStart !== null || !completed, completed }
}

export function formatMeasuredPausesLine(pauses: MeasuredPause[], failureReason?: string | null): string {
  if (failureReason) return `Measured pauses in the sound: not measured (${failureReason})`
  if (pauses.length === 0) return 'Measured pauses in the sound: none of 0.5 s or longer'
  const kept = [...pauses]
    .sort((a, b) => b.durationS - a.durationS || a.start - b.start)
    .slice(0, MAX_MEASURED_PAUSES)
    .sort((a, b) => a.start - b.start)
  const parts = kept.map(pause =>
    `${formatRecordingTime(pause.start)} to ${formatRecordingTime(pause.end)} (${pause.durationS.toFixed(1)} s)`,
  )
  return `Measured pauses in the sound: ${parts.join(', ')}`
}

export async function measureRecordingPauses(
  params: {
    recordingPath: string
  } & RecordingReadOptions,
): Promise<{ pauses: MeasuredPause[]; line: string }> {
  const binary = params.ffmpegBinary ?? resolveFfmpegBinary()
  if (!params.ffmpegExec && !ffmpegBinaryAvailable(binary)) {
    return { pauses: [], line: formatMeasuredPausesLine([], 'ffmpeg is not available') }
  }
  try {
    const exec = resolveExec(params)
    const probe = await runFfmpeg(exec, [
      '-hide_banner',
      '-threads', String(MAX_CLIP_THREADS),
      '-i', params.recordingPath,
    ], DEFAULT_CLIP_JOB_TIMEOUT_MS, true)
    if (!/Audio:/i.test(probe.stderr)) {
      return { pauses: [], line: formatMeasuredPausesLine([], 'recording has no sound track') }
    }
    const detected = await runFfmpeg(exec, [
      '-hide_banner',
      '-threads', String(MAX_CLIP_THREADS),
      '-i', params.recordingPath,
      '-af', `silencedetect=noise=${SILENCE_NOISE_DB}dB:d=${SILENCE_MIN_S}`,
      '-f', 'null',
      '-',
    ])
    const parsed = parseSilencePauses(detected.stderr)
    if (!detected.stderr.trim() || parsed.incomplete || !parsed.completed || detected.stderr.length >= 256 * 1024) {
      return { pauses: [], line: formatMeasuredPausesLine([], 'pause measurement log is incomplete') }
    }
    return { pauses: parsed.pauses, line: formatMeasuredPausesLine(parsed.pauses) }
  } catch (error) {
    const reason = recordingOpenFailureReason(error).slice(0, 160)
    return { pauses: [], line: formatMeasuredPausesLine([], reason) }
  }
}

export function recordingOpenFailureReason(error: unknown): string {
  if (error instanceof ClipJobBusyError) {
    return 'busy lock: another media job is already running on this machine'
  }
  if (error instanceof ClipResourceLimitError) {
    return error.message
  }
  if (error instanceof RecordingOpenError) return error.message
  return error instanceof Error ? error.message : 'recording could not be opened'
}

export const RECORDING_JUDGE_INSTRUCTIONS = [
  'These pictures come from attached recordings, in time order.',
  'Each picture is named recording <file name>, at m:ss.',
  'Text on the screen counts as seen, including a spoken conversation that the page shows as text.',
  'Spoken words, when present, were written down by a program; small mistakes are possible.',
  'Words written down with their times, together with measured pauses, are proof for: what was said, in which order, whether an answer was completed, cut off, repeated or restarted, and whether there was a gap.',
  'A real gap or a repeated opening in the words must count against a claim that the answer was not cut off or not restarted.',
  'Only tone, voice quality and loudness are not judged. Ask for a person only for those, or when words and pauses contradict the claim.',
  'Movement between two pictures was not seen. If the question is about smooth movement, say exactly what a person has to watch, and at which second.',
  'An opened recording picture proves only what it directly shows at that second. Name the recording and the second as proof.',
].join('\n')

export function buildRecordingJudgeNotes(params: {
  pictures: Array<{ filename: string; timeS: number }>
  speech: Array<{ filename: string; lines: SpeechLine[]; notice: string | null }>
  pauses?: Array<{ filename: string; line: string }>
  unopened: Array<{ filename: string; reason: string }>
}): string {
  const lines: string[] = []
  if (params.pictures.length > 0) {
    lines.push('Opened recording pictures:')
    for (const picture of params.pictures) {
      lines.push(`- ${recordingPictureLabel(picture.filename, picture.timeS)}`)
    }
  }
  if (params.speech.length === 0) {
    lines.push('the words were not written down')
  }
  for (const item of params.speech) {
    if (item.notice) {
      lines.push(`Recording ${item.filename}: ${item.notice}.`)
      continue
    }
    lines.push(`Recording ${item.filename} spoken words (written down by a program, small mistakes possible):`)
    for (const line of item.lines) {
      lines.push(`- ${formatRecordingTime(line.start)}-${formatRecordingTime(line.end)}: ${line.text}`)
    }
  }
  for (const item of params.pauses ?? []) {
    lines.push(`Recording ${item.filename}: ${item.line}`)
  }
  for (const item of params.unopened) {
    lines.push(`Recording ${item.filename} was not opened: ${item.reason}`)
  }
  return lines.join('\n')
}
