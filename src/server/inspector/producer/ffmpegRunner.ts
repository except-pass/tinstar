import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import type { FfmpegExecResult, FfmpegExecutor, LockMode, MemoryLimitWrapper } from './types'

export type { FfmpegExecResult, FfmpegExecutor }

export const MAX_OUTPUT_CLIP_DURATION_S = 60
export const MAX_CLIP_MEMORY_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB
export const MAX_CLIP_THREADS = 2
export const FLOCK_BUSY_EXIT_CODE = 75
export const DEFAULT_CLIP_JOB_TIMEOUT_MS = 55_000
export const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 30_000
export const DEFAULT_MACHINE_LOCK_PATH = join(tmpdir(), 'tinstar-tinsnips-clip-job.lock')

export class ClipJobBusyError extends Error {
  readonly code = 'CLIP_JOB_BUSY'
  constructor(message = 'Clip job busy: another clip job is already running.') {
    super(message)
    this.name = 'ClipJobBusyError'
  }
}

export class ClipResourceLimitError extends Error {
  readonly code = 'CLIP_LIMIT_UNAVAILABLE'
  constructor(message = 'Cannot enforce 2 GB memory limit or OS lock on clip job; refusing to cut.') {
    super(message)
    this.name = 'ClipResourceLimitError'
  }
}

export class ClipTimeoutError extends Error {
  readonly code = 'CLIP_JOB_TIMEOUT'
  constructor(message: string) {
    super(message)
    this.name = 'ClipTimeoutError'
  }
}

export function resolveFfmpegBinary(): string {
  if (typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0) {
    return ffmpegStatic
  }
  return 'ffmpeg'
}

export function ffmpegBinaryAvailable(binary = resolveFfmpegBinary()): boolean {
  if (binary.includes('/') || binary.includes('\\')) return existsSync(binary)
  return commandExists(binary)
}

function commandExists(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore', timeout: 2000 })
    return true
  } catch {
    return false
  }
}

export function defaultDetectFlock(): boolean {
  return commandExists('flock')
}

function systemdUserScopeAvailable(): boolean {
  if (!commandExists('systemd-run')) return false
  try {
    execFileSync(
      'systemd-run',
      ['--user', '--scope', '--quiet', '-p', 'MemoryMax=2G', 'true'],
      { stdio: 'ignore', timeout: 3000 },
    )
    return true
  } catch {
    return false
  }
}

/**
 * Detects an OS-level 2 GB memory limiter for the ffmpeg child process.
 * Prefers `prlimit --as=2147483648` and falls back to `systemd-run --user --scope`.
 * Returns null if no real memory limit can be enforced.
 */
export function defaultDetectMemoryLimiter(): MemoryLimitWrapper | null {
  if (commandExists('prlimit')) {
    return (binary, args) => ({
      command: 'prlimit',
      args: [`--as=${MAX_CLIP_MEMORY_BYTES}`, '--', binary, ...args],
      kind: 'prlimit',
    })
  }
  if (systemdUserScopeAvailable()) {
    return (binary, args) => ({
      command: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '--quiet',
        '-p',
        'MemoryMax=2G',
        '-p',
        'MemorySwapMax=0',
        '-p',
        'CPUQuota=200%',
        binary,
        ...args,
      ],
      kind: 'systemd-run',
    })
  }
  return null
}

/**
 * Speech models reserve more address space than they use, so `--as=2G` kills
 * them. Prefer a real-memory systemd scope and keep prlimit only as fallback.
 */
export function detectSpeechMemoryLimiter(): MemoryLimitWrapper | null {
  if (systemdUserScopeAvailable()) {
    return (binary, args) => ({
      command: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '--quiet',
        '-p',
        'MemoryMax=2G',
        '-p',
        'MemorySwapMax=0',
        '-p',
        'CPUQuota=200%',
        binary,
        ...args,
      ],
      kind: 'systemd-run',
    })
  }
  if (commandExists('prlimit')) {
    return (binary, args) => ({
      command: 'prlimit',
      args: [`--as=${MAX_CLIP_MEMORY_BYTES}`, '--', binary, ...args],
      kind: 'prlimit',
    })
  }
  return null
}

export interface MemoryLimitedExecutorConfig {
  detectLimiter?: () => MemoryLimitWrapper | null
  detectFlock?: () => boolean
  lockFilePath?: string
  lockMode?: LockMode
  lockWaitTimeoutMs?: number
  captureStdout?: boolean
  maxLogBytes?: number
}

export type MemoryLimitedCommandExecutor = (
  binary: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<FfmpegExecResult>

/**
 * Runs one machine-locked, memory-limited child process. Shared by ffmpeg clip
 * jobs and Inspector recording reads so the lock, 2 GB cap, and timeout stay
 * in one place.
 */
export function createMemoryLimitedCommandExecutor(
  config: MemoryLimitedExecutorConfig = {},
): MemoryLimitedCommandExecutor {
  const detectLimiter = config.detectLimiter ?? defaultDetectMemoryLimiter
  const detectFlock = config.detectFlock ?? defaultDetectFlock
  const lockPath = config.lockFilePath ?? DEFAULT_MACHINE_LOCK_PATH
  const lockMode = config.lockMode ?? 'wait'
  const waitMs = config.lockWaitTimeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS
  const captureStdout = config.captureStdout === true
  const maxLogBytes = config.maxLogBytes ?? 64 * 1024

  return (binary, args, execOptions) => {
    if (!detectFlock()) {
      return Promise.reject(
        new ClipResourceLimitError('No OS flock utility available; refusing to cut.'),
      )
    }
    const wrapper = detectLimiter()
    if (!wrapper) {
      return Promise.reject(
        new ClipResourceLimitError('Cannot enforce 2 GB memory limit on clip job; refusing to cut.'),
      )
    }

    mkdirSync(dirname(lockPath), { recursive: true })
    const wrapped = wrapper(binary, args)
    const waitSeconds = Math.max(0.1, Number((waitMs / 1000).toFixed(2)))
    const flockArgs = [
      '-E',
      String(FLOCK_BUSY_EXIT_CODE),
      ...(lockMode === 'fail_fast' ? ['-n'] : ['-w', String(waitSeconds)]),
      lockPath,
      wrapped.command,
      ...wrapped.args,
    ]
    const timeoutMs = execOptions?.timeoutMs ?? DEFAULT_CLIP_JOB_TIMEOUT_MS

    return new Promise((resolve) => {
      const child = spawn('flock', flockArgs, {
        detached: true,
        stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
      })

      let stderr = ''
      let stdout = ''
      let timedOut = false
      let settled = false

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < maxLogBytes) {
          stdout += chunk.toString('utf8')
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < maxLogBytes) {
          stderr += chunk.toString('utf8')
        }
      })

      const killWholeJob = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            try {
              child.kill('SIGKILL')
            } catch {
              // Ignore already-exited process
            }
          }
        }
      }

      const timer = setTimeout(() => {
        timedOut = true
        killWholeJob()
      }, timeoutMs)

      child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          exitCode: 1,
          stderr: `${stderr}\n${err.message}`.trim(),
          stdout,
          timedOut,
        })
      })

      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const busy = !timedOut && code === FLOCK_BUSY_EXIT_CODE
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stderr,
          stdout,
          timedOut,
          busy,
        })
      })
    })
  }
}

/**
 * Builds an ffmpeg executor guarded by an OS kernel lock (`flock -E 75`) and
 * a real 2 GB memory limit (`prlimit` or `systemd-run`). The lock lives as long
 * as the job process itself, is freed by the kernel on exit, and the lock file
 * is never deleted.
 */
export function createMemoryLimitedFfmpegExecutor(
  config: MemoryLimitedExecutorConfig = {},
): FfmpegExecutor {
  const run = createMemoryLimitedCommandExecutor(config)
  return (args, execOptions) => run(resolveFfmpegBinary(), args, execOptions)
}

export const defaultFfmpegExecutor: FfmpegExecutor = createMemoryLimitedFfmpegExecutor()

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

export function writeFileAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true })
  const tempPath = join(
    dirname(targetPath),
    `.tmp-${process.pid}-${randomUUID()}-${basename(targetPath)}`,
  )
  try {
    writeFileSync(tempPath, content, 'utf8')
    renameSync(tempPath, targetPath)
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath)
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

function makeTempOutputPath(finalPath: string): string {
  // Keep original extension at the end so ffmpeg muxer picks the right container.
  return join(
    dirname(finalPath),
    `.tmp-${process.pid}-${randomUUID()}-${basename(finalPath)}`,
  )
}

function cleanupFileQuietly(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {
    // Ignore cleanup errors
  }
}

export interface ClipJobRunOptions {
  ffmpegExec?: FfmpegExecutor
  detectMemoryLimiter?: () => MemoryLimitWrapper | null
  detectFlock?: () => boolean
  lockFilePath?: string
  lockMode?: LockMode
  lockWaitTimeoutMs?: number
  jobTimeoutMs?: number
}

async function runAtomicFfmpegOutputJob(params: {
  outputPath: string
  buildArgs: (tempPath: string) => string[]
  failureLabel: string
  options: ClipJobRunOptions
}): Promise<void> {
  mkdirSync(dirname(params.outputPath), { recursive: true })
  const tempPath = makeTempOutputPath(params.outputPath)

  const exec =
    params.options.ffmpegExec ??
    createMemoryLimitedFfmpegExecutor({
      detectLimiter: params.options.detectMemoryLimiter,
      detectFlock: params.options.detectFlock,
      lockFilePath: params.options.lockFilePath,
      lockMode: params.options.lockMode,
      lockWaitTimeoutMs: params.options.lockWaitTimeoutMs,
    })

  try {
    const res = await exec(params.buildArgs(tempPath), {
      timeoutMs: params.options.jobTimeoutMs ?? DEFAULT_CLIP_JOB_TIMEOUT_MS,
    })
    if (res.busy || res.exitCode === FLOCK_BUSY_EXIT_CODE) {
      throw new ClipJobBusyError(
        'busy: another clip job is currently running on this machine.',
      )
    }
    if (res.timedOut) {
      throw new ClipTimeoutError(`${params.failureLabel} timed out and was killed.`)
    }
    if (res.exitCode !== 0) {
      throw new Error(
        `${params.failureLabel} failed (exit ${res.exitCode}): ${res.stderr.slice(0, 400)}`,
      )
    }
    if (!existsSync(tempPath) || statSync(tempPath).size === 0) {
      throw new Error(`${params.failureLabel} produced no output file.`)
    }
    renameSync(tempPath, params.outputPath)
  } finally {
    cleanupFileQuietly(tempPath)
  }
}

export async function extractPosterFrame(
  params: {
    sourcePath: string
    timeS: number
    outputPath: string
  } & ClipJobRunOptions,
): Promise<void> {
  const safeTime = Math.max(0, params.timeS).toFixed(2)
  await runAtomicFfmpegOutputJob({
    outputPath: params.outputPath,
    failureLabel: 'Poster extraction',
    options: params,
    buildArgs: (tempPath) => [
      '-threads',
      String(MAX_CLIP_THREADS),
      '-ss',
      safeTime,
      '-i',
      params.sourcePath,
      '-threads',
      String(MAX_CLIP_THREADS),
      '-frames:v',
      '1',
      '-q:v',
      '2',
      '-y',
      tempPath,
    ],
  })
}

/**
 * Cuts a bounded clip (<= 60s) preserving original speech and delay timing.
 * Enforces 2-core threads, a real 2 GB memory limit, OS flock serialization,
 * timeout kill + partial cleanup, and atomic temp-name rename.
 */
export async function cutClipWithOriginalTiming(
  params: {
    sourcePath: string
    startS: number
    endS: number
    outputPath: string
    keepAudio?: boolean
  } & ClipJobRunOptions,
): Promise<void> {
  const durationS = params.endS - params.startS
  if (!Number.isFinite(durationS) || durationS <= 0) {
    throw new Error(`Invalid clip time range: ${params.startS}..${params.endS}`)
  }
  if (durationS > MAX_OUTPUT_CLIP_DURATION_S) {
    throw new Error(
      `Clip duration ${durationS.toFixed(2)}s exceeds ${MAX_OUTPUT_CLIP_DURATION_S}s cap.`,
    )
  }

  await runAtomicFfmpegOutputJob({
    outputPath: params.outputPath,
    failureLabel: 'Clip cut',
    options: params,
    buildArgs: (tempPath) => {
      const args = [
        '-threads',
        String(MAX_CLIP_THREADS),
        '-ss',
        Math.max(0, params.startS).toFixed(2),
        '-t',
        durationS.toFixed(2),
        '-i',
        params.sourcePath,
        '-threads',
        String(MAX_CLIP_THREADS),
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

      args.push('-y', tempPath)
      return args
    },
  })
}

export function writeSummaryPosterSvg(params: {
  outputPath: string
  cardKey: string
  title: string
  buildRevision: string
  note: string
}): void {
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
  writeFileAtomic(params.outputPath, svg)
}
