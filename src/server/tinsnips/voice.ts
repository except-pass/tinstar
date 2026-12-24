import { VOICE_UNAVAILABLE_MESSAGE, type TinsnipsChapter } from '../../shared/tinsnipsApi'

export function cardVoiceState(chapters: TinsnipsChapter[]): {
  voice_available: boolean
  voice_notice: string | null
} {
  const voice_available = chapters.some(chapter => chapter.current && chapter.voice_available)
  return { voice_available, voice_notice: voice_available ? null : VOICE_UNAVAILABLE_MESSAGE }
}
