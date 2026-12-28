export const voiceDay = 86400000
export const voiceBytes = 20 * 1024 * 1024
export const voiceModel = 'mobiuslabsgmbh/faster-whisper-large-v3-turbo'
export type VoiceResult = { state: 'rejected' | 'saved' | 'silent' | 'waiting' | 'failed' | 'missing' | 'expired' } | { state: 'ready'; text: string }
