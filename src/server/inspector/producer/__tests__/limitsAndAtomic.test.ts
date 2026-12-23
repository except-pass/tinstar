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
  defaultDetectFlock,
  defaultDetectMemoryLimiter,
  type FfmpegExecutor,
} from '../index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-flock-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function waitForFile(path: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for marker file: ${path}`)
    }
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('OS flock lock, 2GB/2-core limits, kill resilience, timeout cleanup, and atomic writes', () => {
  it('runs two parallel real jobs one after the other under OS flock and keeps the lock file', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'clip.lock')
    const logPath = join(dir, 'timeline.log')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    const makeRealFlockExec = (jobTag: string) =>
      createMemoryLimitedFfmpegExecutor({
        lockFilePath,
        lockMode: 'wait',
        lockWaitTimeoutMs: 10_000,
        detectLimiter: () => (_bin, args) => {
          const targetTempPath = args[args.length - 1]!
          return {
            command: 'prlimit',
            args: [
              `--as=${MAX_CLIP_MEMORY_BYTES}`,
              '--',
              'bash',
              '-c',
              'echo "START $1 $(date +%s%3N)" >> "$2"; sleep 0.3; printf "done-$1" > "$3"; echo "END $1 $(date +%s%3N)" >> "$2"',
              '_',
              jobTag,
              logPath,
              targetTempPath,
            ],
            kind: 'prlimit',
          }
        },
      })

    await Promise.all([
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 5,
        outputPath: join(dir, 'job-a.mp4'),
        ffmpegExec: makeRealFlockExec('A'),
      }),
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 5,
        outputPath: join(dir, 'job-b.mp4'),
        ffmpegExec: makeRealFlockExec('B'),
      }),
    ])

    const lines = readFileSync(logPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(4)
    // First job must emit START then END before the second job emits START
    const firstTag = lines[0]!.split(' ')[1]
    const secondTag = lines[2]!.split(' ')[1]
    expect(firstTag).not.toBe(secondTag)
    expect(lines[1]).toMatch(new RegExp(`^END ${firstTag} `))
    expect(lines[3]).toMatch(new RegExp(`^END ${secondTag} `))
    expect(existsSync(join(dir, 'job-a.mp4'))).toBe(true)
    expect(existsSync(join(dir, 'job-b.mp4'))).toBe(true)
    // Lock file stays in place and is never deleted
    expect(existsSync(lockFilePath)).toBe(true)
  })

  it('returns busy immediately (flock -E 75 -n) when another real job holds the lock', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'busy.lock')
    const startedMarker = join(dir, 'holder.started')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    const holder = spawn(
      'flock',
      [
        '-E',
        '75',
        '-n',
        lockFilePath,
        'bash',
        '-c',
        'touch "$1"; sleep 2',
        '_',
        startedMarker,
      ],
      { stdio: 'ignore' },
    )

    try {
      await waitForFile(startedMarker)

      await expect(
        cutClipWithOriginalTiming({
          sourcePath,
          startS: 0,
          endS: 5,
          outputPath: join(dir, 'should-fail-busy.mp4'),
          lockFilePath,
          lockMode: 'fail_fast',
          detectMemoryLimiter: () => (_bin, args) => ({
            command: 'bash',
            args: ['-c', 'printf "never" > "$1"', '_', args[args.length - 1]!],
            kind: 'prlimit',
          }),
        }),
      ).rejects.toThrow(ClipJobBusyError)

      expect(existsSync(join(dir, 'should-fail-busy.mp4'))).toBe(false)
    } finally {
      holder.kill('SIGKILL')
    }
  })

  it('keeps the lock held if the parent process is killed while the job runs so a second job still waits', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'kill-parent.lock')
    const startedMarker = join(dir, 'job1.started')
    const finishedMarker = join(dir, 'job1.finished')
    const job2Marker = join(dir, 'job2.started')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    // Spawn a real parent Node process that starts a detached flock job via our runner,
    // and then kill that parent process with SIGKILL while the job is mid-flight.
    const parentScript = `
      const { spawn } = require('node:child_process');
      const child = spawn('flock', [
        '-E', '75', '-w', '10', ${JSON.stringify(lockFilePath)},
        'prlimit', '--as=${MAX_CLIP_MEMORY_BYTES}', '--',
        'bash', '-c', 'touch "$1"; sleep 0.8; touch "$2"', '_',
        ${JSON.stringify(startedMarker)}, ${JSON.stringify(finishedMarker)}
      ], { detached: true, stdio: 'ignore' });
      child.unref();
      setInterval(() => {}, 1000);
    `
    const parentProc = spawn(process.execPath, ['-e', parentScript], {
      stdio: 'ignore',
    })

    await waitForFile(startedMarker)
    // Kill the parent process while the flock+prlimit+bash job is still running
    parentProc.kill('SIGKILL')
    await new Promise<void>((resolve) => {
      parentProc.once('exit', () => resolve())
    })

    // Start job 2 with flock -w 10; it MUST wait until job1 touches finishedMarker
    await cutClipWithOriginalTiming({
      sourcePath,
      startS: 0,
      endS: 5,
      outputPath: join(dir, 'job-2-after-kill.mp4'),
      lockFilePath,
      lockMode: 'wait',
      lockWaitTimeoutMs: 10_000,
      detectMemoryLimiter: () => (_bin, args) => ({
        command: 'bash',
        args: [
          '-c',
          'test -f "$1" && touch "$2" && printf "after-job1" > "$3"',
          '_',
          finishedMarker,
          job2Marker,
          args[args.length - 1]!,
        ],
        kind: 'prlimit',
      }),
    })

    expect(existsSync(finishedMarker)).toBe(true)
    expect(existsSync(job2Marker)).toBe(true)
    expect(readFileSync(join(dir, 'job-2-after-kill.mp4'), 'utf8')).toBe('after-job1')
    expect(existsSync(lockFilePath)).toBe(true)
  })

  it('refuses to cut when no flock or no 2 GB memory limiter is available', async () => {
    const dir = makeTempDir()
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 10,
        outputPath: join(dir, 'no-flock.mp4'),
        lockFilePath: join(dir, 'no-flock.lock'),
        detectFlock: () => false,
      }),
    ).rejects.toThrow(ClipResourceLimitError)

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 10,
        outputPath: join(dir, 'no-limit.mp4'),
        lockFilePath: join(dir, 'no-limit.lock'),
        detectMemoryLimiter: () => null,
      }),
    ).rejects.toThrow(ClipResourceLimitError)

    expect(existsSync(join(dir, 'no-flock.mp4'))).toBe(false)
    expect(existsSync(join(dir, 'no-limit.mp4'))).toBe(false)
  })

  it('kills the whole job on timeout and removes partial temporary output', async () => {
    const dir = makeTempDir()
    const lockFilePath = join(dir, 'timeout.lock')
    const outPath = join(dir, 'timed-out.mp4')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 5,
        outputPath: outPath,
        lockFilePath,
        jobTimeoutMs: 150,
        detectMemoryLimiter: () => (_bin, args) => ({
          command: 'bash',
          args: [
            '-c',
            'printf "partial-bytes" > "$1"; sleep 10',
            '_',
            args[args.length - 1]!,
          ],
          kind: 'prlimit',
        }),
      }),
    ).rejects.toThrow(ClipTimeoutError)

    expect(existsSync(outPath)).toBe(false)
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([])
  })

  it('writes to a temporary filename first, renames only on success, passes -threads 2, and detects OS flock + 2 GB limiter', async () => {
    const dir = makeTempDir()
    const outPath = join(dir, 'atomic-clip.mp4')
    const sourcePath = join(dir, 'in.mp4')
    writeFileSync(sourcePath, 'input-bytes')
    writeFileSync(outPath, 'previous-valid-clip')

    const seenTempArgs: string[] = []
    const failingExec = vi.fn<FfmpegExecutor>(async (args) => {
      const target = args[args.length - 1]!
      seenTempArgs.push(target)
      writeFileSync(target, 'corrupt-partial')
      return { exitCode: 1, stderr: 'simulated crash' }
    })

    await expect(
      cutClipWithOriginalTiming({
        sourcePath,
        startS: 0,
        endS: 8,
        outputPath: outPath,
        ffmpegExec: failingExec,
      }),
    ).rejects.toThrow(/Clip cut failed/)

    expect(seenTempArgs[0]).not.toBe(outPath)
    expect(seenTempArgs[0]).toMatch(/\.tmp-.*\.mp4$/)
    expect(existsSync(seenTempArgs[0]!)).toBe(false)
    expect(readFileSync(outPath, 'utf8')).toBe('previous-valid-clip')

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
      ffmpegExec: successExec,
    })

    expect(readFileSync(outPath, 'utf8')).toBe('clean-new-clip')
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([])

    expect(defaultDetectFlock()).toBe(true)
    const limiter = defaultDetectMemoryLimiter()
    expect(limiter).not.toBeNull()
    const wrapped = limiter!('/usr/bin/ffmpeg', ['-version'])
    expect(wrapped.command === 'prlimit' || wrapped.command === 'systemd-run').toBe(true)
    if (wrapped.command === 'prlimit') {
      expect(wrapped.args).toContain(`--as=${MAX_CLIP_MEMORY_BYTES}`)
    }
  })
})
