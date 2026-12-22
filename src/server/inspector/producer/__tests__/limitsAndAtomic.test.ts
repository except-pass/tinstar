import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ClipJobBusyError,
  ClipResourceLimitError,
  ClipTimeoutError,
  MAX_CLIP_MEMORY_BYTES,
  createMemoryLimitedFfmpegExecutor,
  cutClipWithOriginalTiming,
  defaultDetectMemoryLimiter,
  withMachineClipLock,
  type FfmpegExecutor,
} from '../index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-limits-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Clip job limits, machine lock, timeout cleanup, and atomic rename (points 1-2)', () => {
  it('enforces one clip job at a time across parallel requests (wait mode and fail_fast busy mode)', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'machine.lock')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    let activeCount = 0
    let maxConcurrent = 0
    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let allowFirstFinish!: () => void
    const firstMayFinish = new Promise<void>((resolve) => {
      allowFirstFinish = resolve
    })

    let callNum = 0
    const slowExec: FfmpegExecutor = async (args) => {
      callNum += 1
      activeCount += 1
      maxConcurrent = Math.max(maxConcurrent, activeCount)
      const outPath = args[args.length - 1]!
      if (callNum === 1) {
        releaseFirst()
        await firstMayFinish
      }
      writeFileSync(outPath, `done-${callNum}`)
      activeCount -= 1
      return { exitCode: 0, stderr: '' }
    }

    const job1 = cutClipWithOriginalTiming({
      sourcePath,
      startS: 0,
      endS: 10,
      outputPath: join(dir, 'clip-1.mp4'),
      lockFilePath,
      lockMode: 'wait',
      ffmpegExec: slowExec,
    })

    await firstEntered

    // fail_fast parallel request returns "busy" immediately instead of running beside job1
    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 10,
        outputPath: join(dir, 'clip-busy.mp4'),
        lockFilePath,
        lockMode: 'fail_fast',
        ffmpegExec: slowExec,
      }),
    ).rejects.toThrow(ClipJobBusyError)

    // wait-mode parallel request waits until job1 finishes, never running concurrently
    const job2 = cutClipWithOriginalTiming({
      sourcePath,
      startS: 0,
      endS: 10,
      outputPath: join(dir, 'clip-2.mp4'),
      lockFilePath,
      lockMode: 'wait',
      ffmpegExec: slowExec,
    })

    allowFirstFinish()
    await Promise.all([job1, job2])

    expect(maxConcurrent).toBe(1)
    expect(existsSync(join(dir, 'clip-1.mp4'))).toBe(true)
    expect(existsSync(join(dir, 'clip-2.mp4'))).toBe(true)
    expect(existsSync(lockFilePath)).toBe(false)
  })

  it('respects a lock held by another OS process on the machine', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'cross-proc.lock')
    // Spawn a real separate process to act as another process holding the lock
    const holder = spawn('sleep', ['5'], { stdio: 'ignore' })
    try {
      writeFileSync(
        lockFilePath,
        JSON.stringify({ pid: holder.pid, token: 'other-proc', acquired_at: new Date().toISOString() }),
      )

      await expect(
        withMachineClipLock({ lockFilePath, lockMode: 'fail_fast' }, async () => 'ok'),
      ).rejects.toThrow(/busy/i)
    } finally {
      holder.kill('SIGKILL')
    }
  })

  it('kills the whole job on timeout and removes partial temporary output', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'timeout.lock')
    const outPath = join(dir, 'timed-out.mp4')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    // Use a real child process via memory-limited executor wrapper pointing to bash
    // that writes partial output to the target arg and then sleeps past the timeout.
    const exec = createMemoryLimitedFfmpegExecutor(() => (_bin, args) => {
      const targetTempPath = args[args.length - 1]!
      return {
        command: 'bash',
        args: [
          '-c',
          'printf "partial-bytes" > "$1"; sleep 10',
          '_',
          targetTempPath,
        ],
        kind: 'prlimit',
      }
    })

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 5,
        outputPath: outPath,
        lockFilePath,
        jobTimeoutMs: 150,
        ffmpegExec: exec,
      }),
    ).rejects.toThrow(ClipTimeoutError)

    expect(existsSync(outPath)).toBe(false)
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([])
    expect(existsSync(lockFilePath)).toBe(false)
  })

  it('refuses to cut when no 2 GB memory limiter is available', async () => {
    const dir = makeTempDir()
    const outPath = join(dir, 'no-limit.mp4')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 10,
        outputPath: outPath,
        lockFilePath: join(dir, 'no-limit.lock'),
        detectMemoryLimiter: () => null,
      }),
    ).rejects.toThrow(ClipResourceLimitError)

    expect(existsSync(outPath)).toBe(false)
  })

  it('writes to a temporary filename first, renames only on success, passes -threads 2, and wraps with 2 GB prlimit', async () => {
    const dir = makeTempDir()
    const outPath = join(dir, 'atomic-clip.mp4')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')
    // Pre-populate final output to prove an interrupted cut never overwrites or corrupts it
    writeFileSync(outPath, 'previous-valid-clip')

    const seenTempArgs: string[] = []
    const failingExec = vi.fn<FfmpegExecutor>(async (args) => {
      const target = args[args.length - 1]!
      seenTempArgs.push(target)
      // Simulate ffmpeg writing partial bytes then crashing
      writeFileSync(target, 'corrupt-partial')
      return { exitCode: 1, stderr: 'simulated crash' }
    })

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 8,
        outputPath: outPath,
        lockFilePath: join(dir, 'atomic.lock'),
        ffmpegExec: failingExec,
      }),
    ).rejects.toThrow(/Clip cut failed/)

    expect(seenTempArgs[0]).not.toBe(outPath)
    expect(seenTempArgs[0]).toMatch(/\.tmp-.*\.mp4$/)
    expect(existsSync(seenTempArgs[0]!)).toBe(false)
    expect(readFileSync(outPath, 'utf8')).toBe('previous-valid-clip')

    // Now test successful atomic cut and verify -threads 2 on both input and output
    const successExec = vi.fn<FfmpegExecutor>(async (args) => {
      const target = args[args.length - 1]!
      expect(args.filter((a) => a === '-threads')).toHaveLength(2)
      expect(args[args.indexOf('-threads') + 1]).toBe('2')
      writeFileSync(target, 'clean-new-clip')
      return { exitCode: 0, stderr: '' }
    })

    await cutClipWithOriginalTiming({
      sourcePath,
      startS: 0,
      endS: 8,
      outputPath: outPath,
      lockFilePath: join(dir, 'atomic.lock'),
      ffmpegExec: successExec,
    })

    expect(readFileSync(outPath, 'utf8')).toBe('clean-new-clip')
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([])

    // Verify default memory limiter on Linux enforces 2 GB
    const limiter = defaultDetectMemoryLimiter()
    expect(limiter).not.toBeNull()
    const wrapped = limiter!('/usr/bin/ffmpeg', ['-version'])
    expect(wrapped.command === 'prlimit' || wrapped.command === 'systemd-run').toBe(true)
    if (wrapped.command === 'prlimit') {
      expect(wrapped.args).toContain(`--as=${MAX_CLIP_MEMORY_BYTES}`)
    }
  })
})
