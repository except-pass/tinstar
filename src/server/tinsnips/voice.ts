import { spawnSync } from 'node:child_process'
import { VOICE_UNAVAILABLE_MESSAGE, type TinsnipsChapter } from '../../shared/tinsnipsApi'

let cached: boolean | null = null

export function voiceToolAvailable(): boolean {
  if (cached !== null) return cached
  const result = spawnSync('espeak-ng', ['--version'], { encoding: 'utf8', timeout: 1500 })
  cached = result.status === 0
  return cached
}

export function cardVoiceState(chapters: TinsnipsChapter[]): {
  voice_available: boolean
  voice_notice: string | null
} {
  const tool = voiceToolAvailable()
  const chaptersWantVoice = chapters.length === 0 || chapters.some(chapter => chapter.voice_available)
  const voice_available = tool && chaptersWantVoice
  return {
    voice_available,
    voice_notice: voice_available ? null : VOICE_UNAVAILABLE_MESSAGE,
  }
}
