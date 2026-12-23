import type { PresentationBlock } from '../presentation'

export type QueueGroup = 'needs_input' | 'recommended' | 'gathering'
export type QueueFilter = 'all' | 'needs' | 'recommended'
export type SourceState = 'available' | 'missing' | 'stale' | 'closed'
export type ActionResult = 'accepted' | 'skipped' | 'failed' | 'uncertain'

export interface QueueCard {
  id: string
  area: string
  title: string
  group: QueueGroup
  cardUrl: string | null
  readReason: string | null
  held: boolean
  evidenceRequested: boolean
  destination: string | null
  batchEligible: boolean
  poster: string | null
  packetVersion: string | null
  reviewCycleId: string | null
}

export interface QueueAnswer {
  snapshotId: string
  sample: boolean
  liveActionsEnabled: boolean
  liveActionsNotice: string | null
  coverageReason?: string | null
  counts: {
    needs: number
    recommended: number
    gathering: number
  }
  cards: QueueCard[]
}

export interface ContextLink {
  label: string
  url: string | null
  unavailableReason: string | null
}

export interface CriterionView {
  id: string
  expected: string
  workerReport: string
  independentResult: string
  statusLabel: string
  gap: string | null
  sourceLabel: string
  sourceUrl: string | null
  sourceState: SourceState
  sourceUnavailableReason: string | null
  citedTimeS: number | null
}

export interface TimedText {
  startS: number
  endS: number
  text: string
}

export interface ChapterView {
  originalSrc: string | null
  clipSrc: string | null
  durationS: number
  decisiveMoment: string | null
  id: string
  title: string
  startS: number
  originalStartS: number | null
  originalEndS: number | null
  originalOffsetS: number
  poster: string | null
  fallbackText: string | null
  narrated: boolean
  criterionIds: string[]
  captions: TimedText[]
  narrationCues: TimedText[]
  silentStretches: Array<{ startS: number; endS: number; reason: string }>
  blocks: PresentationBlock[]
}

export interface MediaView {
  kind: 'video' | 'image' | 'metrics' | 'none'
  src: string | null
  originalSrc: string | null
  clipSrc: string | null
  poster: string | null
  label: string
  caption: string | null
  sourceState: SourceState
  sourceNote: string | null
  metrics?: Array<{ value: string; label: string }>
  wideNote?: string | null
}

export interface FindingView {
  form: 'recommend' | 'unverified'
  recommendation: string
  tone: 'mint' | 'gold'
  observation: string
  testerSaw: string | null
  unverifiedNote: string | null
  remainingQuestion: string | null
  nextStep: string | null
  testGap: string | null
  requestNote: string | null
}

export interface ReviewRunView {
  state: 'idle' | 'running' | 'succeeded' | 'failed' | 'quota_exhausted'
  message: string | null
}

export interface CardDetail {
  id: string
  area: string
  title: string
  hold: string | null
  revision: string
  destination: string | null
  group: QueueGroup
  batchEligible: boolean
  workItem: ContextLink | null
  cardLink: ContextLink
  related: ContextLink[]
  problem: string
  askedFor: string
  environment: string | null
  recordings: Array<{ src: string; label: string }>
  pictures: Array<{ src: string; label: string }>
  media: MediaView
  chapters: ChapterView[]
  chapterNotes: string[]
  finding: FindingView
  reviewRun: ReviewRunView
  voiceNotice: string | null
  criteriaIntro: string
  criteria: CriterionView[]
  background: string[]
  history: Array<{ id: string; title: string; description: string; links: ContextLink[] }>
  sources: ContextLink[]
  sourceLine: string
  packetVersion: string
  reviewCycleId: string
}

export interface CardAnswer {
  snapshotId: string
  sample: boolean
  liveActionsEnabled: boolean
  card: CardDetail
}

export interface CardReceipt {
  id: string
  title: string
  destination: string | null
  result: ActionResult
  reason: string | null
  receipt: string | null
}
