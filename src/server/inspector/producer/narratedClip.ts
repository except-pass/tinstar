import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  MAX_CLIP_THREADS,
  MAX_OUTPUT_CLIP_DURATION_S,
  createMemoryLimitedFfmpegExecutor,
  runAtomicFfmpegOutputJob,
  writeFileAtomic,
  type ClipJobRunOptions,
} from './ffmpegRunner'
import type { NarratedClipSpec } from './types'

const LONG_SIDE = 1280
const FPS = 30

export interface RecordingProbe {
  duration_s: number
  width: number | null
  height: number | null
  has_audio: boolean
  mono: boolean
}

/** Largest even frame inside 1280 pixels on the long side, never enlarged. */
export function clipFrame(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, LONG_SIDE / Math.max(width, height))
  const even = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2)
  return { width: even(width), height: even(height) }
}

function seconds(match: RegExpExecArray | null | undefined): number | null {
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null
}

/** Reads length, frame size and sound of a recording. Browser recordings often carry no length, so they are read through. */
export async function probeRecording(path: string, options: ClipJobRunOptions & { still?: boolean } = {}): Promise<RecordingProbe> {
  const exec = options.ffmpegExec ?? createMemoryLimitedFfmpegExecutor({
    detectLimiter: options.detectMemoryLimiter,
    detectFlock: options.detectFlock,
    lockFilePath: options.lockFilePath,
    lockMode: options.lockMode,
    lockWaitTimeoutMs: options.lockWaitTimeoutMs,
  })
  const header = await exec(['-hide_banner', '-i', path], { timeoutMs: options.jobTimeoutMs })
  if (header.busy) throw new Error('Another clip job is running.')
  const video = /Stream #[^\n]*Video:(?![^\n]*attached pic)[^\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(header.stderr)
  const has_audio = /Stream #[^\n]*Audio:/.test(header.stderr)
  if (!video && !has_audio) throw new Error('The file holds no readable picture or sound.')
  const mono = /Stream #[^\n]*Audio:[^\n]*\bmono\b/.test(header.stderr)
  let duration = seconds(/Duration: (\d+):(\d+):([\d.]+)/.exec(header.stderr))
  if (options.still) duration = 0
  else if (!duration) {
    const read = await exec(['-hide_banner', '-nostats', '-stats_period', '30', '-progress', 'pipe:2', '-i', path, '-map', '0', '-c', 'copy', '-f', 'null', '-'], { timeoutMs: options.jobTimeoutMs })
    // stderr is kept from its start only, so take the last time that was recorded.
    duration = seconds([...read.stderr.matchAll(/out_time=(\d+):(\d+):([\d.]+)/g)].at(-1) as RegExpExecArray | undefined)
  }
  if (duration === null || (!duration && !options.still)) throw new Error('The length of the recording could not be read.')
  const turned = /rotation of -?(?:90|270)(?:\.0+)? degrees/.test(header.stderr)
  const width = video ? Number(video[turned ? 2 : 1]) : null
  const height = video ? Number(video[turned ? 1 : 2]) : null
  return { duration_s: duration, width, height, has_audio, mono }
}

function assTime(value: number): string {
  const cs = Math.round(Math.max(0, value) * 100)
  const two = (part: number) => String(part).padStart(2, '0')
  return `${Math.floor(cs / 360000)}:${two(Math.floor(cs / 6000) % 60)}:${two(Math.floor(cs / 100) % 60)}.${two(cs % 100)}`
}

/** Height of the strip above the picture. The labels stand there, so they never cover the evidence. */
export const labelStrip = (width: number) => Math.ceil(width * 0.045) * 2

/** State labels, sized in mint so they stay readable when the clip is 390 pixels wide. */
export function labelsAsAss(spec: Pick<NarratedClipSpec, 'labels' | 'frame'>): string {
  const { width } = spec.frame
  const height = spec.frame.height + labelStrip(width)
  const size = Math.max(46, Math.round(width * 0.044))
  const edge = Math.round(width * 0.025)
  return [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, 'WrapStyle: 0', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    `Style: State,DejaVu Sans,${size},&H00A8D936,&H00231A10,&H00231A10,1,3,${Math.round(size * 0.25)},0,7,${edge},${edge},${Math.round(edge / 2)}`, '',
    '[Events]', 'Format: Layer, Start, End, Style, Text',
    ...spec.labels.map(label => `Dialogue: 0,${assTime(label.start_s)},${assTime(label.end_s)},State,${label.text.replace(/[{}\\\r\n]/g, ' ')}`),
    '',
  ].join('\n')
}

/** Escapes a path once for the filter option and once for the filter graph. */
function filterPath(path: string): string {
  return path.replace(/[\\':]/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&')
}

/**
 * One MP4: the opening picture is held while the narrator speaks, then the
 * original plays untouched at its own speed and level, then the last picture
 * is held. Voice and original sound are never mixed over each other.
 */
export async function makeNarratedClip(params: {
  spec: NarratedClipSpec
  /** The recording and its excerpt, or null when the clip is made of still pictures. */
  source: { path: string; startS: number; endS: number } | null
  stills: Array<{ path: string; durationS: number }>
  outputPath: string
} & ClipJobRunOptions): Promise<void> {
  const { spec, source, stills } = params
  const playS = source ? source.endS - source.startS : stills.reduce((sum, item) => sum + item.durationS, 0)
  const totalS = spec.hold_before_s + playS + spec.hold_after_s
  if (!(playS > 0) || totalS > MAX_OUTPUT_CLIP_DURATION_S) {
    throw new Error(`Clip duration ${totalS.toFixed(2)}s must be above 0 and at most ${MAX_OUTPUT_CLIP_DURATION_S}s.`)
  }
  const { width, height } = spec.frame
  const inputs: string[] = []
  const graph: string[] = []
  const total = totalS.toFixed(3)

  if (source) {
    inputs.push('-ss', source.startS.toFixed(3), '-t', playS.toFixed(3), '-i', source.path)
    graph.push(spec.has_video === false
      ? `color=c=0x101a23:s=${width}x${height}:r=${FPS}:d=${total}[pic]`
      : `[0:v:0]fps=${FPS}:start_time=0,scale=${width}:${height},setsar=1,`
        + `tpad=start_mode=clone:start_duration=${spec.hold_before_s.toFixed(3)}:stop_mode=clone:stop_duration=${(spec.hold_after_s + 2).toFixed(3)}[pic]`)
  } else {
    // Each picture is decoded once and held, so large pictures stay inside the memory limit.
    stills.forEach((still, index) => {
      const length = still.durationS.toFixed(3)
      inputs.push('-i', still.path)
      graph.push(`[${index}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,`
        + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x101a23,setsar=1,format=yuv420p,fps=${FPS},`
        + `tpad=stop_mode=clone:stop_duration=${length},trim=0:${length}[s${index}]`)
    })
    graph.push(`${stills.map((_, index) => `[s${index}]`).join('')}concat=n=${stills.length}:v=1:a=0[pic]`)
  }

  const labels = `${params.outputPath}.ass`
  const sound = `${params.outputPath}.wav`
  mkdirSync(dirname(params.outputPath), { recursive: true })
  try {
    // Sound is mixed first. In one graph ffmpeg queues decoded video while it
    // waits for the later voice lines, and a long clip then exceeds 2 GB.
    await runAtomicFfmpegOutputJob({
      outputPath: sound,
      failureLabel: 'Sound mix',
      options: params,
      buildArgs: tempPath => ['-hide_banner', '-nostats', ...soundArgs(spec, source, playS, totalS), '-y', tempPath],
    })
    writeFileAtomic(labels, labelsAsAss(spec))
    graph.push(`[pic]pad=${width}:${height + labelStrip(width)}:0:${labelStrip(width)}:color=0x101a23,subtitles=filename=${filterPath(labels)},format=yuv420p[vid]`)
    await runAtomicFfmpegOutputJob({
      outputPath: params.outputPath,
      failureLabel: 'Narrated clip',
      options: params,
      buildArgs: tempPath => [
        '-hide_banner', '-nostats', '-threads', String(MAX_CLIP_THREADS), '-filter_complex_threads', String(MAX_CLIP_THREADS),
        ...inputs, '-i', sound,
        '-filter_complex', graph.join(';'), '-map', '[vid]', '-map', `${source ? 1 : stills.length}:a:0`, '-t', total,
        '-threads', String(MAX_CLIP_THREADS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24',
        '-c:a', 'aac', '-b:a', '160k', '-map_metadata', '-1', '-movflags', '+faststart', '-y', tempPath,
      ],
    })
  } finally {
    rmSync(labels, { force: true })
    rmSync(sound, { force: true })
  }
}

export interface SegmentedRecordingPiece {
  kind: 'recording'
  path: string
  startS: number
  endS: number
  hasVideo: boolean
  hasAudio: boolean
  monoAudio: boolean
  voicePath?: string | null
  voiceDurS?: number
  label?: string | null
}

export interface SegmentedStillPiece {
  kind: 'still'
  path: string
  durationS: number
  voicePath?: string | null
  voiceDurS?: number
  label?: string | null
}

export type SegmentedClipPiece = SegmentedRecordingPiece | SegmentedStillPiece

/**
 * Renders an MP4 composed of moving recording excerpts and/or still slides,
 * speaking over moving recordings from their start and holding only the final
 * frame of a recording when the voice line is longer than the excerpt.
 */
export async function makeSegmentedClip(params: {
  frame: { width: number; height: number }
  segments: SegmentedClipPiece[]
  outputPath: string
} & ClipJobRunOptions): Promise<{ durationS: number }> {
  const { frame, segments } = params
  if (segments.length === 0) throw new Error('At least one segment is required.')

  const plain = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'
  const fullLevel = 'volume=3.0103dB'
  const inputs: string[] = []
  const videoGraph: string[] = []
  const audioInputs: string[] = []
  let audioInputCount = 0
  const audioGraph: string[] = []
  const audioMixLabels: string[] = ['[base]']
  const labels: Array<{ start_s: number; end_s: number; text: string }> = []
  const { width, height } = frame
  let at = 0

  segments.forEach((seg, idx) => {
    const segStart = at
    if (seg.kind === 'recording') {
      const clipDur = Math.max(0.4, seg.endS - seg.startS)
      const speechNeeded = seg.voicePath ? (seg.voiceDurS ?? 0) + 0.4 : 0
      const segDur = Number(Math.max(clipDur, speechNeeded).toFixed(3))
      const extraHold = Math.max(0, Number((segDur - clipDur).toFixed(3)))
      const durStr = segDur.toFixed(3)

      const inputIndex = idx
      inputs.push('-ss', seg.startS.toFixed(3), '-t', clipDur.toFixed(3), '-i', seg.path)
      if (!seg.hasVideo) {
        videoGraph.push(`color=c=0x101a23:s=${width}x${height}:r=${FPS}:d=${durStr},setsar=1,format=yuv420p[s${idx}]`)
      } else {
        const padEnd = extraHold > 0.02
          ? `tpad=stop_mode=clone:stop_duration=${(extraHold + 0.25).toFixed(3)},`
          : ''
        videoGraph.push(
          `[${inputIndex}:v:0]fps=${FPS}:start_time=0,`
          + `scale=${width}:${height}:force_original_aspect_ratio=decrease,`
          + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x101a23,setsar=1,format=yuv420p,`
          + `${padEnd}trim=0:${durStr},setpts=PTS-STARTPTS[s${idx}]`,
        )
      }

      if (seg.hasAudio && seg.voicePath === undefined) {
        // Silent narration case with original audio
        const aIdx = audioInputCount++
        audioInputs.push('-ss', seg.startS.toFixed(3), '-t', clipDur.toFixed(3), '-i', seg.path)
        const delayMs = Math.round(segStart * 1000)
        audioGraph.push(`[${aIdx}:a:0]aresample=48000:async=1:first_pts=0,${plain},${seg.monoAudio ? `${fullLevel},` : ''}atrim=0:${clipDur.toFixed(3)},adelay=${delayMs}:all=1[oa${idx}]`)
        audioMixLabels.push(`[oa${idx}]`)
      } else if (seg.hasAudio && seg.voicePath) {
        const aIdx = audioInputCount++
        audioInputs.push('-ss', seg.startS.toFixed(3), '-t', clipDur.toFixed(3), '-i', seg.path)
        const delayMs = Math.round(segStart * 1000)
        audioGraph.push(`[${aIdx}:a:0]aresample=48000:async=1:first_pts=0,${plain},volume=0.18,atrim=0:${clipDur.toFixed(3)},adelay=${delayMs}:all=1[oa${idx}]`)
        audioMixLabels.push(`[oa${idx}]`)
      }
      if (seg.voicePath) {
        const vIdx = audioInputCount++
        audioInputs.push('-i', seg.voicePath)
        const delayMs = Math.round((segStart + 0.15) * 1000)
        audioGraph.push(`[${vIdx}:a:0]aresample=48000,${plain},${fullLevel},adelay=${delayMs}:all=1[vo${idx}]`)
        audioMixLabels.push(`[vo${idx}]`)
      }
      if (seg.label) labels.push({ start_s: segStart, end_s: Number((segStart + segDur).toFixed(3)), text: seg.label })
      at = Number((segStart + segDur).toFixed(3))
    } else {
      const segDur = Number(Math.max(1.0, seg.durationS).toFixed(3))
      const durStr = segDur.toFixed(3)
      inputs.push('-i', seg.path)
      videoGraph.push(
        `[${idx}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,`
        + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x101a23,setsar=1,format=yuv420p,fps=${FPS},`
        + `tpad=stop_mode=clone:stop_duration=${durStr},trim=0:${durStr},setpts=PTS-STARTPTS[s${idx}]`,
      )
      if (seg.voicePath) {
        const vIdx = audioInputCount++
        audioInputs.push('-i', seg.voicePath)
        const delayMs = Math.round((segStart + 0.15) * 1000)
        audioGraph.push(`[${vIdx}:a:0]aresample=48000,${plain},${fullLevel},adelay=${delayMs}:all=1[vo${idx}]`)
        audioMixLabels.push(`[vo${idx}]`)
      }
      if (seg.label) labels.push({ start_s: segStart, end_s: Number((segStart + segDur).toFixed(3)), text: seg.label })
      at = Number((segStart + segDur).toFixed(3))
    }
  })

  if (!(at > 0) || at > MAX_OUTPUT_CLIP_DURATION_S) {
    throw new Error(`Clip duration ${at.toFixed(2)}s must be above 0 and at most ${MAX_OUTPUT_CLIP_DURATION_S}s.`)
  }
  const total = at.toFixed(3)
  const labelsPath = `${params.outputPath}.ass`
  const soundPath = `${params.outputPath}.wav`
  mkdirSync(dirname(params.outputPath), { recursive: true })
  try {
    const fullAudioGraph = [
      `anullsrc=r=48000:cl=stereo:d=${total}[base]`,
      ...audioGraph,
      audioMixLabels.length > 1
        ? `${audioMixLabels.join('')}amix=inputs=${audioMixLabels.length}:normalize=0:duration=first[snd]`
        : '[base]anull[snd]',
    ].join(';')
    await runAtomicFfmpegOutputJob({
      outputPath: soundPath,
      failureLabel: 'Sound mix',
      options: params,
      buildArgs: tempPath => ['-hide_banner', '-nostats', ...audioInputs, '-filter_complex', fullAudioGraph, '-map', '[snd]', '-t', total, '-c:a', 'pcm_s16le', '-y', tempPath],
    })
    writeFileAtomic(labelsPath, labelsAsAss({ labels, frame }))
    const concatPart = `${segments.map((_, idx) => `[s${idx}]`).join('')}concat=n=${segments.length}:v=1:a=0[pic]`
    const padBurn = `[pic]pad=${width}:${height + labelStrip(width)}:0:${labelStrip(width)}:color=0x101a23,subtitles=filename=${filterPath(labelsPath)},format=yuv420p[vid]`
    const fullVideoGraph = [...videoGraph, concatPart, padBurn].join(';')
    await runAtomicFfmpegOutputJob({
      outputPath: params.outputPath,
      failureLabel: 'Narrated clip',
      options: params,
      buildArgs: tempPath => [
        '-hide_banner', '-nostats', '-threads', String(MAX_CLIP_THREADS), '-filter_complex_threads', String(MAX_CLIP_THREADS),
        ...inputs, '-i', soundPath,
        '-filter_complex', fullVideoGraph, '-map', '[vid]', '-map', `${segments.length}:a:0`, '-t', total,
        '-threads', String(MAX_CLIP_THREADS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24',
        '-c:a', 'aac', '-b:a', '160k', '-map_metadata', '-1', '-movflags', '+faststart', '-y', tempPath,
      ],
    })
    return { durationS: at }
  } finally {
    rmSync(labelsPath, { force: true })
    rmSync(soundPath, { force: true })
  }
}

function soundArgs(
  spec: NarratedClipSpec,
  source: { path: string; startS: number } | null,
  playS: number,
  totalS: number,
): string[] {
  const inputs: string[] = []
  const plain = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'
  // One channel spread over two loses 3 dB. This gives it its own level back.
  const fullLevel = 'volume=3.0103dB'
  const delay = (value: number) => `adelay=${Math.round(value * 1000)}:all=1`
  const total = totalS.toFixed(3)
  const original = source && spec.has_audio
  if (original) inputs.push('-ss', source.startS.toFixed(3), '-t', playS.toFixed(3), '-i', source.path)
  // Every track ends with the clip. An endless one makes ffmpeg stall.
  const graph = [original
    ? `[0:a:0]aresample=48000:async=1:first_pts=0,${plain},${spec.mono_audio ? `${fullLevel},` : ''}atrim=0:${playS.toFixed(3)},${delay(spec.hold_before_s)},apad=whole_dur=${total}[base]`
    : `anullsrc=r=48000:cl=stereo:d=${total}[base]`]
  spec.voice.forEach((track, index) => {
    inputs.push('-i', track.path)
    graph.push(`[${index + (original ? 1 : 0)}:a:0]aresample=48000,${plain},${fullLevel},${delay(track.start_s)}[v${index}]`)
  })
  graph.push(spec.voice.length
    ? `[base]${spec.voice.map((_, index) => `[v${index}]`).join('')}amix=inputs=${spec.voice.length + 1}:normalize=0:duration=first[snd]`
    : '[base]anull[snd]')
  return [...inputs, '-filter_complex', graph.join(';'), '-map', '[snd]', '-t', total, '-c:a', 'pcm_s16le']
}
