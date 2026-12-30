import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { resolveFfmpegBinary } from '../../inspector/producer'

const report = z.object({ seconds: z.number().positive().max(90), frames: z.number().positive(),
  cpu_seconds: z.number(), peak_bytes: z.number(), wall_seconds: z.number() })

export async function render(dir: string) {
  // Bound the whole process tree, including the browser and encoders. A Node heap cap alone misses them.
  const browser = process.env.HYPERFRAMES_BROWSER_PATH
  if (!browser) throw new Error('No local browser configured')
  const tool = resolve('scripts/animated-chapter/render.mjs')
  await promisify(execFile)('systemd-run', ['--user', '--scope', '--quiet', '-p', 'MemoryMax=4G',
    '-p', 'CPUQuota=600%', '-p', 'RuntimeMaxSec=240s', 'timeout', '-k', '5', '230',
    process.execPath, tool, resolveFfmpegBinary()], {
    cwd: dir, timeout: 250_000, env: {
      PATH: dirname(process.execPath) + ':' + process.env.PATH,
      HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      CHROME_DEVEL_SANDBOX: process.env.CHROME_DEVEL_SANDBOX,
      HYPERFRAMES_BROWSER_PATH: browser, PRODUCER_HEADLESS_SHELL_PATH: browser,
      CI: 'true', DO_NOT_TRACK: '1', HYPERFRAMES_NO_TELEMETRY: '1',
      HYPERFRAMES_NO_AUTO_INSTALL: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1',
    },
  })
  return report.parse(JSON.parse(await readFile(join(dir, 'report.json'), 'utf8')))
}
