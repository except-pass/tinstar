import { execFileSync } from 'node:child_process'
import { accessSync, copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer-core'
import { checkCaptions, checkClaims, checkSound, inspectFrames } from './quality.mjs'

const start = performance.now()
const read = path => readFileSync(path, 'utf8')
const scope = join('/sys/fs/cgroup', read('/proc/self/cgroup').split('::')[1].trim())
const cpu = () => Number(read(join(scope, 'cpu.stat')).match(/usage_usec (\d+)/)[1]) / 1e6
const initialCpu = cpu()
const browserPath = process.env.HYPERFRAMES_BROWSER_PATH
accessSync(browserPath)
const tool = import.meta.dirname
const modules = join(tool, 'node_modules')
const ffmpeg = process.argv[2]
const ffprobe = join(modules, 'ffprobe-static/bin/linux/x64/ffprobe')
mkdirSync('bin')
symlinkSync(ffprobe, 'bin/ffprobe')
symlinkSync(ffmpeg, 'bin/ffmpeg')
process.env.PATH = resolve('bin') + ':' + process.env.PATH
const run = (program, args, input) => execFileSync(program, args, { input, maxBuffer: 10 * 1024 * 1024 })
const pcm = path => run(ffmpeg, ['-v', 'error', '-i', path, '-ar', '48000', '-ac', '1', '-f', 's16le', '-'])
const cues = JSON.parse(read('cues.json'))
const duration = cues.at(-1).end + 1.35
if (duration > 90) throw Error('Quality: longer than 90 seconds')
const sound = Buffer.alloc(Math.round(duration * 48000) * 2)
for (const cue of cues) {
  const voice = pcm(cue.i + '.wav')
  if (Math.abs(voice.length / 96000 - cue.dur) > .001) throw Error('Quality: voice length differs from cue')
  voice.copy(sound, Math.round(cue.start * 48000) * 2)
}
mkdirSync('scene')
run(ffmpeg, ['-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', '-', 'voice.wav'], sound)
copyFileSync('voice.wav', 'scene/voice.wav')
copyFileSync(join(modules, 'gsap/dist/gsap.min.js'), 'scene/gsap.min.js')
const parts = { duration, scene: read('scene.svg'), timeline: read('timeline.js'),
  cues: JSON.stringify(cues).replaceAll('<', '\\u003c') }
const html = read(join(tool, 'scene.html')).replace(/@@(\w+)@@/g, (_, key) => parts[key])
writeFileSync('scene/index.html', html)

const fps = 25
const frames = Math.ceil(duration * fps)
const browser = await puppeteer.launch({ executablePath: browserPath, headless: 'shell',
  args: ['--disable-background-networking', '--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 720, height: 768 })
  await page.goto(pathToFileURL(resolve('scene/index.html')).href)
  const labels = await page.evaluate(inspectFrames, { frames, fps })
  if (cues.some(c => /\bsimulat/i.test(c.text)) && !labels.some(t => /\bsimulat/i.test(t)))
    throw Error('Quality: missing simulation label')
  checkClaims([...labels, ...cues.map(c => c.text)], read('evidence.txt'))
} finally {
  await browser.close()
}

process.env.NODE_OPTIONS = '--require=' + JSON.stringify(join(tool, 'local.cjs'))
run(process.execPath, [join(modules, '.bin/hyperframes'), 'render', resolve('scene'),
  '--fps', String(fps), '--workers', '2', '--no-browser-gpu', '--json', '-o', resolve('raw.mp4')])
// The chapter player displays the same cues. Keep a selectable track for standalone playback.
run(ffmpeg, ['-v', 'error', '-i', 'raw.mp4', '-i', 'captions.vtt', '-map', '0:v:0', '-map', '0:a:0',
  '-map', '1:s:0', '-c', 'copy', '-c:s', 'mov_text', '-movflags', '+faststart', 'film.mp4'])
const info = JSON.parse(run(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', 'film.mp4']))
const seconds = Number(info.format.duration)
if (seconds > 90 || Math.abs(seconds - duration) > .15 ||
    !info.streams.some(s => s.codec_name === 'h264' && Math.abs(s.duration - duration) < .15))
  throw Error('Quality: missing or cut video')
checkCaptions(cues, run(ffmpeg, ['-v', 'error', '-i', 'film.mp4', '-map', '0:s:0', '-f', 'webvtt', '-']).toString())
const samples = bytes => new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2)
checkSound(cues, samples(sound), samples(pcm('film.mp4')))
writeFileSync('report.json', JSON.stringify({ seconds, frames, wall_seconds: (performance.now() - start) / 1000,
  cpu_seconds: cpu() - initialCpu, peak_bytes: Number(read(join(scope, 'memory.peak'))) }))
