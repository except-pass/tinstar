import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import type { FfmpegExecutor, LockMode, MemoryLimitWrapper } from './types'

export const MAX_OUTPUT_CLIP_DURATION_S = 60
export const MAX_CLIP_MEMORY_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB
export const MAX_CLIP_THREADS = 2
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
  constructor(message = 'Cannot enforce 2 GB memory limit on clip job; refusing to cut.') {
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

function commandExists(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore', timeout: 2000 })
    return true
  } catch {
    return false
  }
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
 * Prefers `prlimit --as=2147483648` (works in containers and without user dbus)
 * and falls back to `systemd-run --user --scope` when available.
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

// In-process queue so concurrent async calls within the same Node process
// never bypass the PID-based lock file.
const inProcessMutexChain = new Map<string, Promise<void>>()

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function tryAcquireLockFileOnce(lockPath: string, token: string): boolean {
  try {
    const fd = openSync(
      lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    )
    try {
      writeFileSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          token,
          acquired_at: new Date().toISOString(),
        }),
        'utf8',
      )
    } finally {
      closeSync(fd)
    }
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    throw err
  }
}

function tryAcquireLockFile(lockPath: string, token: string): boolean {
  mkdirSync(dirname(lockPath), { recursive: true })
  if (tryAcquireLockFileOnce(lockPath, token)) return true

  // Check if the lock holder PID is dead (stale lock recovery)
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }
    if (typeof raw.pid === 'number' && !isPidAlive(raw.pid)) {
      try {
        unlinkSync(lockPath)
      } catch {
        // Another waiter may have removed it first
      }
      return tryAcquireLockFileOnce(lockPath, token)
    }
  } catch {
    // Unreadable or disappearing lock file: let caller retry
  }
  return false
}

function releaseLockFile(lockPath: string, token: string): void {
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string }
    if (raw.token === token) {
      unlinkSync(lockPath)
    }
  } catch {
    // Already removed or unreadable
  }
}

/**
 * Runs `fn` under a machine-wide clip-job lock (plus an in-process queue) so
 * only one clip job runs at a time across all processes on the machine.
 */
export async function withMachineClipLock<T>(
  options: {
    lockFilePath?: string
    lockMode?: LockMode
    lockWaitTimeoutMs?: number
  },
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = options.lockFilePath ?? DEFAULT_MACHINE_LOCK_PATH
  const mode = options.lockMode ?? 'wait'
  const waitTimeoutMs = options.lockWaitTimeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS
  const token = randomUUID()

  const runWithFileLock = async (): Promise<T> => {
    const deadline = Date.now() + waitTimeoutMs
    while (!tryAcquireLockFile(lockPath, token)) {
      if (mode === 'fail_fast') {
        throw new ClipJobBusyError(
          'busy: another clip job is currently running on this machine.',
        )
      }
      if (Date.now() >= deadline) {
        throw new ClipJobBusyError(
          `busy: timed out after ${waitTimeoutMs}ms waiting for active clip job.`,
        )
      }
      await new Promise((r) => setTimeout(r, 40))
    }

    try {
      return await fn()
    } finally {
      releaseLockFile(lockPath, token)
    }
  }

  if (mode === 'fail_fast' && inProcessMutexChain.has(lockPath)) {
    throw new ClipJobBusyError(
      'busy: another clip job is currently running in this process.',
    )
  }

  const prev = inProcessMutexChain.get(lockPath) ?? Promise.resolve()
  let releaseInProcess!: () => void
  const mine = new Promise<void>((resolve) => {
    releaseInProcess = resolve
  })
  const tail = prev.then(() => mine)
  inProcessMutexChain.set(lockPath, tail)

  try {
    await prev
    return await runWithFileLock()
  } finally {
    releaseInProcess()
    if (inProcessMutexChain.get(lockPath) === tail) {
      inProcessMutexChain.delete(lockPath)
    }
  }
}

export function createMemoryLimitedFfmpegExecutor(
  detectLimiter: () => MemoryLimitWrapper | null = defaultDetectMemoryLimiter,
): FfmpegExecutor {
  return (args, execOptions) => {
    const wrapper = detectLimiter()
    if (!wrapper) {
      return Promise.reject(new ClipResourceLimitError())
    }

    const ffmpegBin = resolveFfmpegBinary()
    const wrapped = wrapper(ffmpegBin, args)
    const timeoutMs = execOptions?.timeoutMs ?? DEFAULT_CLIP_JOB_TIMEOUT_MS

    return new Promise((resolve) => {
      const child = spawn(wrapped.command, wrapped.args, {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })

      let stderr = ''
      let timedOut = false
      let settled = false

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 64 * 1024) {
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
          timedOut,
        })
      })

      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stderr,
          timedOut,
        })
      })
    })
  }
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
    createMemoryLimitedFfmpegExecutor(params.options.detectMemoryLimiter)

  await withMachineClipLock(
    {
      lockFilePath: params.options.lockFilePath,
      lockMode: params.options.lockMode,
      lockWaitTimeoutMs: params.options.lockWaitTimeoutMs,
    },
    async () => {
      try {
        if (!params.options.ffmpegExec && params.options.detectMemoryLimiter) {
          const limiter = params.options.detectMemoryLimiter()
          if (!limiter) {
            throw new ClipResourceLimitError()
          }
        }
        const res = await exec(params.buildArgs(tempPath), {
          timeoutMs: params.options.jobTimeoutMs ?? DEFAULT_CLIP_JOB_TIMEOUT_MS,
        })
        if (res.timedOut) {
          throw new ClipTimeoutError(
            `${params.failureLabel} timed out and was killed.`,
          )
        }
        if (res.exitCode !== 0) {
          throw new Error(
            `${params.failureLabel} failed (exit ${res.exitCode}): ${res.stderr.slice(0, 400)}`,
          )
        }
        if (!existsSync(tempPath) || statSync(tempPath).size === 0) {
          throw new Error(
            `${params.failureLabel} produced no output file.`,
          )
        }
        renameSync(tempPath, params.outputPath)
      } finally {
        cleanupFileQuietly(tempPath)
      }
    },
  )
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
 * Enforces 2-core threads, a real 2 GB memory limit, machine-wide single-job
 * locking, timeout kill + partial cleanup, and atomic temp-name rename.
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
